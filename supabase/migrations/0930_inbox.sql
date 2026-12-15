-- 0930: "Add from a file". One front door for any file (receipt photo, PDF, spreadsheet, statement). Safe to run more than once.
--  1. inbox_files: every file she drops in, its status and what the app worked out it is.
--  2. inbox_entries: the bookkeeping entries proposed from a file (one file can give several). Nothing reaches the books
--     until a person saves an entry; then linked_entity / linked_id say what it became.
--  3. Same security as the other financial tables: only people cleared for money can read; only owner or partner with
--     financial access can change. Audit triggers like the rest of the ledger.
--  4. ai_usage / ai_suggestions accept the new "document" kind.

-- ---------- 1. files ----------
create table if not exists inbox_files (
  id uuid primary key default gen_random_uuid(),
  storage_path text not null,                -- the untouched original, under documents/ (financial only)
  view_path text,                            -- a JPEG copy for showing and reading (HEIC originals), when one was made
  csv_path text,                             -- a CSV copy of a spreadsheet (.xlsx), when one was made
  filename text,
  mime text,
  bytes bigint,
  sha256 text not null,
  file_type text not null check (file_type in ('photo','pdf','csv','xlsx','xls','txt')),
  status text not null default 'new' check (status in ('new','reading','needs_review','done','set_aside','failed')),
  detected text,                             -- what the app thinks it is, in its own words (kind or route), or null
  ai_state text check (ai_state in ('not_configured','read','failed','limited','skipped')),
  extracted jsonb,                           -- the AI's raw answer and model, kept as a suggestion (never used as fact)
  note text,                                 -- honest remarks shown to her (pages skipped, why AI was not used ...)
  error text,                                -- why it couldn't be read (status failed)
  document_id uuid references documents(id) on delete set null,  -- set when the file is attached to a record as a receipt
  uploaded_by uuid,
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- the same bytes are only ever added once
create unique index if not exists inbox_files_sha_idx on inbox_files(sha256);
create index if not exists inbox_files_status_idx on inbox_files(status, created_at desc);

-- ---------- 2. proposed entries ----------
create table if not exists inbox_entries (
  id uuid primary key default gen_random_uuid(),
  file_id uuid not null references inbox_files(id) on delete cascade,
  seq integer not null default 1,
  kind text not null check (kind in ('purchase','expense','sale','refund','payout','owner_money','tax_payment','bank_lines','whatnot_report','csv_import','unknown')),
  data jsonb not null default '{}',          -- the fields (amounts in integer cents; null = not known)
  confidence jsonb not null default '{}',    -- per field: high | medium | low (AI suggestions only)
  source text not null default 'manual' check (source in ('ai','sniff','manual')),
  status text not null default 'proposed' check (status in ('proposed','confirmed','rejected')),
  linked_entity text,                        -- purchase_lots | expenses | payouts | owner_equity | sales_tax_remittances | sales | refunds | finance_exceptions | import_batches
  linked_id uuid,
  linked_href text,
  linked_label text,
  same_as_existing boolean not null default false,  -- "It's the same one": linked to a record that was already in the books
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  check (status <> 'confirmed' or linked_entity is not null)
);
create index if not exists inbox_entries_file_idx on inbox_entries(file_id, seq);

create or replace function app.touch_inbox_file() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists inbox_files_touch on inbox_files;
create trigger inbox_files_touch before update on inbox_files for each row execute function app.touch_inbox_file();

-- ---------- 3. security and audit ----------
do $$
declare t text;
begin
  foreach t in array array['inbox_files','inbox_entries'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists %I on %I', t || '_read', t);
    execute format('drop policy if exists %I on %I', t || '_ins', t);
    execute format('drop policy if exists %I on %I', t || '_upd', t);
    execute format('drop policy if exists %I on %I', t || '_del', t);
    execute format('create policy %I on %I for select to authenticated using (app.can_fin())', t || '_read', t);
    execute format('create policy %I on %I for insert to authenticated with check (app.can_fin_write())', t || '_ins', t);
    execute format('create policy %I on %I for update to authenticated using (app.can_fin_write()) with check (app.can_fin_write())', t || '_upd', t);
    execute format('create policy %I on %I for delete to authenticated using (app.can_fin_write())', t || '_del', t);
    execute format('grant select, insert, update, delete on %I to authenticated', t);
    execute format('revoke all on %I from anon', t);
    execute format('drop trigger if exists %I on %I', t || '_audit', t);
    execute format('create trigger %I after insert or update or delete on %I for each row execute function app.audit_row()', t || '_audit', t);
  end loop;
end $$;

-- ---------- 4. the new AI job ----------
do $$
declare def text;
begin
  select pg_get_constraintdef(oid) into def from pg_constraint where conrelid = 'ai_usage'::regclass and conname = 'ai_usage_kind_check';
  if def is null or def not like '%document%' then
    alter table ai_usage drop constraint if exists ai_usage_kind_check;
    alter table ai_usage add constraint ai_usage_kind_check check (kind in ('identify','listing','receipt','test','document'));
  end if;
  select pg_get_constraintdef(oid) into def from pg_constraint where conrelid = 'ai_suggestions'::regclass and conname = 'ai_suggestions_kind_check';
  if def is null or def not like '%document%' then
    alter table ai_suggestions drop constraint if exists ai_suggestions_kind_check;
    alter table ai_suggestions add constraint ai_suggestions_kind_check check (kind in ('identify','listing','receipt','document'));
  end if;
end $$;
