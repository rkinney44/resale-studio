-- Resale Studio: core schema
-- Money is always integer cents (bigint). Unknown cost is NULL, never 0.

create schema if not exists app;
create extension if not exists pgcrypto;

-- ---------- helpers ----------
create or replace function app.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

create or replace function app.fmt_code(prefix text, n bigint) returns text language sql immutable as $$
  select prefix || '-' || case when n < 1000000 then lpad(n::text, 6, '0') else n::text end
$$;

-- ---------- people ----------
create table profiles (
  user_id uuid primary key,
  email text,
  display_name text not null default '',
  role text not null default 'inventory_assistant'
    check (role in ('owner','partner','inventory_assistant','photographer','fulfillment_assistant','accountant')),
  can_view_financials boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- ---------- suppliers and purchase lots ----------
create table suppliers (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  notes text,
  created_at timestamptz not null default now()
);

create sequence lot_seq;
create table purchase_lots (
  id uuid primary key default gen_random_uuid(),
  lot_seq bigint not null unique default nextval('lot_seq'),
  lot_code text generated always as (app.fmt_code('LOT', lot_seq)) stored unique,
  supplier_id uuid references suppliers(id),
  purchase_date date,
  merchandise_cents bigint check (merchandise_cents >= 0),
  shipping_cents bigint not null default 0 check (shipping_cents >= 0),
  tax_cents bigint not null default 0 check (tax_cents >= 0),
  discount_cents bigint not null default 0 check (discount_cents >= 0),
  -- NULL when merchandise cost is unknown; never silently zero
  total_landed_cents bigint generated always as (merchandise_cents + shipping_cents + tax_cents - discount_cents) stored,
  qty_purchased integer check (qty_purchased >= 0),
  qty_received integer not null default 0 check (qty_received >= 0),
  payment_method text,
  allocation_method text not null default 'equal' check (allocation_method in ('equal','by_retail','by_weight','manual')),
  cost_basis text not null default 'verified' check (cost_basis in ('verified','estimated','unknown')),
  return_eligible boolean not null default false,
  return_deadline date,
  status text not null default 'open' check (status in ('open','received','processed','closed')),
  notes text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((cost_basis = 'unknown') = (merchandise_cents is null))
);

-- receipts, invoices, order confirmations, statements
create table documents (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'receipt' check (kind in ('receipt','invoice','order_confirmation','bank_csv','card_csv','marketplace_report','shipping_label','authenticity','other')),
  storage_path text not null,
  filename text,
  mime text,
  sha256 text,
  lot_id uuid references purchase_lots(id) on delete set null,
  extract_status text not null default 'pending' check (extract_status in ('pending','extracted','failed','not_configured','verified')),
  extracted jsonb,
  verified_by uuid,
  verified_at timestamptz,
  duplicate_of uuid references documents(id),
  uploaded_by uuid,
  created_at timestamptz not null default now()
);
create index documents_sha_idx on documents(sha256);

-- ---------- products ----------
create sequence product_seq;
create table products (
  id uuid primary key default gen_random_uuid(),
  product_seq bigint not null unique default nextval('product_seq'),
  product_code text generated always as (app.fmt_code('PRD', product_seq)) stored unique,
  upc text,
  brand text,
  model text,
  name text not null,
  category text,
  subcategory text,
  description text,
  material text,
  retail_cents bigint check (retail_cents >= 0),
  suggested_price_cents bigint check (suggested_price_cents >= 0),
  photo_template text not null default 'apparel' check (photo_template in ('apparel','footwear','handbag','general')),
  authenticity_notes text,
  shared_photos_ok boolean not null default false,
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index products_upc_idx on products(upc);
create index products_search_idx on products using gin (to_tsvector('simple', coalesce(brand,'') || ' ' || coalesce(name,'') || ' ' || coalesce(model,'') || ' ' || coalesce(category,'')));

create table variants (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references products(id) on delete cascade,
  size text not null default '',
  color text not null default '',
  pattern text not null default '',
  material text not null default '',
  style text not null default '',
  attrs jsonb not null default '{}',
  created_at timestamptz not null default now(),
  unique (product_id, size, color, pattern, material, style)
);

-- ---------- locations ----------
create table locations (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,                 -- e.g. A-03-02
  name text,
  kind text not null default 'bin' check (kind in ('room','zone','unit','shelf','bin','rack','hanging','station')),
  station_type text check (station_type in ('processing','photography','fulfillment')),
  parent_id uuid references locations(id) on delete set null,
  capacity integer check (capacity >= 0),
  sort integer not null default 0,
  archived boolean not null default false,
  created_at timestamptz not null default now()
);

-- ---------- items: one row per physical unit, IDs never reused ----------
create sequence item_seq;
create table items (
  id uuid primary key default gen_random_uuid(),
  item_seq bigint not null unique default nextval('item_seq'),
  item_code text generated always as (app.fmt_code('ITM', item_seq)) stored unique,
  product_id uuid references products(id),
  variant_id uuid references variants(id),
  lot_id uuid references purchase_lots(id),
  quick_name text,                           -- recovery mode: basic identifying info before a product exists
  condition text check (condition in ('new_with_tags','new_without_tags','like_new','good','fair','poor','for_parts')),
  defects text,
  measurements jsonb not null default '{}',
  location_id uuid references locations(id),
  status text not null default 'in_stock' check (status in (
    'reserved_label',   -- preprinted label, not yet attached to a physical item
    'in_stock','processing','listed','reserved','sold','shipped','returned','missing','donated','disposed','removed')),
  received_at timestamptz,
  processed_at timestamptz,
  listed_at timestamptz,
  sold_at timestamptz,
  last_audited_at timestamptz,
  notes text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index items_product_idx on items(product_id);
create index items_variant_idx on items(variant_id);
create index items_lot_idx on items(lot_id);
create index items_location_idx on items(location_id);
create index items_status_idx on items(status);

-- cost lives apart from items so non-financial roles never see it
create table item_costs (
  item_id uuid primary key references items(id) on delete restrict,
  cost_cents bigint check (cost_cents >= 0),
  cost_status text not null default 'unknown' check (cost_status in ('verified','estimated','unknown')),
  method text,                               -- equal | by_retail | manual | estimate
  source_document_id uuid references documents(id),
  updated_by uuid,
  updated_at timestamptz not null default now(),
  check ((cost_status = 'unknown') = (cost_cents is null))
);

create or replace function app.item_after_insert() returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  insert into item_costs(item_id) values (new.id) on conflict do nothing;
  return new;
end $$;
create trigger items_cost_row after insert on items for each row execute function app.item_after_insert();

create or replace function app.block_delete() returns trigger language plpgsql as $$
begin
  raise exception 'Rows in % are permanent. Change the status instead of deleting.', tg_table_name;
end $$;
create trigger items_no_delete before delete on items for each row execute function app.block_delete();

create table item_movements (
  id bigint generated always as identity primary key,
  item_id uuid not null references items(id),
  from_location_id uuid references locations(id),
  to_location_id uuid references locations(id),
  reason text not null default 'move',
  moved_by uuid,
  moved_at timestamptz not null default now()
);
create index item_movements_item_idx on item_movements(item_id, moved_at desc);

create or replace function app.item_track_move() returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if (tg_op = 'INSERT' and new.location_id is not null)
     or (tg_op = 'UPDATE' and new.location_id is distinct from old.location_id) then
    insert into item_movements(item_id, from_location_id, to_location_id, moved_by, reason)
    values (new.id, case when tg_op = 'UPDATE' then old.location_id end, new.location_id,
            nullif(current_setting('app.user_id', true), '')::uuid,
            coalesce(nullif(current_setting('app.move_reason', true), ''), 'move'));
  end if;
  return new;
end $$;
create trigger items_track_move after insert or update of location_id on items for each row execute function app.item_track_move();

create table photos (
  id uuid primary key default gen_random_uuid(),
  item_id uuid references items(id),
  product_id uuid references products(id),
  storage_path text not null,
  shot_type text not null default 'other',
  is_original boolean not null default true, -- originals are preserved untouched
  width integer, height integer, bytes integer,
  sort integer not null default 0,
  taken_by uuid,
  created_at timestamptz not null default now(),
  check (item_id is not null or product_id is not null)
);
create index photos_item_idx on photos(item_id, sort);
create index photos_product_idx on photos(product_id, sort);

create table ai_suggestions (
  id uuid primary key default gen_random_uuid(),
  item_id uuid references items(id),
  product_id uuid references products(id),
  kind text not null check (kind in ('identify','listing','receipt')),
  model text,
  suggestion jsonb not null,                 -- { field: { value, confidence } }
  status text not null default 'pending' check (status in ('pending','accepted','partially_accepted','rejected')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------- sales channels ----------
create table channels (
  id uuid primary key default gen_random_uuid(),
  key text not null unique,
  name text not null,
  enabled boolean not null default false,
  account_status text not null default 'not_set_up' check (account_status in ('not_set_up','active','restricted','suspended','closed','historical')),
  commercial_eligible text not null default 'unknown' check (commercial_eligible in ('yes','no','unknown')),
  supported_categories text,
  quantity_rules text,
  photo_requirements text,
  requires_individual_photos boolean not null default true,
  listing_restrictions text,
  fee_percent_bp integer not null default 0 check (fee_percent_bp between 0 and 10000),      -- basis points of sale price
  processing_percent_bp integer not null default 0 check (processing_percent_bp between 0 and 10000),
  processing_fixed_cents bigint not null default 0,
  fee_notes text,
  fees_verified boolean not null default false, -- owner confirmed the fee numbers against the marketplace's own page
  api_available text not null default 'unknown' check (api_available in ('yes','no','limited','unknown')),
  integration_mode text not null default 'manual' check (integration_mode in ('manual','csv','api')),
  reporting_notes text,
  crosslist_allowed text not null default 'unknown' check (crosslist_allowed in ('yes','no','unknown')),
  last_policy_review date,
  sort integer not null default 0
);

create table listings (
  id uuid primary key default gen_random_uuid(),
  item_id uuid references items(id),
  product_id uuid references products(id),
  variant_id uuid references variants(id),
  channel_id uuid references channels(id),   -- null = channel-neutral draft
  external_id text,
  status text not null default 'draft' check (status in ('draft','ready','active','sold','ended','delist_needed')),
  title text,
  description text,
  keywords text,
  price_cents bigint check (price_cents >= 0),
  min_price_cents bigint check (min_price_cents >= 0),
  price_basis text check (price_basis in ('comps','owner_rule','manual')),
  quantity integer not null default 1,
  ai_fields jsonb not null default '{}',     -- which fields are AI suggestions not yet verified
  approved_by uuid,
  approved_at timestamptz,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index listings_item_idx on listings(item_id);
create unique index listings_external_idx on listings(channel_id, external_id) where external_id is not null;

create table comps (
  id uuid primary key default gen_random_uuid(),
  product_id uuid references products(id),
  item_id uuid references items(id),
  source text not null,                      -- where the owner found it; own sales history is 'own_sales'
  sold_price_cents bigint not null check (sold_price_cents >= 0),
  sold_on date,
  url text,
  note text,
  created_at timestamptz not null default now()
);

create table price_rules (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  brand text, category text,
  multiple_of_cost_bp integer,               -- e.g. 30000 = 3.0x landed cost
  percent_of_retail_bp integer,
  min_margin_bp integer,
  floor_cents bigint,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- ---------- live shows ----------
create table shows (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid references channels(id),
  title text not null,
  scheduled_at timestamptz,
  status text not null default 'planning' check (status in ('planning','ready','live','ended','reconciled')),
  external_id text,
  notes text,
  started_at timestamptz, ended_at timestamptz,
  created_at timestamptz not null default now()
);

create table show_items (
  id uuid primary key default gen_random_uuid(),
  show_id uuid not null references shows(id) on delete cascade,
  item_id uuid not null references items(id),
  position integer not null,
  lot_number integer,                        -- sequential show label / auction number
  start_bid_cents bigint,
  result text not null default 'queued' check (result in ('queued','current','sold','unsold','skipped')),
  sold_price_cents bigint,
  external_order_ref text,
  buyer text,
  recorded_at timestamptz,
  unique (show_id, item_id),
  unique (show_id, lot_number)
);

-- ---------- orders, sales, refunds ----------
create table orders (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid references channels(id),
  external_order_id text,
  buyer text,
  ordered_at timestamptz not null default now(),
  ship_by timestamptz,
  status text not null default 'awaiting_fulfillment' check (status in
    ('awaiting_fulfillment','picked','packed','shipped','delivered','returned','refunded','canceled')),
  packing_notes text,
  tracking text,
  carrier text,
  label_document_id uuid references documents(id),
  show_id uuid references shows(id),
  shipped_at timestamptz, delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index orders_external_idx on orders(channel_id, external_order_id) where external_order_id is not null;

create table sales (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references items(id),
  order_id uuid references orders(id) on delete set null,
  channel_id uuid references channels(id),
  show_id uuid references shows(id),
  sold_at timestamptz not null default now(),
  gross_cents bigint not null check (gross_cents >= 0),          -- item price the buyer agreed to
  discount_cents bigint not null default 0 check (discount_cents >= 0),
  shipping_charged_cents bigint not null default 0 check (shipping_charged_cents >= 0),
  marketplace_fee_cents bigint not null default 0 check (marketplace_fee_cents >= 0),
  processing_fee_cents bigint not null default 0 check (processing_fee_cents >= 0),
  shipping_cost_cents bigint not null default 0 check (shipping_cost_cents >= 0), -- seller paid
  fees_estimated boolean not null default false,
  cogs_cents bigint,                         -- snapshot at sale; NULL = cost unknown
  cogs_status text not null default 'unknown' check (cogs_status in ('verified','estimated','unknown')),
  pick_scanned_at timestamptz,
  pack_scanned_at timestamptz,
  status text not null default 'completed' check (status in ('completed','refunded','partially_refunded','canceled')),
  external_ref text,
  created_by uuid,
  created_at timestamptz not null default now(),
  check ((cogs_status = 'unknown') = (cogs_cents is null))
);
create index sales_item_idx on sales(item_id);
create index sales_order_idx on sales(order_id);
create index sales_sold_at_idx on sales(sold_at);
-- one open sale per physical item: this is the double-sell guard
create unique index sales_one_active_per_item on sales(item_id) where status in ('completed','partially_refunded');

create table refunds (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references sales(id),
  refunded_at timestamptz not null default now(),
  amount_cents bigint not null check (amount_cents >= 0),
  fee_refund_cents bigint not null default 0 check (fee_refund_cents >= 0),
  return_shipping_cents bigint not null default 0 check (return_shipping_cents >= 0),
  item_returned boolean not null default false,
  restocked boolean not null default false,
  reason text,
  external_ref text,
  created_by uuid,
  created_at timestamptz not null default now()
);

-- ---------- money that is not a sale ----------
create table expenses (
  id uuid primary key default gen_random_uuid(),
  spent_on date not null,
  category text not null check (category in ('packaging','advertising','equipment','software','storage','labor','shipping_supplies','other')),
  amount_cents bigint not null check (amount_cents >= 0),
  vendor text,
  note text,
  document_id uuid references documents(id),
  created_by uuid,
  created_at timestamptz not null default now()
);

create table payouts (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid references channels(id),
  paid_on date not null,
  amount_cents bigint not null,
  external_ref text,
  note text,
  created_at timestamptz not null default now()
);
create unique index payouts_external_idx on payouts(channel_id, external_ref) where external_ref is not null;

create table owner_equity (
  id uuid primary key default gen_random_uuid(),
  happened_on date not null,
  kind text not null check (kind in ('contribution','withdrawal')),
  amount_cents bigint not null check (amount_cents > 0),
  note text,
  created_at timestamptz not null default now()
);

create table bank_transactions (
  id uuid primary key default gen_random_uuid(),
  account text not null default 'business',
  posted_on date not null,
  description text not null,
  amount_cents bigint not null,              -- negative = money out
  external_key text not null,                -- idempotency key
  matched_kind text check (matched_kind in ('purchase_lot','expense','payout','owner_equity','refund','ignored')),
  matched_id uuid,
  import_batch_id uuid,
  created_at timestamptz not null default now(),
  unique (account, external_key)
);

-- ---------- imports (idempotent, with rollback) ----------
create table import_batches (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  filename text,
  sha256 text,
  mapping jsonb,
  rows_total integer not null default 0,
  rows_imported integer not null default 0,
  rows_skipped_duplicate integer not null default 0,
  rows_failed integer not null default 0,
  errors jsonb not null default '[]',
  status text not null default 'committed' check (status in ('committed','rolled_back')),
  created_by uuid,
  created_at timestamptz not null default now()
);
create table import_keys (
  kind text not null,
  key text not null,
  batch_id uuid not null references import_batches(id) on delete cascade,
  entity text,
  entity_id uuid,
  primary key (kind, key)
);

-- ---------- work queue, notifications, supplies ----------
create table tasks (
  id uuid primary key default gen_random_uuid(),
  kind text not null,                        -- delist, relocate, missing_item, custom ...
  title text not null,
  detail text,
  urgency text not null default 'normal' check (urgency in ('urgent','normal','low')),
  item_id uuid references items(id),
  listing_id uuid references listings(id),
  order_id uuid references orders(id),
  due_at timestamptz,
  status text not null default 'open' check (status in ('open','done','dismissed')),
  done_by uuid, done_at timestamptz,
  created_at timestamptz not null default now()
);
create index tasks_open_idx on tasks(status, urgency, due_at);

create table work_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  planned_minutes integer not null,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  queue jsonb not null default '[]',
  completed integer not null default 0
);

create table notifications (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  title text not null,
  body text,
  link text,
  dedupe_key text unique,
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create table supplies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  on_hand integer not null default 0 check (on_hand >= 0),
  low_at integer not null default 0,
  unit text not null default 'each'
);

create table inventory_audits (
  id uuid primary key default gen_random_uuid(),
  location_id uuid references locations(id),
  started_by uuid,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  expected integer, found integer, missing integer, unexpected integer,
  detail jsonb not null default '{}'
);

-- ---------- audit trail ----------
create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  user_id uuid,
  action text not null,
  entity text not null,
  entity_id text,
  before jsonb,
  after jsonb
);
create index audit_entity_idx on audit_log(entity, entity_id, at desc);

create or replace function app.audit_row() returns trigger language plpgsql security definer set search_path = public, app as $$
declare pk text;
begin
  pk := coalesce((to_jsonb(coalesce(new, old)) ->> 'id'), (to_jsonb(coalesce(new, old)) ->> 'item_id'), (to_jsonb(coalesce(new, old)) ->> 'user_id'));
  insert into audit_log(user_id, action, entity, entity_id, before, after)
  values (nullif(current_setting('app.user_id', true), '')::uuid, lower(tg_op), tg_table_name, pk,
          case when tg_op in ('UPDATE','DELETE') then to_jsonb(old) end,
          case when tg_op in ('INSERT','UPDATE') then to_jsonb(new) end);
  return coalesce(new, old);
end $$;

do $$
declare t text;
begin
  foreach t in array array['purchase_lots','item_costs','sales','refunds','expenses','payouts','owner_equity','bank_transactions','profiles','channels','price_rules'] loop
    execute format('create trigger %I_audit after insert or update or delete on %I for each row execute function app.audit_row()', t, t);
  end loop;
  foreach t in array array['profiles','purchase_lots','products','items','listings','orders'] loop
    execute format('create trigger %I_touch before update on %I for each row execute function app.touch_updated_at()', t, t);
  end loop;
end $$;

-- status changes on items are audit-worthy too
create or replace function app.audit_item_status() returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if new.status is distinct from old.status then
    insert into audit_log(user_id, action, entity, entity_id, before, after)
    values (nullif(current_setting('app.user_id', true), '')::uuid, 'status', 'items', new.id::text,
            jsonb_build_object('status', old.status), jsonb_build_object('status', new.status));
  end if;
  return new;
end $$;
create trigger items_status_audit after update of status on items for each row execute function app.audit_item_status();
