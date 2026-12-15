-- 0940: barcode lookup online. Safe to run more than once.
--  1. barcode_lookups: what an outside product database said about a store barcode (found or not), so a barcode is
--     looked up online at most once (hits kept for good, "not found" kept for 30 days by the app).
--  2. barcode_lookup_usage: live calls made per day and provider, plus what the provider's rate limit headers said,
--     so the app stops calling once the day's allowance is used up.
--  3. Anyone who can add inventory may read both. Nobody writes through the user role: only server code
--     (asService) records lookups. Her own catalog (products.upc) always wins and is never touched here.

create table if not exists barcode_lookups (
  upc text primary key check (upc ~ '^[0-9]{6,14}$'),
  provider text not null,
  found boolean not null,
  payload jsonb,                               -- the normalized product (see src/server/barcode-lookup.ts), null when not found
  fetched_at timestamptz not null default now()
);

create table if not exists barcode_lookup_usage (
  day date not null,
  provider text not null,
  calls integer not null default 0 check (calls >= 0),  -- live calls this server made that day
  rate_limit integer,                           -- X-RateLimit-Limit from the last answer, when sent
  rate_remaining integer,                       -- X-RateLimit-Remaining from the last answer, when sent
  blocked_until timestamptz,                    -- set after a 429 or "0 remaining"; no calls before this time
  updated_at timestamptz not null default now(),
  primary key (day, provider)
);

do $$
declare t text;
begin
  foreach t in array array['barcode_lookups','barcode_lookup_usage'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists %I on %I', t || '_read', t);
    execute format('create policy %I on %I for select to authenticated using ((select app.has_role(''owner'',''partner'',''inventory_assistant'')))', t || '_read', t);
    execute format('revoke all on %I from authenticated', t);
    execute format('grant select on %I to authenticated', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on %I from anon', t); end if;
  end loop;
end $$;
