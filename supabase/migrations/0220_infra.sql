-- Resale Studio: production infrastructure. Additive, and safe to run twice.
--   1. Owner provisioning: the "first person to sign in becomes the owner" rule is removed.
--   2. Sign-in blocking for people who are turned off.
--   3. Error log (owner-only "Problems" panel).
--   4. Notification delivery by email and push, and device push subscriptions.

-- ---------- 1. owner provisioning ----------

-- Was: first signed-in person becomes owner when the team is empty. Now it never creates anyone. It only reports the
-- caller's existing role (or null). Name and signature are kept because older code calls it; new code does not.
create or replace function app.bootstrap_owner(p_email text, p_name text) returns text
language sql stable security definer set search_path = public, app as $$
  select role from profiles where user_id = app.uid()
$$;

-- The only way an owner comes into existence without another owner adding them. Called by scripts/provision-owner.mjs
-- over the privileged database connection. It runs with the CALLER's rights on purpose (security invoker): a signed-in
-- browser session ("authenticated") has no permission to execute it, and even if a later blanket grant handed that
-- permission back, the explicit role check and row level security on profiles would still refuse.
create or replace function app.provision_owner(p_user uuid, p_email text, p_name text, p_allow_second boolean) returns text
language plpgsql security invoker set search_path = public, app as $$
begin
  if current_user in ('authenticated', 'anon') or app.uid() is not null then
    raise exception 'Owner provisioning is not available to signed-in sessions.' using errcode = '42501';
  end if;
  if p_user is null or coalesce(btrim(p_email), '') = '' then
    raise exception 'A user id and an email are required.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('app.provision_owner'));
  if not coalesce(p_allow_second, false)
     and exists (select 1 from profiles where role = 'owner' and active and user_id <> p_user) then
    raise exception 'An active owner already exists. Nothing was changed.' using errcode = 'P0001';
  end if;
  insert into profiles (user_id, email, display_name, role, can_view_financials, active, expires_on)
  values (p_user, lower(btrim(p_email)), coalesce(nullif(btrim(p_name), ''), split_part(btrim(p_email), '@', 1)), 'owner', true, true, null)
  on conflict (user_id) do update
    set role = 'owner', can_view_financials = true, active = true, expires_on = null, email = excluded.email;
  return 'owner';
end $$;

create or replace function app.provision_owner(p_user uuid, p_email text, p_name text) returns text
language sql security invoker set search_path = public, app as $$
  select app.provision_owner(p_user, p_email, p_name, false)
$$;

revoke all on function app.provision_owner(uuid, text, text) from public, anon, authenticated;
revoke all on function app.provision_owner(uuid, text, text, boolean) from public, anon, authenticated;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function app.provision_owner(uuid, text, text) to service_role;
    grant execute on function app.provision_owner(uuid, text, text, boolean) to service_role;
  end if;
end $$;

-- ---------- 2. sign-in blocking ----------
-- When a person is turned off, the app also bans their sign-in in the sign-in system. This remembers that it was done,
-- so a missed call (the sign-in service was unreachable) is retried later.
alter table profiles add column if not exists signin_blocked_at timestamptz;

-- ---------- 3. error log ----------
create table if not exists error_log (
  id bigint generated always as identity primary key,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  hour_bucket timestamptz not null default date_trunc('hour', now()),
  source text not null default 'server' check (source in ('server', 'client')),
  route text,
  method text,
  message text not null,
  digest text not null,
  stack text,
  user_id uuid,
  release text,
  count integer not null default 1,
  forwarded_at timestamptz,          -- sent to the optional outside error service
  alerted_at timestamptz,            -- emailed to the maintainer
  unique (digest, hour_bucket)
);
create index if not exists error_log_last_idx on error_log (last_at desc);

alter table error_log enable row level security;
-- Only the owner reads or clears it. Rows are written by the server over the privileged connection, never by a browser session.
drop policy if exists error_log_read on error_log;
create policy error_log_read on error_log for select to authenticated using (app.is_owner());
drop policy if exists error_log_del on error_log;
create policy error_log_del on error_log for delete to authenticated using (app.is_owner());
revoke all on error_log from anon, authenticated;
grant select, delete on error_log to authenticated;

-- ---------- 4. notification delivery ----------
alter table notifications add column if not exists urgent boolean not null default false;

create table if not exists notification_deliveries (
  id bigint generated always as identity primary key,
  notification_id uuid not null references notifications(id) on delete cascade,
  channel text not null check (channel in ('email', 'push')),
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed')),
  attempts integer not null default 0,
  last_error text,
  next_attempt_at timestamptz not null default now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  unique (notification_id, channel)     -- one delivery per notice per channel, ever
);
create index if not exists notification_deliveries_due_idx on notification_deliveries (next_attempt_at) where status in ('pending', 'sending');

alter table notification_deliveries enable row level security;
drop policy if exists notification_deliveries_read on notification_deliveries;
create policy notification_deliveries_read on notification_deliveries for select to authenticated using (app.is_admin());
revoke all on notification_deliveries from anon, authenticated;
grant select on notification_deliveries to authenticated;

-- A phone or tablet that asked to receive alerts. Each person manages only their own devices.
create table if not exists push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  label text,
  created_at timestamptz not null default now(),
  last_ok_at timestamptz,
  last_error text
);
create index if not exists push_subscriptions_user_idx on push_subscriptions (user_id);

alter table push_subscriptions enable row level security;
drop policy if exists push_subscriptions_own on push_subscriptions;
create policy push_subscriptions_own on push_subscriptions for all to authenticated
  using (user_id = app.uid() and app.is_active()) with check (user_id = app.uid() and app.is_active());
-- The owner can read every device registration (so the owner's complete data download and backups are whole);
-- changing or removing one is still only possible for the person it belongs to.
drop policy if exists push_subscriptions_owner_read on push_subscriptions;
create policy push_subscriptions_owner_read on push_subscriptions for select to authenticated using (app.is_owner());
revoke all on push_subscriptions from anon, authenticated;
grant select, insert, update, delete on push_subscriptions to authenticated;

revoke execute on function app.bootstrap_owner(text, text) from anon, public;
grant execute on function app.bootstrap_owner(text, text) to authenticated;
