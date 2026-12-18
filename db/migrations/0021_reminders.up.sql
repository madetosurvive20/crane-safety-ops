-- Reminders by email and text, and the record that they were sent.
--
--   contact_detail    an email address or a mobile number for one person,
--                     a person on the roster (by worker number) or an
--                     account holder who is not on it. Written once: a
--                     change is a new row, and the newest row for a person
--                     and a channel is the one in force. A row with no
--                     address takes the address off. A number is texted
--                     only with the person's agreement on record (consent).
--   reminder_message  one message to one person by one channel: what it
--                     said, to which address, why that person was told, and
--                     the rule it came from (reason_key). Written before it
--                     is sent; the same reason is never sent twice to the
--                     same person by the same channel.
--   reminder_attempt  each try at delivering a message, and what came of it.
--
-- All three are written once and sealed: what a person was told, when, and
-- whether it reached them is read later the way it was.
create table contact_detail (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           text not null,
  vertical_id         text not null,
  worker_number       text,
  account_id          uuid,
  channel             text not null check (channel in ('email', 'text')),
  address             text check (address is null
                        or (channel = 'email' and length(address) <= 254 and address ~ '^[^@[:space:]<>",;]+@[^@[:space:]<>",;]+\.[^@[:space:]<>",;]+$')
                        or (channel = 'text' and address ~ '^\+[1-9][0-9]{7,14}$')),
  consent             text check (consent is null or btrim(consent) <> ''),
  recorded_at         timestamptz not null default now(),
  recorded_by         text not null check (btrim(recorded_by) <> ''),
  recorded_by_account uuid,
  check ((worker_number is null) <> (account_id is null)),
  check (channel <> 'text' or address is null or consent is not null),
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  foreign key (tenant_id, worker_number) references worker (tenant_id, worker_number),
  foreign key (tenant_id, account_id) references app_account (tenant_id, id)
);
create index contact_detail_person on contact_detail (tenant_id, worker_number, account_id, channel, recorded_at);

create table reminder_message (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       text not null,
  vertical_id     text not null,
  reason_key      text not null check (length(reason_key) between 1 and 400),
  kind            text not null check (kind in ('stop', 'coming_due', 'past_due')),
  recipient_key   text not null check (recipient_key ~ '^(worker|account):.+$'),
  recipient_name  text not null check (btrim(recipient_name) <> ''),
  why             text not null check (btrim(why) <> ''),
  channel         text not null check (channel in ('email', 'text')),
  address         text not null check (btrim(address) <> ''),
  subject         text not null check (btrim(subject) <> ''),
  body            text not null check (btrim(body) <> '' and length(body) <= 4000),
  equipment_number text,
  worker_number   text,
  created_at      timestamptz not null default now(),
  recorded_by     text not null default 'Reminders (automatic)' check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  unique (tenant_id, id),
  unique (tenant_id, reason_key, recipient_key, channel)
);
create index reminder_message_created on reminder_message (tenant_id, created_at);

create table reminder_attempt (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  message_id    uuid not null,
  attempted_at  timestamptz not null default now(),
  outcome       text not null check (outcome in ('sent', 'failed', 'not_sent')),
  service       text not null check (btrim(service) <> ''),
  service_id    text,
  error_code    text,
  detail        text check (detail is null or length(detail) <= 1000),
  foreign key (tenant_id, message_id) references reminder_message (tenant_id, id)
);
create index reminder_attempt_message on reminder_attempt (tenant_id, message_id, attempted_at);

create trigger written_once before update or delete on contact_detail for each row execute function written_once();
create trigger seal_record after insert on contact_detail for each row execute function seal_record();
create trigger written_once before update or delete on reminder_message for each row execute function written_once();
create trigger seal_record after insert on reminder_message for each row execute function seal_record();
create trigger written_once before update or delete on reminder_attempt for each row execute function written_once();
create trigger seal_record after insert on reminder_attempt for each row execute function seal_record();

alter table contact_detail enable row level security;
create policy tenant_isolation on contact_detail
  using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
alter table reminder_message enable row level security;
create policy tenant_isolation on reminder_message
  using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
alter table reminder_attempt enable row level security;
create policy tenant_isolation on reminder_attempt
  using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));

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
                           'designation', 'designation_end', 'designation_evidence', 'device_fitment', 'crane_setup_figures', 'action_photo',
                           'certification_document',
                           'contact_detail', 'reminder_message', 'reminder_attempt'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on contact_detail, reminder_message, reminder_attempt to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the reminder tables: the connecting user may not grant';
end $$;
