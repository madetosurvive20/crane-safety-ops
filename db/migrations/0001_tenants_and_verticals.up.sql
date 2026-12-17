-- Tenants, and each vertical's lists copied from its configuration file so the
-- database itself can refuse a severity, status or category the file does not define.
create table vertical (
  vertical_id   text primary key check (vertical_id ~ '^[a-z][a-z0-9_]*$'),
  industry_name text not null,
  synced_at     timestamptz not null default now()
);
create table vertical_severity_tier (
  vertical_id text not null references vertical on delete cascade,
  severity_id text not null,
  label       text not null,
  rank        integer not null,
  primary key (vertical_id, severity_id)
);
create table vertical_incident_status (
  vertical_id text not null references vertical on delete cascade,
  status_id   text not null,
  label       text not null,
  sort_order  integer not null,
  primary key (vertical_id, status_id)
);
create table vertical_incident_category (
  vertical_id text not null references vertical on delete cascade,
  category_id text not null,
  label       text not null,
  primary key (vertical_id, category_id)
);
create table tenant (
  tenant_id    text primary key check (tenant_id ~ '^[a-z][a-z0-9_]*$'),
  vertical_id  text not null references vertical,
  display_name text not null,
  created_at   timestamptz not null default now(),
  unique (tenant_id, vertical_id)
);
-- One row per import of a customer's existing data. The report is the proof of what was checked.
create table import_run (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  source_label   text not null,
  holding_schema text not null,
  started_at     timestamptz not null default now(),
  finished_at    timestamptz,
  status         text not null check (status in ('verified', 'undone', 'holding_released')),
  report         jsonb not null,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id)
);
