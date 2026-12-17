-- 0011: load charts and lift plans.
--
--   load_chart          a crane's load chart for one configuration, entered
--                       from the manufacturer's chart, by hand or read by AI,
--                       and who entered it
--   load_chart_row      its rows: boom (or jib) length, radius, rated capacity;
--                       written with the chart, in the same transaction
--   load_chart_check    a second person's check of the entered chart against
--                       the manufacturer's: it matches, or where it does not.
--                       A chart is used in a plan only once checked as matching
--   lift_plan           a lift worked out against a checked chart: what was
--                       entered, the working, standard or critical, who planned
--                       it and the statement they signed
--   lift_plan_approval  the approval of a plan by a designated person other
--                       than its planner, before the lift
--
-- Every row is written once and sealed into the company's hash chain.
create table load_chart (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  title         text not null check (btrim(title) <> ''),
  source        text not null check (btrim(source) <> ''),
  entered_how   text not null check (entered_how in ('by_hand', 'read_by_ai')),
  entered_by    text not null check (btrim(entered_by) <> ''),
  entered_at    timestamptz not null default now(),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  unique (tenant_id, id)
);

create table load_chart_row (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  chart_id      uuid not null,
  boom_ft       numeric(6, 1) not null check (boom_ft > 0 and boom_ft <= 2000),
  radius_ft     numeric(6, 1) not null check (radius_ft > 0 and radius_ft <= 1000),
  capacity_lb   integer not null check (capacity_lb > 0 and capacity_lb <= 10000000),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, chart_id) references load_chart (tenant_id, id),
  unique (tenant_id, chart_id, boom_ft, radius_ft),
  unique (tenant_id, id)
);

create table load_chart_check (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        text not null,
  vertical_id      text not null,
  chart_id         uuid not null,
  result           text not null check (result in ('matches', 'does_not_match')),
  note             text,
  checked_by       text not null check (btrim(checked_by) <> ''),
  checked_by_title text,
  checked_at       timestamptz not null default now(),
  recorded_at      timestamptz not null default now(),
  recorded_by      text not null check (btrim(recorded_by) <> ''),
  check (result = 'matches' or btrim(coalesce(note, '')) <> ''),
  foreign key (tenant_id, chart_id) references load_chart (tenant_id, id),
  -- A chart is checked once; a chart that does not match is entered again.
  unique (tenant_id, chart_id),
  unique (tenant_id, id)
);

create table lift_plan (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  equipment_id  uuid not null,
  chart_id      uuid not null,
  lift_date     date not null,
  site          text not null check (btrim(site) <> ''),
  description   text not null check (btrim(description) <> ''),
  level         text not null check (level in ('standard', 'critical')),
  -- The total load over the chart capacity; never over 1.
  share         numeric(7, 6) not null check (share > 0 and share <= 1),
  inputs        jsonb not null,
  results       jsonb not null,
  planned_by    text not null check (btrim(planned_by) <> ''),
  planned_at    timestamptz not null default now(),
  attestation   text not null check (btrim(attestation) <> ''),
  recorded_at   timestamptz not null default now(),
  recorded_by   text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, equipment_id) references equipment (tenant_id, id),
  foreign key (tenant_id, chart_id) references load_chart (tenant_id, id),
  unique (tenant_id, id)
);

create table lift_plan_approval (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         text not null,
  vertical_id       text not null,
  plan_id           uuid not null,
  approved_by       text not null check (btrim(approved_by) <> ''),
  approved_by_title text,
  note              text,
  approved_at       timestamptz not null default now(),
  recorded_at       timestamptz not null default now(),
  recorded_by       text not null check (btrim(recorded_by) <> ''),
  foreign key (tenant_id, plan_id) references lift_plan (tenant_id, id),
  unique (tenant_id, plan_id),
  unique (tenant_id, id)
);

create index load_chart_by_equipment on load_chart (tenant_id, equipment_id);
create index load_chart_row_by_chart on load_chart_row (tenant_id, chart_id);
create index lift_plan_by_date on lift_plan (tenant_id, lift_date);

do $$
declare t text;
begin
  foreach t in array array['load_chart', 'load_chart_row', 'load_chart_check', 'lift_plan', 'lift_plan_approval'] loop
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
    grant select, insert on load_chart, load_chart_row, load_chart_check, lift_plan, lift_plan_approval to crane_app;
  end if;
exception when insufficient_privilege then
  raise notice 'crane_app was not granted the lift planning records: the connecting user may not grant';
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
                           'load_chart', 'load_chart_row', 'load_chart_check', 'lift_plan', 'lift_plan_approval'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
