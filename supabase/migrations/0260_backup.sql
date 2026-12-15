-- Full backups: a record of every backup run, the parts it was split into, and a checksum for every stored file.
-- Additive and safe to run more than once. These tables are written only by the server's privileged connection
-- (the backup routes check for the owner or the backup token first); the owner can read them.

create table if not exists backup_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'started' check (status in ('started','complete','abandoned')),
  started_by uuid,
  via text not null default 'owner' check (via in ('owner','token')),
  parts integer not null default 0,
  file_count integer not null default 0,
  file_bytes bigint not null default 0,
  db_rows bigint,
  db_bytes bigint,
  manifest_sha256 text,          -- checksum of manifest.json in the database part
  files_manifest_sha256 text,    -- checksum of the finished files manifest (every path with bytes and sha256)
  problems jsonb not null default '{}'  -- counts from the orphan report and any file that could not be read
);
create index if not exists backup_runs_started_idx on backup_runs(started_at desc);

create table if not exists backup_run_parts (
  run_id uuid not null references backup_runs(id) on delete cascade,
  part integer not null,           -- 0 is the database part, 1..n are file parts
  kind text not null check (kind in ('database','files')),
  files jsonb not null default '[]', -- for a files part: [{path, bytes, refs:[{table,id,column}]}]
  file_count integer not null default 0,
  bytes bigint not null default 0,
  served_at timestamptz,           -- the server finished sending this part
  served_bytes bigint,
  result jsonb,                    -- for a files part: [{path, bytes, sha256}|{path, missing:true}] as actually sent
  got_at timestamptz,              -- the person (or the pull tool, after checking checksums) confirmed they have it
  primary key (run_id, part)
);

-- One row per stored file ever backed up. Stored files never change once written, so a different checksum for the
-- same path later means the file was damaged or replaced, and the backup says so.
create table if not exists backup_files (
  path text primary key,
  bytes bigint not null,
  sha256 text not null,
  first_run uuid,
  checked_at timestamptz not null default now()
);

alter table backup_runs enable row level security;
alter table backup_run_parts enable row level security;
alter table backup_files enable row level security;
drop policy if exists backup_runs_read on backup_runs;
drop policy if exists backup_run_parts_read on backup_run_parts;
drop policy if exists backup_files_read on backup_files;
create policy backup_runs_read on backup_runs for select to authenticated using (app.is_owner());
create policy backup_run_parts_read on backup_run_parts for select to authenticated using (app.is_owner());
create policy backup_files_read on backup_files for select to authenticated using (app.is_owner());
grant select on backup_runs, backup_run_parts, backup_files to authenticated;

-- The off-site backup token and the environment marker live in settings (keys 'backup_token' and 'environment').
-- Settings are readable by the team, so only a SHA-256 of the token is ever stored; the token itself is shown once.

-- "Last full backup: N days ago" for Home, readable by any active team member without exposing anything else.
create or replace function app.last_full_backup() returns timestamptz
language sql stable security definer set search_path = public, app as $$
  select max(finished_at) from backup_runs where status = 'complete' and app.is_active()
$$;
grant execute on function app.last_full_backup() to authenticated;

-- Settings can be written by the owner and partners. These two keys are stricter: only the owner (or the server's
-- privileged connection) may set them, because one grants read access to a full backup and the other protects
-- a live business database from being wiped by the restore tool.
create or replace function app.guard_backup_settings() returns trigger
language plpgsql security definer set search_path = public, app as $$
begin
  if coalesce(new.key, old.key) in ('backup_token', 'environment') and app.uid() is not null and not app.is_owner() then
    raise exception 'Only the owner can change this setting.' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists settings_backup_guard on settings;
create trigger settings_backup_guard before insert or update or delete on settings for each row execute function app.guard_backup_settings();

-- Claiming a hand-written item number during an import, without ever moving the counter backwards.
-- The older app.claim_item_seq read the counter and then set it, and a batch being created at that same instant
-- could leave the counter one step behind, so the next automatic item failed once. This version only ever moves the
-- counter forward by taking numbers from it, which is safe however many people are adding items.
-- Returns true when the number is this caller's to use: either the counter had already passed it (the unique index
-- then decides whether it is free), or this call itself was handed exactly that number.
-- Returns false when someone else was handed that number while this call was advancing the counter.
create or replace function app.claim_item_number(p_seq bigint) returns boolean
language plpgsql security definer set search_path = public, app as $$
declare last bigint; called boolean; v bigint;
begin
  if not app.has_role('owner','partner','inventory_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_seq < 1 then raise exception 'bad item number'; end if;
  perform pg_advisory_xact_lock(hashtext('app.claim_item_seq'));
  select last_value, is_called into last, called from item_seq;
  if called and p_seq <= last then return true; end if;
  loop
    v := nextval('item_seq');
    exit when v >= p_seq;
  end loop;
  return v = p_seq;
end $$;
grant execute on function app.claim_item_number(bigint) to authenticated;
