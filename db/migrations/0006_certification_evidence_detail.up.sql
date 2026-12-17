-- 0006: what a credential or an evaluation says, beyond its date and result.
--
-- A crane operator's certification is relied on for what it says: who issued
-- it, its number, the type of crane and the capacity it covers, and the day it
-- runs out. An operator's evaluation is relied on for the equipment it was
-- done on: make, model and configuration. Those are kept here, one row beside
-- the evidence they belong to, with the same id.
--
-- A table of its own, not new columns on certification_evidence: every record
-- of that table is sealed as the hash of its whole row, and a new column would
-- change the hash of every record already sealed. This row is sealed in its
-- own right, written once like the evidence it belongs to, and read by the
-- same tenant only.
create table certification_evidence_detail (
  id          uuid primary key,
  tenant_id   text not null,
  vertical_id text not null,
  -- The last day the credential is good for, where it has one.
  valid_until date,
  -- Field name to what the credential or evaluation says, as the vertical names the fields.
  details     jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  recorded_at timestamptz default now(),
  foreign key (tenant_id, id) references certification_evidence (tenant_id, id),
  check (valid_until is not null or details <> '{}'::jsonb)
);

create trigger written_once before update or delete on certification_evidence_detail for each row execute function written_once();
create trigger seal_record after insert on certification_evidence_detail for each row execute function seal_record();

alter table certification_evidence_detail enable row level security;
create policy tenant_isolation on certification_evidence_detail
  using (tenant_id = current_setting('app.tenant_id', true))
  with check (tenant_id = current_setting('app.tenant_id', true));

-- The seal is checked over this table too.
create or replace function sealed_record_hashes() returns table (table_name text, record_id text, record_hash text)
language plpgsql stable security definer set search_path = public set timezone = 'UTC' as $$
declare t text;
begin
  foreach t in array array['medical_examination', 'medical_examination_result', 'certification_evidence', 'certification_decision',
                           'certificate', 'certification_amendment', 'certification_attachment',
                           'certification_evidence_detail'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
