-- Incidents: Record → Classification and Severity → Statements and Evidence
-- → Corrective Actions and Regulatory Export.
create table incident_record (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             text not null,
  vertical_id           text not null,
  title                 text not null,
  description           text,
  status                text not null,
  worksite_id           uuid,
  equipment_id          uuid,
  reported_by           uuid,
  reported_at           timestamptz not null default now(),
  resolved_at           timestamptz,
  restricted_visibility boolean not null default false,
  -- Whatever else the vertical's intake form asks for, keyed by its field ids.
  fields                jsonb not null default '{}',
  flags                 text[] not null default '{}',
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  source_table          text,
  source_id             text,
  source_extra          jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  foreign key (vertical_id, status) references vertical_incident_status (vertical_id, status_id),
  unique (tenant_id, id)
);
create table incident_classification (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  incident_id   uuid not null,
  category      text,
  severity      text not null,
  is_current    boolean not null default true,
  classified_at timestamptz not null default now(),
  classified_by text,
  foreign key (tenant_id, incident_id) references incident_record (tenant_id, id) on delete cascade,
  foreign key (vertical_id, severity) references vertical_severity_tier (vertical_id, severity_id),
  foreign key (vertical_id, category) references vertical_incident_category (vertical_id, category_id)
);
create unique index incident_classification_one_current on incident_classification (incident_id) where is_current;
-- Anything else an incident points at that only one industry has, e.g. a train.
create table incident_link (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   text not null,
  vertical_id text not null,
  incident_id uuid not null,
  entity_type text not null,
  entity_id   text not null,
  foreign key (tenant_id, incident_id) references incident_record (tenant_id, id) on delete cascade,
  unique (incident_id, entity_type, entity_id)
);
create table incident_statement (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  incident_id    uuid not null,
  given_by_name  text not null,
  given_by_role  text,
  statement_text text not null,
  taken_at       timestamptz not null default now(),
  taken_by       text,
  foreign key (tenant_id, incident_id) references incident_record (tenant_id, id) on delete cascade
);
create table incident_evidence (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  incident_id   uuid not null,
  evidence_type text not null check (evidence_type in ('photo', 'video', 'document', 'audio', 'other')),
  description   text,
  storage_ref   text not null,
  sha256        text,
  collected_at  timestamptz not null default now(),
  collected_by  text,
  foreign key (tenant_id, incident_id) references incident_record (tenant_id, id) on delete cascade
);
create table corrective_action (
  id                        uuid primary key default gen_random_uuid(),
  tenant_id                 text not null,
  vertical_id               text not null,
  incident_id               uuid not null,
  description               text not null,
  assigned_to               text,
  due_on                    date,
  status                    text not null default 'open' check (status in ('open', 'in_progress', 'done', 'cancelled')),
  completed_at              timestamptz,
  linked_training_module_id uuid,
  created_at                timestamptz not null default now(),
  foreign key (tenant_id, incident_id) references incident_record (tenant_id, id) on delete cascade,
  foreign key (tenant_id, linked_training_module_id) references training_module (tenant_id, id)
);
-- One row every time a compliance adapter produces files: what, for whom, and the hash of each file.
create table regulatory_export (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    text not null,
  vertical_id  text not null,
  format_id    text not null,
  adapter_id   text not null,
  generated_at timestamptz not null,
  requested_by text,
  options      jsonb not null default '{}',
  included     jsonb not null default '[]',
  excluded     jsonb not null default '[]',
  manifest     jsonb not null,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id)
);
