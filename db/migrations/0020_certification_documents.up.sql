-- The document behind a certification record: the signed evaluation form,
-- the operator's card, the training roster, the letter a decision rests on.
-- Until now a file kept with a record was noted by its name, size and SHA-256
-- (certification_attachment) and stored somewhere else. From here on the
-- document itself can be kept in the records:
--
--   certification_document  the bytes of one file noted in
--                           certification_attachment, one to one. It must
--                           match its note: the same company, the same kind
--                           of record, the same size and the same SHA-256.
--                           Written once, sealed.
--
-- A file kept with a medical examination is behind the same lock as the
-- examination's results: only an account designated to keep medical records
-- reads or writes it. The note of a file stays as it is: a table of its own,
-- not a column on certification_attachment, whose sealed rows would hash
-- differently with a column added.
create table certification_document (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  attachment_id uuid not null unique references certification_attachment (id),
  -- The kind of record it is kept with, as its note says: the medical lock reads it.
  target        text not null check (target in ('decision', 'evidence', 'examination')),
  content_type  text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf')),
  byte_size     integer not null check (byte_size > 0 and byte_size <= 8388608),
  sha256        text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content       bytea not null check (octet_length(content) = byte_size),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> '')
);

-- The bytes are the file the note describes, or they are not kept. The hash is
-- worked out here from the bytes, not taken from whoever sent them.
create function document_matches_note() returns trigger language plpgsql security definer set search_path = public as $$
declare a certification_attachment;
begin
  select * into a from certification_attachment where id = new.attachment_id;
  if a.id is null or a.tenant_id <> new.tenant_id then
    raise exception 'A document is kept with a file noted for the same company.';
  end if;
  if a.target <> new.target then
    raise exception 'A document is kept with the kind of record its note names (%).', a.target;
  end if;
  if encode(sha256(new.content), 'hex') <> new.sha256 or new.sha256 <> a.sha256 or new.byte_size <> a.size_bytes then
    raise exception 'The document is not the file its note describes: its size or SHA-256 differs.';
  end if;
  return new;
end $$;
create trigger document_matches_note before insert on certification_document for each row execute function document_matches_note();
create trigger written_once before update or delete on certification_document for each row execute function written_once();
create trigger seal_record after insert on certification_document for each row execute function seal_record();
alter table certification_document enable row level security;
create policy tenant_isolation on certification_document
  using (tenant_id = current_setting('app.tenant_id', true) and (target <> 'examination' or keeps_medical_records(tenant_id)))
  with check (tenant_id = current_setting('app.tenant_id', true) and (target <> 'examination' or keeps_medical_records(tenant_id)));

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
                           'certification_document'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crane_app') then
    grant select, insert on certification_document to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the certification documents: the connecting user may not grant';
end $$;
