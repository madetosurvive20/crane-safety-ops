-- Shift briefings and who signed in to them, certification files, the people a
-- tenant names to do what only a named person may do.
--
-- Three rules are kept by the database itself, not by the code that calls it:
--
--   written once   A certification record, a medical examination and a
--                  sign-in cannot be changed, and all but the sign-in cannot
--                  be deleted. A correction is an
--                  amendment kept beside the record.
--   sealed         Each of those records except the sign-in is entered, as it
--                  is written, in a chain of SHA-256 hashes kept per tenant:
--                  the hash of the record, and a hash of that with the hash
--                  of the record sealed before it.
--   second lock    The results of a medical examination, and a correction
--                  or an attached file that concerns one, are read and
--                  written only for the account of a person the tenant has
--                  designated to keep medical records, in force that day.
--
-- Only the owner of the tables can set these rules aside (by disabling a
-- trigger), which is how an import is undone; an account the application
-- connects with cannot.

-- ── Shift briefings ─────────────────────────────────────────────────────────
create table briefing (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  briefing_date date not null,
  published     boolean not null default false,
  intro         text,
  -- What it covered, in order: [{ kind, reference, title, text }].
  items         jsonb not null default '[]'::jsonb check (jsonb_typeof(items) = 'array'),
  approved_by   text,
  approved_at   timestamptz,
  created_at    timestamptz not null default now(),
  source_table  text,
  source_id     text,
  source_extra  jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  unique (tenant_id, id)
);
-- One published briefing a day: two would leave it open which of them was given.
create unique index briefing_one_published_a_day on briefing (tenant_id, briefing_date) where published;

create table briefing_attendance (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  briefing_date date not null,
  worker_name   text,
  worker_number text,
  job           text,
  worksite      text,
  crew          text,
  submitted_at  timestamptz not null default now(),
  source_table  text,
  source_id     text,
  source_extra  jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id)
);
create index briefing_attendance_by_day on briefing_attendance (tenant_id, briefing_date);

-- ── People named by the tenant ──────────────────────────────────────────────
create table designation (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  kind          text not null check (btrim(kind) <> ''),
  -- The account of the person designated, where they have one.
  user_id       text,
  person_name   text not null check (btrim(person_name) <> ''),
  title         text,
  designated_on date not null,
  ended_on      date,
  ended_by      text,
  note          text,
  recorded_at   timestamptz not null default now(),
  recorded_by   text,
  source_table  text,
  source_id     text,
  source_extra  jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  check (ended_on is null or ended_on >= designated_on)
);

-- A record written here says who wrote it and when. A row brought in from an
-- earlier system (source_table is set) is kept as it was, with whatever that
-- system recorded of the two.
--
-- ── Certification files ─────────────────────────────────────────────────────
-- What a certification file says of the person that the roster does not. Kept
-- apart from the roster so that an export of the roster does not carry it.
create table certification_holder (
  tenant_id              text not null,
  vertical_id            text not null,
  worker_id              uuid not null,
  physical_description   text,
  birth_year             integer check (birth_year is null or birth_year between 1900 and 2100),
  active                 boolean not null default true,
  employer_issued_device boolean not null default false,
  recorded_at            timestamptz not null default now(),
  recorded_by            text,
  source_table           text,
  source_id              text,
  source_extra           jsonb,
  primary key (tenant_id, worker_id),
  foreign key (tenant_id, worker_id) references worker (tenant_id, id)
);

-- A medical examination, as everyone who may see the file is told of it: that
-- it took place and whether the standard was met. The results are below.
create table medical_examination (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    text not null,
  vertical_id  text not null,
  worker_id    uuid not null,
  exam_date    date not null,
  standard_met boolean not null,
  restrictions text,
  attestation  text not null check (btrim(attestation) <> ''),
  recorded_at  timestamptz default now(),
  recorded_by  text,
  check (source_table is not null or (recorded_at is not null and coalesce(btrim(recorded_by), '') <> '')),
  source_table text,
  source_id    text,
  source_extra jsonb,
  foreign key (tenant_id, worker_id) references certification_holder (tenant_id, worker_id),
  unique (tenant_id, id)
);
create table medical_examination_result (
  -- The examination these are the results of.
  id               uuid primary key,
  tenant_id        text not null,
  vertical_id      text not null,
  examiner         text not null check (btrim(examiner) <> ''),
  vision           text not null check (btrim(vision) <> ''),
  hearing          text not null check (btrim(hearing) <> ''),
  results          text not null check (btrim(results) <> ''),
  examiner_opinion text,
  source_table     text,
  source_id        text,
  source_extra     jsonb,
  foreign key (tenant_id, id) references medical_examination (tenant_id, id)
);

