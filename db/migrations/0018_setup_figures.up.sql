-- The figures of a set-up that a lift plan is checked against: the counterweight
-- on the crane, and the size of the mats under the most loaded outrigger or
-- track. Recorded with the set-up, in the same transaction, as a record of its
-- own beside it: the set-up row is sealed as it was written, and a new column
-- on it would change the hash of every set-up already on record.
-- Written once and sealed, like every other record.

create table crane_setup_figures (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        text not null,
  vertical_id      text not null,
  setup_id         uuid not null,
  -- The counterweight on the crane, in pounds; 0 where it carries none.
  counterweight_lb integer check (counterweight_lb is null or (counterweight_lb >= 0 and counterweight_lb <= 10000000)),
  -- The mat or pad under the most loaded outrigger or track, in feet.
  mat_length_ft    numeric(5, 1) check (mat_length_ft is null or (mat_length_ft > 0 and mat_length_ft <= 200)),
  mat_width_ft     numeric(5, 1) check (mat_width_ft is null or (mat_width_ft > 0 and mat_width_ft <= 200)),
  recorded_at      timestamptz not null default now(),
  recorded_by      text not null check (btrim(recorded_by) <> ''),
  check ((mat_length_ft is null) = (mat_width_ft is null)),
  check (counterweight_lb is not null or mat_length_ft is not null),
  foreign key (tenant_id, setup_id) references crane_setup (tenant_id, id),
  -- A set-up has one set of figures.
  unique (tenant_id, setup_id)
);
create trigger written_once before update or delete on crane_setup_figures for each row execute function written_once();
create trigger seal_record after insert on crane_setup_figures for each row execute function seal_record();
alter table crane_setup_figures enable row level security;
create policy tenant_isolation on crane_setup_figures using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));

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
                           'designation', 'designation_end', 'designation_evidence', 'device_fitment', 'crane_setup_figures'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on crane_setup_figures to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the set-up figures: the connecting user may not grant';
end $$;
