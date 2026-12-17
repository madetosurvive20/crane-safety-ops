-- 0012: lift briefings and corrective actions.
--
--   lift_briefing          a briefing held at a crane on a day: who led it,
--                          each topic covered or not applying, the lift plans
--                          on the crane that day, and the leader's statement
--   lift_briefing_sign_in  a person who signed in to it, for which role, and
--                          whether from their own account or by the leader
--   lift_briefing_refusal  a sign-in the rules refused (not certified for the
--                          role, not assigned to it, not on the roster), with
--                          the reasons: kept to show the check was made
--   action_item            a corrective action: what was found, where it came
--                          from, and (where known when raised) what is to be
--                          done, by whom, by when
--   action_update          each thing that happened to it after: an owner
--                          given, progress, the due date moved with the
--                          reason, done, verified or not, cancelled
--
-- Every row is written once and sealed into the company's hash chain. An
-- action's status is read from its updates; nothing is changed in place.
create table lift_briefing (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  briefing_date date not null,
  led_by        text not null check (btrim(led_by) <> ''),
  led_by_title  text,
  -- { topic id: 'covered' | 'not_applicable' }
  topics        jsonb not null check (jsonb_typeof(topics) = 'object'),
  -- The ids of the lift plans on the crane that day when it was held.
  plan_ids      jsonb not null default '[]'::jsonb check (jsonb_typeof(plan_ids) = 'array'),
  note          text,
  attestation   text not null check (btrim(attestation) <> ''),
  held_at       timestamptz not null default now(),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);
create table lift_briefing_sign_in (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  briefing_id   uuid not null,
  person_name   text not null check (btrim(person_name) <> ''),
  -- The person on the roster, where they are; one who is not names their employer.
  worker_id     uuid,
  employer      text,
  role          text not null check (btrim(role) <> ''),
  signed_how    text not null check (signed_how in ('own_account', 'by_leader')),
  statement     text not null check (btrim(statement) <> ''),
  signed_at     timestamptz not null default now(),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  check (worker_id is not null or btrim(coalesce(employer, '')) <> ''),
  foreign key (tenant_id, briefing_id) references lift_briefing (tenant_id, id),
  foreign key (tenant_id, worker_id) references worker (tenant_id, id),
  unique (tenant_id, id)
);
-- A person signs in to a briefing once.
create unique index lift_briefing_sign_in_once on lift_briefing_sign_in (tenant_id, briefing_id, lower(btrim(person_name)));
create table lift_briefing_refusal (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  briefing_id   uuid not null,
  person_name   text not null check (btrim(person_name) <> ''),
  worker_id     uuid,
  role          text not null check (btrim(role) <> ''),
  reasons       jsonb not null check (jsonb_typeof(reasons) = 'array' and jsonb_array_length(reasons) > 0),
  refused_at    timestamptz not null default now(),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, briefing_id) references lift_briefing (tenant_id, id),
  foreign key (tenant_id, worker_id) references worker (tenant_id, id),
  unique (tenant_id, id)
);
create table action_item (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  raised_on     date not null,
  raised_by     text not null check (btrim(raised_by) <> ''),
  raised_at     timestamptz not null default now(),
  equipment_id  uuid,
  source_kind   text not null check (source_kind in ('deficiency', 'tag', 'briefing', 'lift_plan', 'observation')),
  source_id     text,
  source_note   text,
  finding       text not null check (btrim(finding) <> ''),
  action        text,
  owner         text,
  due_on        date,
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  check (source_kind = 'observation' or source_id is not null),
  check ((owner is null) = (due_on is null)),
  check (owner is null or btrim(coalesce(action, '')) <> ''),
  check (due_on is null or due_on >= raised_on),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);
create table action_update (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  action_id     uuid not null,
  kind          text not null check (kind in ('assigned', 'progress', 'due_changed', 'done', 'verified', 'not_verified', 'cancelled')),
  note          text,
  owner         text,
  due_on        date,
  action        text,
  by_name       text not null check (btrim(by_name) <> ''),
  by_title      text,
  at            timestamptz not null default now(),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  check (kind <> 'assigned' or (btrim(coalesce(owner, '')) <> '' and due_on is not null and btrim(coalesce(action, '')) <> '')),
  check (kind <> 'due_changed' or (due_on is not null and btrim(coalesce(note, '')) <> '')),
  check (kind = 'assigned' or btrim(coalesce(note, '')) <> ''),
  foreign key (tenant_id, action_id) references action_item (tenant_id, id),
  unique (tenant_id, id)
);
create index lift_briefing_by_date on lift_briefing (tenant_id, briefing_date);
create index lift_briefing_sign_in_by_briefing on lift_briefing_sign_in (tenant_id, briefing_id);
create index lift_briefing_refusal_by_briefing on lift_briefing_refusal (tenant_id, briefing_id);
create index action_update_by_action on action_update (tenant_id, action_id);

do $$
declare t text;
begin
  foreach t in array array['lift_briefing', 'lift_briefing_sign_in', 'lift_briefing_refusal', 'action_item', 'action_update'] loop
    execute format('create trigger written_once before update or delete on %I for each row execute function written_once()', t);
    execute format('create trigger seal_record after insert on %I for each row execute function seal_record()', t);
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = current_setting(''app.tenant_id'', true)) with check (tenant_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;

-- The app's account reads and adds these records, and changes none.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on lift_briefing, lift_briefing_sign_in, lift_briefing_refusal, action_item, action_update to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the briefing and action records: the connecting user may not grant';
end $$;

-- The seal is checked over these tables too.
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
                           'lift_briefing', 'lift_briefing_sign_in', 'lift_briefing_refusal', 'action_item', 'action_update'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
