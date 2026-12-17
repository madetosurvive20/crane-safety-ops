-- A person in the records is one person, and the paper behind a designation
-- is kept with it.
--
-- The rules decide who may act by the name the person signs in under. Two
-- accounts of one company with the same name, or an account renamed to
-- someone else's name, would let one person act on another's designation.
-- From here on:
--
--   app_account           no two accounts of a company, open or closed, have
--                         the same name (letter case and spacing aside), and
--                         an account's name is never changed: a person who
--                         changes their name gets a new account
--   designation_evidence  a scan or photo of what a designation rests on (a
--                         certificate, a card, a letter), kept with its
--                         SHA-256: written once, sealed
--
-- Where a company already has two accounts with one name, this stops and
-- names them; close the extra account under a different name first.
create function name_key(p_name text) returns text language sql immutable strict as $$
  select lower(regexp_replace(btrim(p_name), '\s+', ' ', 'g'))
$$;

do $$
declare
  clash text;
begin
  select string_agg(format('%s: %s', tenant_id, names), '; ') into clash from (
    select tenant_id, string_agg(display_name || ' (' || username || ')', ', ' order by username) as names
    from app_account group by tenant_id, name_key(display_name) having count(*) > 1) d;
  if clash is not null then
    raise exception 'Accounts share a name, so the records cannot tell them apart: %. Give each person a distinct name before this change.', clash;
  end if;
end $$;

create unique index app_account_one_name on app_account (tenant_id, name_key(display_name));

create function account_name_kept() returns trigger language plpgsql as $$
begin
  if new.display_name is distinct from old.display_name then
    raise exception 'An account''s name is not changed: records and designations name the person by it. Make a new account and close this one.';
  end if;
  return new;
end $$;
create trigger account_name_kept before update on app_account for each row execute function account_name_kept();

create table designation_evidence (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  designation_id uuid not null references designation (id),
  -- Its place among the papers of its designation, from 1, in the order filed.
  position       smallint not null check (position >= 1),
  content_type   text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf')),
  byte_size      integer not null check (byte_size > 0 and byte_size <= 8388608),
  sha256         text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content        bytea not null check (octet_length(content) = byte_size),
  file_name      text,
  caption        text,
  recorded_at    timestamptz not null default now(),
  recorded_by    text not null check (btrim(recorded_by) <> ''),
  unique (designation_id, position)
);
create trigger written_once before update or delete on designation_evidence for each row execute function written_once();
create trigger seal_record after insert on designation_evidence for each row execute function seal_record();
alter table designation_evidence enable row level security;
create policy tenant_isolation on designation_evidence using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
create index designation_evidence_by_designation on designation_evidence (tenant_id, designation_id);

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
                           'designation', 'designation_end', 'designation_evidence'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on designation_evidence to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the designation evidence: the connecting user may not grant';
end $$;