create table certification_evidence (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    text not null,
  vertical_id  text not null,
  worker_id    uuid not null,
  program      text,
  kind         text not null check (btrim(kind) <> ''),
  event_date   date not null,
  result       text not null default 'noted' check (result in ('pass', 'fail', 'eligible', 'ineligible', 'noted')),
  score        numeric check (score is null or (score >= 0 and score <= 100)),
  source       text,
  conducted_by text,
  summary      text not null check (btrim(summary) <> ''),
  entered_late boolean not null default false,
  attestation  text not null check (btrim(attestation) <> ''),
  recorded_at  timestamptz default now(),
  recorded_by  text,
  check (source_table is not null or (recorded_at is not null and coalesce(btrim(recorded_by), '') <> '')),
  source_table text,
  source_id    text,
  source_extra jsonb,
  foreign key (tenant_id, worker_id) references certification_holder (tenant_id, worker_id),
  unique (tenant_id, id)
);
create table certification_decision (
  id                       uuid primary key default gen_random_uuid(),
  tenant_id                text not null,
  vertical_id              text not null,
  worker_id                uuid not null,
  program                  text not null check (btrim(program) <> ''),
  service_class            text not null check (btrim(service_class) <> ''),
  decision                 text not null check (decision in ('certified', 'recertified', 'denied', 'suspended', 'reinstated', 'revoked')),
  decision_date            date not null,
  expires_on               date,
  restrictions             text,
  basis                    text,
  ineligible_until         date,
  -- The evidence the decision relied on.
  relied_on                uuid[] not null default '{}',
  examination_id           uuid,
  relies_on_other_employer boolean not null default false,
  carried_forward          boolean not null default false,
  attestation              text not null check (btrim(attestation) <> ''),
  recorded_at              timestamptz default now(),
  recorded_by              text,
  check (source_table is not null or (recorded_at is not null and coalesce(btrim(recorded_by), '') <> '')),
  source_table             text,
  source_id                text,
  source_extra             jsonb,
  foreign key (tenant_id, worker_id) references certification_holder (tenant_id, worker_id),
  foreign key (tenant_id, examination_id) references medical_examination (tenant_id, id),
  unique (tenant_id, id)
);
create table certificate (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          text not null,
  vertical_id        text not null,
  worker_id          uuid not null,
  certificate_number text not null check (btrim(certificate_number) <> ''),
  decision_id        uuid not null,
  program            text not null,
  form               text not null default 'paper' check (form in ('paper', 'electronic', 'both')),
  temporary          boolean not null default false,
  issued_on          date not null,
  valid_until        date,
  issued_late        boolean not null default false,
  service_class      text not null,
  restrictions       text,
  effective_date     date not null,
  expires_on         date not null,
  signed_by          text,
  signer_title       text not null check (btrim(signer_title) <> ''),
  -- What the certificate said of its holder on the day it was issued, kept as issued whatever the file says later.
  employer_name      text,
  holder_name        text,
  holder_number      text,
  holder_description text,
  holder_birth_year  integer,
  last_monitored_on  date,
  statement          text,
  attestation        text not null check (btrim(attestation) <> ''),
  recorded_at        timestamptz default now(),
  recorded_by        text,
  check (source_table is not null or (recorded_at is not null and coalesce(btrim(recorded_by), '') <> '')),
  source_table       text,
  source_id          text,
  source_extra       jsonb,
  foreign key (tenant_id, worker_id) references certification_holder (tenant_id, worker_id),
  foreign key (tenant_id, decision_id) references certification_decision (tenant_id, id),
  unique (tenant_id, certificate_number)
);
create table certification_amendment (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    text not null,
  vertical_id  text not null,
  worker_id    uuid not null,
  target       text not null check (target in ('decision', 'evidence', 'certificate', 'examination')),
  target_id    uuid not null,
  amendment    text not null check (btrim(amendment) <> ''),
  reason       text not null check (btrim(reason) <> ''),
  attestation  text not null check (btrim(attestation) <> ''),
  recorded_at  timestamptz default now(),
  recorded_by  text,
  check (source_table is not null or (recorded_at is not null and coalesce(btrim(recorded_by), '') <> '')),
  source_table text,
  source_id    text,
  source_extra jsonb,
  foreign key (tenant_id, worker_id) references certification_holder (tenant_id, worker_id)
);
-- A file kept with a record. The file itself is stored elsewhere; this is its name, its size and the hash it was stored under.
create table certification_attachment (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    text not null,
  vertical_id  text not null,
  worker_id    uuid not null,
  target       text not null check (target in ('decision', 'evidence', 'examination')),
  target_id    uuid not null,
  file_name    text not null check (btrim(file_name) <> ''),
  media_type   text,
  size_bytes   bigint not null check (size_bytes >= 0),
  sha256       text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  storage_path text,
  recorded_at  timestamptz default now(),
  recorded_by  text,
  source_table text,
  source_id    text,
  source_extra jsonb,
  foreign key (tenant_id, worker_id) references certification_holder (tenant_id, worker_id)
);

