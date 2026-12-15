-- Run by scripts/migrate.mjs after every migration run. Not a migration: it changes no structure and is safe to repeat.
-- It re-asserts permissions that a later blanket grant (or a hosting default) could otherwise loosen.

-- Owner provisioning is for the privileged database connection only. Several migrations end with
-- "grant execute on all functions in schema app to authenticated", which would hand it to signed-in sessions.
do $$
declare f regprocedure;
begin
  foreach f in array array[
    to_regprocedure('app.provision_owner(uuid, text, text)'),
    to_regprocedure('app.provision_owner(uuid, text, text, boolean)')] loop
    if f is not null then
      execute format('revoke all on function %s from public', f);
      if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on function %s from anon', f); end if;
      if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on function %s from authenticated', f); end if;
    end if;
  end loop;
end $$;

-- Nothing for anonymous visitors, whatever defaults the host applies to newly created tables.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on all tables in schema public from anon;
    revoke all on all sequences in schema public from anon;
    if exists (select 1 from information_schema.schemata where schema_name = 'app') then
      revoke execute on all functions in schema app from anon;
    end if;
  end if;
end $$;

-- The migration record itself is never readable through the API.
do $$ begin
  if to_regclass('public.schema_migrations') is not null then
    alter table public.schema_migrations enable row level security;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on public.schema_migrations from authenticated; end if;
  end if;
end $$;
