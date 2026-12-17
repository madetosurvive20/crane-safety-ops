-- 0010: what is recorded in the field.
--
--   crane_tag              a crane tagged out of service by anyone who sees a
--                          reason to stop it, with the reason and where the tag is
--   crane_tag_clearance    the tag taken off, by a person designated to, saying
--                          what was done; the tag stays on record
--   crane_wind_limit       the manufacturer's highest wind speed for working the
--                          crane, and where that figure comes from; a later entry
--                          replaces an earlier one, which stays on record
--   wind_reading           a wind speed read at a crane, when, and how
--   record_photo           a photo taken with an inspection or a tag, kept with
--                          its SHA-256
--
-- Every row is written once and sealed into the company's hash chain.
create table crane_tag (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  tagged_at     timestamptz not null default now(),
  reason        text not null check (btrim(reason) <> ''),
  tag_location  text,
  tagged_by     text not null check (btrim(tagged_by) <> ''),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);

create table crane_tag_clearance (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       text not null,
  vertical_id     text not null,
  tag_id          uuid not null,
  cleared_at      timestamptz not null default now(),
  what_was_done   text not null check (btrim(what_was_done) <> ''),
  cleared_by      text not null check (btrim(cleared_by) <> ''),
  cleared_by_title text,
  recorded_at     timestamptz not null default now(),
  recorded_by     text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, tag_id) references crane_tag (tenant_id, id),
  -- A tag comes off once.
  unique (tenant_id, tag_id),
  unique (tenant_id, id)
);

create table crane_wind_limit (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  max_mph       numeric(5, 1) not null check (max_mph > 0 and max_mph < 200),
  source        text not null check (btrim(source) <> ''),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);

create table wind_reading (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  read_at       timestamptz not null,
  speed_mph     numeric(5, 1) not null check (speed_mph >= 0 and speed_mph < 250),
  gust_mph      numeric(5, 1) check (gust_mph is null or (gust_mph >= speed_mph and gust_mph < 250)),
  source        text not null check (source in ('crane_anemometer', 'handheld', 'forecast')),
  note          text,
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);

create table record_photo (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  equipment_id   uuid not null,
  inspection_id  uuid,
  tag_id         uuid,
  -- Its place among the photos of its record, from 1.
  position       smallint not null check (position between 1 and 6),
  content_type   text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic')),
  byte_size      integer not null check (byte_size > 0 and byte_size <= 8388608),
  sha256         text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content        bytea not null check (octet_length(content) = byte_size),
  caption        text,
  recorded_at    timestamptz not null default now(),
  recorded_by    text not null check (btrim(recorded_by) <> ''),
  check (num_nonnulls(inspection_id, tag_id) = 1),
  unique nulls not distinct (tenant_id, inspection_id, tag_id, position),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  foreign key (tenant_id, inspection_id) references equipment_inspection (tenant_id, id),
  foreign key (tenant_id, tag_id) references crane_tag (tenant_id, id),
  unique (tenant_id, id)
);

create index crane_tag_by_equipment on crane_tag (tenant_id, equipment_id, tagged_at);
create index wind_reading_by_time on wind_reading (tenant_id, read_at);
create index record_photo_by_inspection on record_photo (tenant_id, inspection_id);
create index record_photo_by_tag on record_photo (tenant_id, tag_id);

do $$
declare t text;
begin
  foreach t in array array['crane_tag', 'crane_tag_clearance', 'crane_wind_limit', 'wind_reading', 'record_photo'] loop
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
    grant select, insert on crane_tag, crane_tag_clearance, crane_wind_limit, wind_reading, record_photo to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the field records: the connecting user may not grant';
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
                           'crane_tag', 'crane_tag_clearance', 'crane_wind_limit', 'wind_reading', 'record_photo'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
