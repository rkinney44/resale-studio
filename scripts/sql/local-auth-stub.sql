-- The parts of a Supabase project that the migrations and the app rely on, for a plain Postgres 16 server.
-- Used by scripts/localdb.sh (development and tests) and by .github/workflows/ci.yml. Never run this on Supabase:
-- a real project already has these roles and its own auth schema. Safe to run again.
-- Roles belong to the whole server, and several databases may be set up at the same moment (parallel tests), so a role
-- that "appeared in the meantime" is not an error.
do $$ begin
  begin if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if; exception when duplicate_object or unique_violation then null; end;
  begin if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if; exception when duplicate_object or unique_violation then null; end;
  begin if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if; exception when duplicate_object or unique_violation then null; end;
end $$;
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  encrypted_password text,
  created_at timestamptz default now()
);
-- Supabase bans a sign-in by setting banned_until; the local stand-in does the same so "turned off" can be tested.
alter table auth.users add column if not exists banned_until timestamptz;
