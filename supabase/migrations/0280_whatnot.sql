-- 0280 Whatnot: report import rows (for preview, review and safe rollback), discrepancies marked as expected,
-- links between this app's products and Whatnot's, and nothing else. Additive and safe to run twice.

-- One row per line of a Whatnot report (or per order item pulled through the API) that this app acted on.
-- before / after hold the exact values the import changed, so a rollback can put them back and can tell when
-- something changed them again afterwards (then the rollback of that row is refused with a reason).
create table if not exists whatnot_import_rows (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references import_batches(id) on delete cascade,
  row_index integer not null,
  source text not null default 'file' check (source in ('file','api')),
  row_type text not null,                 -- ORDER_EARNINGS, ORDER_REFUND, TIP ... or API_ORDER_ITEM
  row_key text not null,                  -- the stable key of the line, per row type
  action text not null,                   -- sale_created | sale_updated | price_used | refund | adjustment | exception | already_counted | shipment
  entity text,                            -- sales | refunds | sale_adjustments | finance_exceptions | orders
  entity_id uuid,
  before jsonb,
  after jsonb,
  summary text,
  status text not null default 'applied' check (status in ('applied','rolled_back','blocked')),
  status_reason text,
  created_at timestamptz not null default now()
);
-- the order things were done in, so a rollback undoes them newest first
alter table whatnot_import_rows add column if not exists seq bigint generated always as identity;
drop index if exists whatnot_import_rows_batch_idx;
create index if not exists whatnot_import_rows_batch_seq_idx on whatnot_import_rows(batch_id, seq);
create index if not exists whatnot_import_rows_entity_idx on whatnot_import_rows(entity, entity_id);

-- A discrepancy the owner looked at and said is expected ("mark expected with a reason"). Keyed by what was found.
create table if not exists whatnot_review_marks (
  key text primary key,
  reason text not null check (length(btrim(reason)) > 0),
  marked_by uuid,
  marked_at timestamptz not null default now()
);

-- This app's product / size-color and the Whatnot product / variant it was pushed to (filled only by a real push).
create table if not exists whatnot_links (
  id uuid primary key default gen_random_uuid(),
  product_id uuid references products(id) on delete cascade,
  variant_id uuid references variants(id) on delete cascade,
  item_id uuid references items(id) on delete cascade,
  whatnot_product_id text not null,
  whatnot_variant_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists whatnot_links_local_idx on whatnot_links(
  coalesce(product_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(item_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- money rows: same rule as import_batches (people cleared for money read; owner or partner with money access write)
alter table whatnot_import_rows enable row level security;
drop policy if exists whatnot_import_rows_read on whatnot_import_rows;
drop policy if exists whatnot_import_rows_ins on whatnot_import_rows;
drop policy if exists whatnot_import_rows_upd on whatnot_import_rows;
create policy whatnot_import_rows_read on whatnot_import_rows for select to authenticated using (app.can_fin());
create policy whatnot_import_rows_ins on whatnot_import_rows for insert to authenticated with check (app.can_fin_write());
create policy whatnot_import_rows_upd on whatnot_import_rows for update to authenticated using (app.can_fin_write()) with check (app.can_fin_write());

-- listing discrepancies carry no money: everyone active reads, owner and partner decide
alter table whatnot_review_marks enable row level security;
drop policy if exists whatnot_review_marks_read on whatnot_review_marks;
drop policy if exists whatnot_review_marks_ins on whatnot_review_marks;
drop policy if exists whatnot_review_marks_del on whatnot_review_marks;
create policy whatnot_review_marks_read on whatnot_review_marks for select to authenticated using (app.is_active());
create policy whatnot_review_marks_ins on whatnot_review_marks for insert to authenticated with check (app.is_admin());
create policy whatnot_review_marks_del on whatnot_review_marks for delete to authenticated using (app.is_admin());

alter table whatnot_links enable row level security;
drop policy if exists whatnot_links_read on whatnot_links;
drop policy if exists whatnot_links_ins on whatnot_links;
drop policy if exists whatnot_links_upd on whatnot_links;
drop policy if exists whatnot_links_del on whatnot_links;
create policy whatnot_links_read on whatnot_links for select to authenticated using (app.is_active());
create policy whatnot_links_ins on whatnot_links for insert to authenticated with check (app.is_admin());
create policy whatnot_links_upd on whatnot_links for update to authenticated using (app.is_admin()) with check (app.is_admin());
create policy whatnot_links_del on whatnot_links for delete to authenticated using (app.is_admin());

grant select, insert, update, delete on whatnot_import_rows, whatnot_review_marks, whatnot_links to authenticated;
revoke all on whatnot_import_rows, whatnot_review_marks, whatnot_links from anon;
