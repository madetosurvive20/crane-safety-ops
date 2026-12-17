-- Which safety devices and operational aids each crane has, and when it was
-- made: surveyed by a person designated to record repairs, and surveyed again
-- when it changes. The newest survey on or before a day is the one in force.
-- Written once and sealed, like every other record.

create table device_fitment (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  surveyed_on   date not null,
  surveyed_by   text not null check (btrim(surveyed_by) <> ''),
  -- A year, a month or a day; null when it is not known.
  made          text check (made is null or made ~ '^\d{4}(-\d{2}(-\d{2})?)?$'),
  -- The questions about how the crane is built, each answered: [{id, yes}].
  answers       jsonb not null check (jsonb_typeof(answers) = 'array'),
  -- Each device the crane is built with, fitted or not: [{id, fitted}].
  devices       jsonb not null check (jsonb_typeof(devices) = 'array'),
  note          text,
  attestation   text not null check (btrim(attestation) <> ''),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id)
);
create trigger written_once before update or delete on device_fitment for each row execute function written_once();
create trigger seal_record after insert on device_fitment for each row execute function seal_record();
alter table device_fitment enable row level security;
create policy tenant_isolation on device_fitment using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
create index device_fitment_by_crane on device_fitment (tenant_id, equipment_id, surveyed_on);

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
                           'designation', 'designation_end', 'designation_evidence', 'device_fitment'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on device_fitment to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the device fitment: the connecting user may not grant';
end $$;
