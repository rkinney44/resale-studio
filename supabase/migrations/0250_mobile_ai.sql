-- Wave 2, mobile and AI: retry-safe saves, display copies for HEIC photos, AI usage and limits, saved search words.
-- Additive only and safe to run twice.

-- ---------- idempotency: a retried upload or scan can never be applied twice ----------
create table if not exists idempotency_keys (
  key text not null check (length(key) between 8 and 200),
  user_id uuid not null,
  created_at timestamptz not null default now(),
  result jsonb,
  primary key (user_id, key)
);
create index if not exists idempotency_keys_created_idx on idempotency_keys(created_at);
alter table idempotency_keys enable row level security;
drop policy if exists idempotency_keys_read on idempotency_keys;
drop policy if exists idempotency_keys_ins on idempotency_keys;
drop policy if exists idempotency_keys_upd on idempotency_keys;
create policy idempotency_keys_read on idempotency_keys for select to authenticated using (user_id = app.uid() and app.is_active());
create policy idempotency_keys_ins on idempotency_keys for insert to authenticated with check (user_id = app.uid() and app.is_active());
create policy idempotency_keys_upd on idempotency_keys for update to authenticated using (user_id = app.uid() and app.is_active()) with check (user_id = app.uid() and app.is_active());
grant select, insert, update on idempotency_keys to authenticated;

-- ---------- photos: the original is never changed; a JPEG display copy may sit beside it ----------
alter table photos add column if not exists display_path text;
alter table photos add column if not exists mime text;
alter table photos add column if not exists needs_display_copy boolean not null default false;
create index if not exists photos_needs_display_idx on photos(created_at) where needs_display_copy;
-- photos saved before this migration: HEIC originals have no display copy yet
update photos set needs_display_copy = true
 where display_path is null and not needs_display_copy and lower(storage_path) ~ '\.(heic|heif)$';

-- ---------- search words a person accepted, kept on the item ----------
alter table items add column if not exists keywords text[] not null default '{}';

-- ---------- AI usage: one row per request made to the AI service ----------
create table if not exists ai_usage (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  user_id uuid,
  kind text not null check (kind in ('identify','listing','receipt','test')),
  model text,
  ok boolean not null,
  outcome text not null,            -- ok | http_error | timeout | network | invalid_answer | refused | cut_short
  http_status integer,
  attempts integer not null default 1,
  duration_ms integer,
  input_tokens integer,             -- exactly as the AI service reported; null when it reported nothing
  output_tokens integer,
  est_cost_micros bigint,           -- millionths of a dollar, from the owner's entered prices; null = unknown, never zero
  message text
);
create index if not exists ai_usage_created_idx on ai_usage(created_at);
alter table ai_usage enable row level security;
drop policy if exists ai_usage_read on ai_usage;
-- owner and partner read it. Rows are written only by the server's own bookkeeping, never by a signed-in user.
create policy ai_usage_read on ai_usage for select to authenticated using (app.is_admin());
revoke insert, update, delete on ai_usage from authenticated;
grant select on ai_usage to authenticated;
