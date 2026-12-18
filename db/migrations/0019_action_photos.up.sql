-- Photos kept with a corrective action: of what was found wrong, taken when
-- the action is raised, and of the work, taken with a progress note, with the
-- work marked done, or with its verification. Each photo belongs to the
-- action, and to the update it was taken with (none: taken when it was raised).
-- Written once and sealed, like every other record. A table of its own, not
-- a third kind of record on record_photo: a new column there would change the
-- hash of every photo already sealed.

-- An update is named together with its action, so a photo cannot be put on one
-- action's update while naming another action. A constraint on the existing
-- table changes none of its rows.
alter table action_update add constraint action_update_of_action unique (tenant_id, action_id, id);

create table action_photo (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  action_id      uuid not null,
  -- The update it was taken with; none where it was taken when the action was raised.
  update_id      uuid,
  -- Its place among the photos taken at that step, from 1.
  position       smallint not null check (position between 1 and 6),
  content_type   text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic')),
  byte_size      integer not null check (byte_size > 0 and byte_size <= 8388608),
  sha256         text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content        bytea not null check (octet_length(content) = byte_size),
  caption        text,
  recorded_at    timestamptz not null default now(),
  recorded_by    text not null check (btrim(recorded_by) <> ''),
  unique nulls not distinct (tenant_id, action_id, update_id, position),
  foreign key (tenant_id, action_id) references action_item (tenant_id, id),
  foreign key (tenant_id, action_id, update_id) references action_update (tenant_id, action_id, id),
  unique (tenant_id, id)
);
create index action_photo_by_action on action_photo (tenant_id, action_id);
create trigger written_once before update or delete on action_photo for each row execute function written_once();
create trigger seal_record after insert on action_photo for each row execute function seal_record();
alter table action_photo enable row level security;
create policy tenant_isolation on action_photo using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));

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
                           'designation', 'designation_end', 'designation_evidence', 'device_fitment', 'crane_setup_figures', 'action_photo'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on action_photo to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the action photos: the connecting user may not grant';
end $$;
