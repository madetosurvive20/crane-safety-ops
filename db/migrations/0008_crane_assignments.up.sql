-- 0008: who works which crane on which day.
--
-- An assignment names a day, a crane, a person on the roster and the role
-- they fill (operator, rigger, signal person, A/D director). The morning board
-- checks each one against the crane's own record and the person's
-- certification file as they stand that morning.
--
-- An assignment is written once and sealed. Taking it back is a cancellation:
-- a later record that names it and says why, leaving the assignment as it was.
create table crane_assignment (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  work_date     date not null,
  equipment_id  uuid not null,
  worker_id     uuid not null,
  role          text not null check (btrim(role) <> ''),
  site          text,
  note          text,
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  foreign key (tenant_id, worker_id) references worker (tenant_id, id),
  unique (tenant_id, id)
);

create table crane_assignment_cancellation (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  assignment_id uuid not null,
  reason        text not null check (btrim(reason) <> ''),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, assignment_id) references crane_assignment (tenant_id, id),
  -- Cancelled once.
  unique (tenant_id, assignment_id),
  unique (tenant_id, id)
);

create index crane_assignment_by_day on crane_assignment (tenant_id, work_date);

do $$
declare t text;
begin
  foreach t in array array['crane_assignment', 'crane_assignment_cancellation'] loop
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
                           'certification_evidence_detail', 'equipment', 'equipment_inspection', 'equipment_assembly',
                           'crane_assignment', 'crane_assignment_cancellation'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
