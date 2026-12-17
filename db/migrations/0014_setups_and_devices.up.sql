-- Mobile cranes, and the devices on every crane:
--
--   crane_setup          a mobile crane set up at a site: where, when, by whom, on
--                        what support (outriggers fully or partly out, on rubber,
--                        on crawlers), and each set-up check answered met or not
--                        met, with a note
--   crane_setup_end      the crane rigged down or moved off that set-up
--   device_fault         a safety device or operational aid found not working,
--                        with the temporary alternative measures taken
--   device_fault_update  parts ordered, parts received, or the repair, by a
--                        person designated to record repairs
--
-- Every row is written once and sealed into the company's hash chain.
create table crane_setup (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  site          text not null check (btrim(site) <> ''),
  set_up_at     timestamptz not null,
  set_up_by     text not null check (btrim(set_up_by) <> ''),
  support       text not null check (btrim(support) <> ''),
  mats          text,
  checks        jsonb not null check (jsonb_typeof(checks) = 'array' and jsonb_array_length(checks) > 0),
  note          text,
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);
create table crane_setup_end (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  setup_id      uuid not null,
  ended_at      timestamptz not null,
  ended_by      text not null check (btrim(ended_by) <> ''),
  note          text,
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, setup_id) references crane_setup (tenant_id, id),
  -- A set-up ends once.
  unique (tenant_id, setup_id)
);
create table device_fault (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  device        text not null check (btrim(device) <> ''),
  found_at      timestamptz not null,
  what          text not null check (btrim(what) <> ''),
  measures      text,
  reported_by   text not null check (btrim(reported_by) <> ''),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);
create table device_fault_update (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  fault_id      uuid not null,
  kind          text not null check (kind in ('parts_ordered', 'parts_received', 'repaired')),
  happened_on   date not null,
  note          text not null check (btrim(note) <> ''),
  by_name       text not null check (btrim(by_name) <> ''),
  by_title      text,
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, fault_id) references device_fault (tenant_id, id),
  -- Each step happens once for a fault.
  unique (tenant_id, fault_id, kind)
);
create index crane_setup_by_crane on crane_setup (tenant_id, equipment_id, set_up_at);
create index device_fault_by_crane on device_fault (tenant_id, equipment_id, found_at);

do $$
declare t text;
begin
  foreach t in array array['crane_setup', 'crane_setup_end', 'device_fault', 'device_fault_update'] loop
    execute format('create trigger written_once before update or delete on %I for each row execute function written_once()', t);
    execute format('create trigger seal_record after insert on %I for each row execute function seal_record()', t);
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = current_setting(''app.tenant_id'', true)) with check (tenant_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on crane_setup, crane_setup_end, device_fault, device_fault_update to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the set-up and device records: the connecting user may not grant';
end $$;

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
                           'crane_setup', 'crane_setup_end', 'device_fault', 'device_fault_update'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
