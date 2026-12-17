-- 0009: who may sign in to the app, and their open sessions.
--
-- An account belongs to one company and has one of three roles: a manager
-- (assigns cranes and crews, sees everything), an inspector (the same, and
-- records inspections), or crew (sees their own day). A crew account names the
-- person on the company's roster it belongs to.
--
-- The password is kept only as a salted scrypt hash. A session is kept only as
-- a SHA-256 hash of its token, so the table alone lets no one in.
--
-- Both tables are kept per company, by the same row rules as the records.
create table app_account (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      text not null,
  username       text not null check (username ~ '^[a-z0-9][a-z0-9._-]{1,62}$'),
  display_name   text not null check (btrim(display_name) <> ''),
  role           text not null check (role in ('manager', 'inspector', 'crew')),
  worker_number  text,
  password_hash  text not null check (password_hash like 'scrypt$%'),
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  created_by     text not null check (btrim(created_by) <> ''),
  check (role <> 'crew' or worker_number is not null),
  unique (tenant_id, username),
  unique (tenant_id, id)
);

create table app_session (
  token_hash  text primary key check (token_hash ~ '^[0-9a-f]{64}$'),
  tenant_id   text not null,
  account_id  uuid not null,
  csrf_token  text not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  foreign key (tenant_id, account_id) references app_account (tenant_id, id) on delete cascade
);
create index app_session_by_account on app_session (tenant_id, account_id);

do $$
declare t text;
begin
  foreach t in array array['app_account', 'app_session'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = current_setting(''app.tenant_id'', true)) with check (tenant_id = current_setting(''app.tenant_id'', true))', t);
  end loop;
end $$;

-- The account the app acts as: it owns nothing, so the row rules apply to it
-- whatever the app asks. Where the connecting user may not create roles, the
-- app runs as that user instead, and says so when it starts.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'crane_app') then
    create role crane_app nologin;
  end if;
  grant crane_app to current_user;
  grant usage on schema public to crane_app;
  grant select, insert on all tables in schema public to crane_app;
  grant update, delete on app_account, app_session to crane_app;
  grant usage on all sequences in schema public to crane_app;
exception when insufficient_privilege then
  raise notice 'crane_app was not created: the connecting user may not create roles';
end $$;
