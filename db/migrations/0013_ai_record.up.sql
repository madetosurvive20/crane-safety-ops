-- 0013: the AI record.
--
--   ai_output    everything the AI was asked and said: the task, what it was
--                shown (the input, with its SHA-256), the model that answered,
--                its answer, and what the rules did with it: shown, withheld
--                (it broke a rule, and the reasons), or failed (no answer)
--   ai_image     an image it was shown (a photo of a load chart), kept whole
--   ai_decision  what a person did with it: accepted or dismissed, each item
--                once, always with the reason
--
-- Every row is written once and sealed into the company's hash chain. The AI
-- advises; nothing here changes a crane, a person or a lift.

create table ai_output (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  task          text not null check (task in ('risk_explanation', 'suggestions', 'chart_reading', 'answer', 'draft')),
  subject       text not null check (btrim(subject) <> ''),
  input         jsonb not null,
  input_sha256  text not null check (input_sha256 ~ '^[0-9a-f]{64}$'),
  model         text,
  output        jsonb,
  outcome       text not null check (outcome in ('shown', 'withheld', 'failed')),
  problems      jsonb not null default '[]'::jsonb check (jsonb_typeof(problems) = 'array'),
  requested_by  text not null check (btrim(requested_by) <> ''),
  requested_at  timestamptz not null default now(),
  recorded_at   timestamptz not null default now(),
  check (outcome <> 'shown' or (output is not null and model is not null and jsonb_array_length(problems) = 0)),
  check (outcome = 'shown' or jsonb_array_length(problems) > 0),
  unique (tenant_id, id)
);
create table ai_image (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  ai_output_id  uuid not null,
  position      smallint not null check (position between 1 and 6),
  content_type  text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  byte_size     integer not null check (byte_size > 0 and byte_size <= 8388608),
  sha256        text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content       bytea not null check (octet_length(content) = byte_size),
  recorded_at   timestamptz not null default now(),
  foreign key (tenant_id, ai_output_id) references ai_output (tenant_id, id),
  unique (tenant_id, ai_output_id, position)
);
create table ai_decision (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  ai_output_id  uuid not null,
  item          integer not null check (item >= 0),
  decision      text not null check (decision in ('accepted', 'dismissed')),
  reason        text not null check (btrim(reason) <> ''),
  decided_by    text not null check (btrim(decided_by) <> ''),
  decided_at    timestamptz not null default now(),
  recorded_at   timestamptz not null default now(),
  foreign key (tenant_id, ai_output_id) references ai_output (tenant_id, id),
  unique (tenant_id, ai_output_id, item)
);
create index ai_output_by_time on ai_output (tenant_id, requested_at);
create index ai_decision_by_output on ai_decision (tenant_id, ai_output_id);

do $$
declare t text;
begin
  foreach t in array array['ai_output', 'ai_image', 'ai_decision'] loop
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
    grant select, insert on ai_output, ai_image, ai_decision to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the AI records: the connecting user may not grant';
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
                           'lift_briefing', 'lift_briefing_sign_in', 'lift_briefing_refusal', 'action_item', 'action_update',
                           'ai_output', 'ai_image', 'ai_decision'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