-- ── The seal ────────────────────────────────────────────────────────────────
create table record_seal (
  seq           bigint generated always as identity primary key,
  tenant_id     text not null,
  table_name    text not null,
  record_id     text not null,
  record_hash   text not null,
  previous_hash text,
  chain_hash    text not null,
  sealed_at     timestamptz not null default now(),
  unique (tenant_id, table_name, record_id)
);

-- The hash of a record: SHA-256 of the row written as JSON, with times in UTC
-- so that the same row gives the same hash whoever asks and from wherever.
create function record_hash(p_row jsonb) returns text language sql immutable as $$
  select encode(sha256(convert_to(p_row::text, 'UTF8')), 'hex')
$$;

create function seal_record() returns trigger language plpgsql set timezone = 'UTC' as $$
declare
  v_previous text;
  v_hash     text;
begin
  -- One record of a tenant is sealed at a time, so the chain has one order.
  perform pg_advisory_xact_lock(hashtext('record_seal:' || new.tenant_id));
  select chain_hash into v_previous from record_seal where tenant_id = new.tenant_id order by seq desc limit 1;
  v_hash := record_hash(to_jsonb(new));
  insert into record_seal (tenant_id, table_name, record_id, record_hash, previous_hash, chain_hash)
  values (new.tenant_id, tg_table_name, new.id::text, v_hash, v_previous,
          encode(sha256(convert_to(coalesce(v_previous, '') || v_hash, 'UTF8')), 'hex'));
  return null;
end $$;

create function written_once() returns trigger language plpgsql as $$
begin
  raise exception 'A % record is written once: it cannot be % afterwards. A correction is recorded as an amendment beside it.',
    replace(tg_table_name, '_', ' '), case tg_op when 'UPDATE' then 'changed' else 'removed' end;
end $$;

create function seal_is_kept() returns trigger language plpgsql as $$
begin
  raise exception 'The seal cannot be % afterwards.', case tg_op when 'UPDATE' then 'changed' else 'removed' end;
end $$;
create trigger seal_is_kept before update or delete on record_seal for each row execute function seal_is_kept();

do $$
declare t text;
begin
  foreach t in array array['medical_examination', 'medical_examination_result', 'certification_evidence', 'certification_decision',
                           'certificate', 'certification_amendment', 'certification_attachment'] loop
    execute format('create trigger written_once before update or delete on %I for each row execute function written_once()', t);
    execute format('create trigger seal_record after insert on %I for each row execute function seal_record()', t);
  end loop;
end $$;

-- A sign-in is not changed. It can be removed when the time to keep it has run.
create trigger written_once before update on briefing_attendance for each row execute function written_once();

-- ── Who may see what ────────────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['briefing', 'briefing_attendance', 'designation', 'certification_holder', 'medical_examination',
                           'certification_evidence', 'certification_decision', 'certificate', 'certification_amendment',
                           'certification_attachment', 'record_seal'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = current_setting(''app.tenant_id'', true)) with check (tenant_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;

-- The second lock. app.user_id is the account the application is acting for.
create function keeps_medical_records(p_tenant text) returns boolean language sql stable as $$
  select exists (
    select 1 from designation d
    where d.tenant_id = p_tenant and d.kind = 'medical_custodian' and d.user_id = current_setting('app.user_id', true)
      and d.designated_on <= current_date and (d.ended_on is null or d.ended_on > current_date))
$$;
alter table medical_examination_result enable row level security;
create policy tenant_isolation on medical_examination_result
  using (tenant_id = current_setting('app.tenant_id', true) and keeps_medical_records(tenant_id))
  with check (tenant_id = current_setting('app.tenant_id', true) and keeps_medical_records(tenant_id));

-- A correction to a medical examination says what the examination said, and a
-- file kept with one is an audiogram or the like. Both are behind the same lock.
drop policy tenant_isolation on certification_amendment;
create policy tenant_isolation on certification_amendment
  using (tenant_id = current_setting('app.tenant_id', true) and (target <> 'examination' or keeps_medical_records(tenant_id)))
  with check (tenant_id = current_setting('app.tenant_id', true) and (target <> 'examination' or keeps_medical_records(tenant_id)));
drop policy tenant_isolation on certification_attachment;
create policy tenant_isolation on certification_attachment
  using (tenant_id = current_setting('app.tenant_id', true) and (target <> 'examination' or keeps_medical_records(tenant_id)))
  with check (tenant_id = current_setting('app.tenant_id', true) and (target <> 'examination' or keeps_medical_records(tenant_id)));

-- What every sealed record of the asking tenant hashes to now. The seal can
-- then be checked by anyone the tenant lets check it, the records behind the
-- second lock included: a hash leaves the database, never a record. It runs
-- with its owner's rights for that reason, and reads one tenant only.
create function sealed_record_hashes() returns table (table_name text, record_id text, record_hash text)
language plpgsql stable security definer set search_path = public set timezone = 'UTC' as $$
declare t text;
begin
  foreach t in array array['medical_examination', 'medical_examination_result', 'certification_evidence', 'certification_decision',
                           'certificate', 'certification_amendment', 'certification_attachment'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
