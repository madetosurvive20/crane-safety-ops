-- Training: Module → Sections → Content Blocks and Knowledge Checks.
-- Every row carries tenant_id and vertical_id. source_table, source_id and
-- source_extra say where an imported row came from and keep whatever the old
-- system held that this schema has no column for.
create table training_module (
  id                           uuid primary key default gen_random_uuid(),
  tenant_id                    text not null,
  vertical_id                  text not null,
  module_code                  text,
  title                        text not null,
  summary                      text,
  sort_order                   integer not null default 0,
  status                       text not null default 'draft' check (status in ('draft', 'approved', 'retired')),
  generated_by                 text,
  approved_by                  text,
  approved_at                  timestamptz,
  source_sop_reference         text,
  regulatory_citations         text[] not null default '{}',
  passing_threshold            numeric(5,2) not null check (passing_threshold between 0 and 100),
  recertification_interval_days integer check (recertification_interval_days > 0),
  version                      integer not null default 1 check (version >= 1),
  created_at                   timestamptz not null default now(),
  source_table                 text,
  source_id                    text,
  source_extra                 jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  unique (tenant_id, id),
  unique (tenant_id, module_code)
);
create table training_section (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          text not null,
  vertical_id        text not null,
  module_id          uuid not null,
  section_order      integer not null,
  title              text,
  learning_objective text,
  status             text not null default 'approved' check (status in ('draft', 'approved', 'retired')),
  source_table       text,
  source_id          text,
  source_extra       jsonb,
  foreign key (tenant_id, module_id) references training_module (tenant_id, id) on delete cascade,
  unique (tenant_id, id),
  unique (module_id, section_order)
);
create table content_block (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  section_id    uuid not null,
  block_order   integer not null,
  block_type    text not null check (block_type in
                  ('text', 'image', 'video', 'checklist', 'scenario',
                   'fill_blank', 'matching', 'tabs', 'flashcard', 'sequence', 'picture_check')),
  body          text,
  media_url     text,
  media_caption text,
  payload       jsonb,
  source_table  text,
  source_id     text,
  source_extra  jsonb,
  foreign key (tenant_id, section_id) references training_section (tenant_id, id) on delete cascade,
  unique (section_id, block_order)
);
create table knowledge_check (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       text not null,
  vertical_id     text not null,
  section_id      uuid not null,
  check_order     integer not null,
  question_prompt text not null,
  answer_options  jsonb not null,
  correct_answer  integer not null,
  explanation     text,
  rule_citation   text,
  status          text not null default 'approved' check (status in ('draft', 'approved', 'retired')),
  source_table    text,
  source_id       text,
  source_extra    jsonb,
  foreign key (tenant_id, section_id) references training_section (tenant_id, id) on delete cascade,
  unique (section_id, check_order)
);

-- What a module contained at each version. A completion points at one of these rows.
create table training_module_version (
  module_id    uuid not null,
  version      integer not null check (version >= 1),
  tenant_id    text not null,
  published_at timestamptz not null default now(),
  -- True when the version was assigned by an import: the old system kept no
  -- history, so this is the content as imported, not proof of earlier wording.
  backfilled   boolean not null default false,
  content      jsonb not null,
  primary key (module_id, version),
  foreign key (tenant_id, module_id) references training_module (tenant_id, id) on delete cascade
);

-- The whole module as one document, used to record a version.
create function training_module_content(p_module uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'title', m.title, 'summary', m.summary, 'source_sop_reference', m.source_sop_reference,
    'regulatory_citations', to_jsonb(m.regulatory_citations), 'passing_threshold', m.passing_threshold,
    'recertification_interval_days', m.recertification_interval_days,
    'sections', coalesce((
      select jsonb_agg(jsonb_build_object(
        'section_order', s.section_order, 'title', s.title, 'learning_objective', s.learning_objective, 'status', s.status,
        'content_blocks', coalesce((
          select jsonb_agg(jsonb_build_object('block_order', b.block_order, 'block_type', b.block_type, 'body', b.body,
                   'media_url', b.media_url, 'media_caption', b.media_caption, 'payload', b.payload) order by b.block_order)
          from content_block b where b.section_id = s.id), '[]'::jsonb),
        'knowledge_checks', coalesce((
          select jsonb_agg(jsonb_build_object('check_order', k.check_order, 'question_prompt', k.question_prompt,
                   'answer_options', k.answer_options, 'correct_answer', k.correct_answer, 'explanation', k.explanation,
                   'rule_citation', k.rule_citation, 'status', k.status) order by k.check_order)
          from knowledge_check k where k.section_id = s.id), '[]'::jsonb)
      ) order by s.section_order)
      from training_section s where s.module_id = m.id), '[]'::jsonb))
  from training_module m where m.id = p_module
