do $$
declare t text;
begin
  for t in select tablename from pg_policies where schemaname = current_schema() and policyname = 'tenant_isolation' loop
    execute format('drop policy tenant_isolation on %I', t);
    execute format('alter table %I disable row level security', t);
  end loop;
end $$;
