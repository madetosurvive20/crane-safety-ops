-- 0007: records about equipment rather than people.
--
-- A piece of equipment, its inspections, and the work of putting it up and
-- taking it down. For a crane: the shift, monthly and annual inspections, the
-- inspection of each component before a tower crane is erected, the inspection
-- and load test after, the repair that returns it to service; and each
-- erecting, climbing and dismantling, with who directed it, who was on the
-- crew and was instructed, and what was addressed before the work started.
--
-- Every row is written once and sealed into the tenant's hash chain, like the
-- certification records. A correction is a later record: a repair inspection
-- names the deficiencies it corrects, and leaves the inspection that found them
-- as it was. What a line of work inspects, and what each record must answer,
-- is in its vertical file; the database keeps the shape and the seal.
create table equipment (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_number text not null check (btrim(equipment_number) <> ''),
  equipment_type   text not null check (btrim(equipment_type) <> ''),
  make          text,
  model         text,
  serial_number text,
  description   text,
  attestation   text not null check (btrim(attestation) <> ''),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  unique (tenant_id, equipment_number),
  unique (tenant_id, id)
);

create table equipment_inspection (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       text not null,
  vertical_id     text not null,
  equipment_id    uuid not null,
  kind            text not null check (btrim(kind) <> ''),
  inspected_on    date not null,
  inspected_by    text not null check (btrim(inspected_by) <> ''),
  inspector_title text,
  site            text,
  -- Each item checked: {item, result, note, disposition}.
  items           jsonb not null check (jsonb_typeof(items) = 'array'),
  -- Deficiencies found earlier and watched, checked again: {inspection_id, item, note, disposition}.
  monitored       jsonb not null default '[]'::jsonb check (jsonb_typeof(monitored) = 'array'),
  -- Deficiencies found earlier and now corrected: {inspection_id, item, note}.
  corrects        jsonb not null default '[]'::jsonb check (jsonb_typeof(corrects) = 'array'),
  -- {weights, test_load, procedure, result}, for an inspection that includes a load test.
  load_test       jsonb check (load_test is null or jsonb_typeof(load_test) = 'object'),
  summary         text,
  attestation     text not null check (btrim(attestation) <> ''),
  recorded_at     timestamptz not null default now(),
  recorded_by     text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);

create table equipment_assembly (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           text not null,
  vertical_id         text not null,
  equipment_id        uuid not null,
  work                text not null check (btrim(work) <> ''),
  site                text not null check (btrim(site) <> ''),
  started_on          date not null,
  completed_on        date not null check (completed_on >= started_on),
  director_worker_id  uuid not null,
  director_number     text not null,
  director_name       text not null,
  procedures          text not null check (btrim(procedures) <> ''),
  procedures_reviewed boolean not null,
  used_before         text,
  configuration       text not null check (btrim(configuration) <> ''),
  -- Who was on the crew: {name, worker_number, role, briefed}.
  crew                jsonb not null check (jsonb_typeof(crew) = 'array' and jsonb_array_length(crew) > 0),
  -- What was addressed: {check, result, note}.
  checks              jsonb not null check (jsonb_typeof(checks) = 'array'),
  summary             text,
  attestation         text not null check (btrim(attestation) <> ''),
  recorded_at         timestamptz not null default now(),
  recorded_by         text not null check (btrim(recorded_by) <> ''),
  check (procedures_reviewed or coalesce(btrim(used_before), '') <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  foreign key (tenant_id, director_worker_id) references worker (tenant_id, id),
  unique (tenant_id, id)
);

create index equipment_inspection_by_equipment on equipment_inspection (tenant_id, equipment_id, inspected_on);
create index equipment_assembly_by_equipment on equipment_assembly (tenant_id, equipment_id, started_on);

do $$
declare t text;
begin
  foreach t in array array['equipment', 'equipment_inspection', 'equipment_assembly'] loop
    execute format('create trigger written_once before update or delete on %I for each row execute function written_once()', t);
    execute format('create trigger seal_record after insert on %I for each row execute function seal_record()', t);
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = current_setting(''app.tenant_id'', true)) with check (tenant_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;

-- The seal is checked over these tables too.
create or replace function sealed_record_hashes() returns table (table_name text, record_id text, record_hash text)
language plpgsql stable security definer set search_path = public set timezone = 'UTC' as $$
declare t text;
begin
  foreach t in array array['medical_examination', 'medical_examination_result', 'certification_evidence', 'certification_decision',
                           'certificate', 'certification_amendment', 'certification_attachment',
                           'certification_evidence_detail', 'equipment', 'equipment_inspection', 'equipment_assembly'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
