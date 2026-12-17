-- Designations become records like every other: written once and sealed.
--
-- Until now a designation was a row whose end was written into it afterwards,
-- so the row that said who was authorized, and from when, could be changed.
-- From here on:
--
--   designation      who was designated, as what, from which day, on what
--                    basis, and who recorded it: written once, sealed
--   designation_end  the end of a designation: the day, the reason, who ended
--                    it: written once, sealed, one to a designation
--
-- An end already written into a designation is carried over as its end
-- record, with the reason "Ended before end records were kept." Every
-- designation and carried-over end is then sealed, in the order it was
-- recorded, so the seal check covers them from today.
create table designation_end (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  designation_id uuid not null references designation (id),
  ended_on       date not null,
  reason         text not null check (btrim(reason) <> ''),
  recorded_at    timestamptz not null default now(),
  recorded_by    text not null check (btrim(recorded_by) <> ''),
  -- A designation ends once.
  unique (designation_id)
);

insert into designation_end (tenant_id, vertical_id, designation_id, ended_on, reason, recorded_at, recorded_by)
select tenant_id, vertical_id, id, ended_on, 'Ended before end records were kept.', recorded_at, coalesce(nullif(btrim(ended_by), ''), 'not recorded')
from designation where ended_on is not null;

alter table designation drop column ended_on, drop column ended_by;

-- Seal what is already there, oldest first, then seal each new row as it is written.
do $$
declare
  r record;
  v_previous text;
  v_hash text;
begin
  for r in
    select 'designation'::text as t, d.tenant_id, d.id, to_jsonb(d) as j, d.recorded_at as at, 0 as o from designation d
    union all
    select 'designation_end', e.tenant_id, e.id, to_jsonb(e), e.recorded_at, 1 from designation_end e
    order by at, o, id
  loop
    select chain_hash into v_previous from record_seal where tenant_id = r.tenant_id order by seq desc limit 1;
    v_hash := record_hash(r.j);
    insert into record_seal (tenant_id, table_name, record_id, record_hash, previous_hash, chain_hash)
    values (r.tenant_id, r.t, r.id::text, v_hash, v_previous, encode(sha256(convert_to(coalesce(v_previous, '') || v_hash, 'UTF8')), 'hex'));
  end loop;
end $$;

do $$
declare t text;
begin
  foreach t in array array['designation', 'designation_end'] loop
    execute format('create trigger written_once before update or delete on %I for each row execute function written_once()', t);
    execute format('create trigger seal_record after insert on %I for each row execute function seal_record()', t);
  end loop;
end $$;
alter table designation_end enable row level security;
create policy tenant_isolation on designation_end using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
create index designation_end_by_tenant on designation_end (tenant_id, designation_id);

-- The second lock reads the end from its own record now.
create or replace function keeps_medical_records(p_tenant text) returns boolean language sql stable as $$
  select exists (
    select 1 from designation d
    where d.tenant_id = p_tenant and d.kind = 'medical_custodian' and d.user_id = current_setting('app.user_id', true)
      and d.designated_on <= current_date
      and not exists (select 1 from designation_end e where e.designation_id = d.id and e.ended_on <= current_date))
$$;

create or replace function sealed_record_hashes() returns table (table_name text, record_id text, record_hash text)
language plpgsql stable security definer set search_path = public set timezone = 'UTC' as $$
declare t text;
begin
  foreach t in array array['medical_examination', 'medical_examination_result', 'certification_evidence', 'certification_decision',
                           'certificate', 'certification_amendment', 'certification_attachment',
                           'certification_evidence_detail', 'equipment', 'equipment_inspection', 'equipment_assembly',
                           'crane_assignment', 'crane_assignment_cancellation',
                           'crane_tag', 'crane_tag_clearance', 'crane_wind_limit', 'wind_reading', 'record_photo',
                           'load_chart', 'load_chart_row', 'load_chart_check', 'lift_plan', 'lift_plan_approval',
                           'lift_briefing', 'lift_briefing_sign_in', 'lift_briefing_refusal', 'action_item', 'action_update',
                           'ai_output', 'ai_image', 'ai_decision',
                           'crane_setup', 'crane_setup_end', 'device_fault', 'device_fault_update',
                           'designation', 'designation_end'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on designation_end to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the designation end records: the connecting user may not grant';
end $$;