$$;

create table worker (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  worker_number  text not null,
  display_name   text not null,
  role_label     text,
  worksite_label text,
  hire_date      date,
  created_at     timestamptz not null default now(),
  source_table   text,
  source_id      text,
  source_extra   jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  unique (tenant_id, id),
  unique (tenant_id, worker_number)
);
create table instructor_credential (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           text not null,
  vertical_id         text not null,
  instructor_number   text not null,
  display_name        text not null,
  certificate_number  text,
  certificate_expires date,
  created_at          timestamptz not null default now(),
  source_table        text,
  source_id           text,
  source_extra        jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  unique (tenant_id, instructor_number)
);

-- A signed record that a worker completed a module, or sat an exam covering several.
create table completion_record (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          text not null,
  vertical_id        text not null,
  record_kind        text not null check (record_kind in ('module_completion', 'exam')),
  worker_id          uuid not null,
  worker_number      text not null,
  worker_name        text not null,
  module_id          uuid,
  module_version     integer,
  version_backfilled boolean not null default false,
  completed_on       date not null,
  score              integer,
  passed             boolean,
  exam_code          text,
  instructor_name    text,
  instructor_number  text,
  signed_name        text,
  signed_at          timestamptz,
  signature_data     text,
  notes              text,
  created_at         timestamptz not null default now(),
  source_table       text,
  source_id          text,
  source_extra       jsonb,
  foreign key (tenant_id, worker_id) references worker (tenant_id, id),
  foreign key (module_id, module_version) references training_module_version (module_id, version),
  check (record_kind = 'exam' or (module_id is not null and module_version is not null)),
  unique (tenant_id, id)
);
-- The modules an exam covered, each with the version in force.
create table completion_record_module (
  completion_id  uuid not null references completion_record on delete cascade,
  element_index  integer not null,
  module_id      uuid not null,
  module_version integer not null,
  primary key (completion_id, element_index),
  foreign key (module_id, module_version) references training_module_version (module_id, version)
);
-- Quiz attempts and per-section progress, kept as recorded. They are not completions.
create table training_attempt (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  worker_user_id uuid,
  worker_label   text,
  module_id      uuid,
  score          integer not null,
  total          integer not null,
  passed         boolean not null,
  is_final_exam  boolean not null default false,
  attempted_at   timestamptz not null default now(),
  source_table   text,
  source_id      text,
  source_extra   jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id),
  foreign key (tenant_id, module_id) references training_module (tenant_id, id)
);
create table section_progress (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  vertical_id    text not null,
  worker_user_id uuid,
  worker_label   text,
  section_id     uuid not null,
  completed_at   timestamptz not null default now(),
  source_table   text,
  source_id      text,
  source_extra   jsonb,
  foreign key (tenant_id, section_id) references training_section (tenant_id, id)
);
create table audit_event (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  vertical_id   text not null,
  occurred_at   timestamptz not null default now(),
  actor_label   text not null,
  actor_user_id uuid,
  event         text not null,
  target        text not null,
  source_table  text,
  source_id     text,
  source_extra  jsonb,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id)
);
-- Generated content waiting for an administrator. It can only arrive as a draft.
create table content_draft (
  id                   text primary key,
  tenant_id            text not null,
  vertical_id          text not null,
  template_id          text not null,
  status               text not null check (status in ('draft', 'approved', 'rejected')),
  review               text not null check (review in ('none', 'needs_human_review')),
  body                 text not null,
  source_sop_reference text not null,
  source_sop_title     text not null,
  validation           jsonb not null,
  requested_by         text not null,
  created_at           timestamptz not null,
  decided_by           text,
  decided_at           timestamptz,
  decision_note        text,
  foreign key (tenant_id, vertical_id) references tenant (tenant_id, vertical_id)
);
create function content_draft_rules() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then raise exception 'Generated content can only be saved as a draft.'; end if;
  else
    if old.status <> 'draft' then raise exception 'Content % has already been %.', old.id, old.status; end if;
    if new.body is distinct from old.body then raise exception 'A decision cannot change the content.'; end if;
  end if;
  return new;
end $$;
create trigger content_draft_rules before insert or update on content_draft for each row execute function content_draft_rules();
