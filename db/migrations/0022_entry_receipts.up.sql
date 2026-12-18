-- How an inspection, a tag or a wind reading reached the app: straight from
-- the form, or kept on a phone with no signal and sent later.
--
--   entry_receipt  one row for each entry a phone sent with a reference of its
--                  own (ref), whether it was sent at once or later:
--                    - ref: made on the phone when Save was pressed; an entry
--                      sent twice (the answer was lost) is kept once
--                    - taken_at: when Save was pressed, by the phone's clock
--                    - phone_now: the phone's clock when it was sent, for an
--                      entry sent later; the difference from received_at is
--                      how far the phone's clock was off
--                    - received_at: when it reached the app, by the app's clock
--                    - record_time: the time the record itself was given: the
--                      app's clock for an entry sent at once, and for one sent
--                      later, taken_at corrected by how far the phone's clock
--                      was off
--                  Written in the same transaction as the record it is for.
--
-- Written once and sealed, like the records it is about.
create table entry_receipt (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  ref           uuid not null,
  record_table  text not null check (record_table in ('equipment_inspection', 'crane_tag', 'wind_reading')),
  record_id     uuid not null,
  account_id    uuid not null,
  sent_late     boolean not null,
  taken_at      timestamptz not null,
  phone_now     timestamptz,
  received_at   timestamptz not null default now(),
  record_time   timestamptz not null,
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  check (not sent_late or phone_now is not null),
  unique (tenant_id, ref),
  unique (tenant_id, record_table, record_id),
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  foreign key (tenant_id, account_id) references app_account (tenant_id, id)
);

create trigger written_once before update or delete on entry_receipt for each row execute function written_once();
create trigger seal_record after insert on entry_receipt for each row execute function seal_record();

alter table entry_receipt enable row level security;
create policy tenant_isolation on entry_receipt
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
                           'contact_detail', 'reminder_message', 'reminder_attempt', 'entry_receipt'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on entry_receipt to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted entry_receipt: the connecting user may not grant';
end $$;
