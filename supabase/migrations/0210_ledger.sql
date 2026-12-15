-- Ledger: corrections with reasons, write-offs, sales tax, adjustments, the review queue, bank matching protection,
-- and sales that wait for the physical unit to be scanned. Additive. Safe to run twice.

-- ---------- 1. corrections and reasons on the change history ----------
alter table audit_log add column if not exists reason text;
alter table audit_log add column if not exists correction_id uuid;

create table if not exists corrections (
  id uuid primary key default gen_random_uuid(),
  entity text not null,                     -- sales | refunds | purchase_lots | item_costs | items | write_offs ...
  entity_id text,
  action text not null,                     -- edit | reverse | cancel | delete | cost | override_hold | write_off ...
  reason text not null check (length(btrim(reason)) > 0),
  created_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists corrections_entity_idx on corrections(entity, entity_id, created_at desc);
create index if not exists audit_correction_idx on audit_log(correction_id) where correction_id is not null;

-- The change history rows written while a correction is in progress carry its reason and its id.
create or replace function app.audit_row() returns trigger language plpgsql security definer set search_path = public, app as $$
declare pk text;
begin
  pk := coalesce((to_jsonb(coalesce(new, old)) ->> 'id'), (to_jsonb(coalesce(new, old)) ->> 'item_id'), (to_jsonb(coalesce(new, old)) ->> 'user_id'));
  insert into audit_log(user_id, action, entity, entity_id, before, after, reason, correction_id)
  values (nullif(current_setting('app.user_id', true), '')::uuid, lower(tg_op), tg_table_name, pk,
          case when tg_op in ('UPDATE','DELETE') then to_jsonb(old) end,
          case when tg_op in ('INSERT','UPDATE') then to_jsonb(new) end,
          nullif(current_setting('app.change_reason', true), ''),
          nullif(current_setting('app.correction_id', true), '')::uuid);
  return coalesce(new, old);
end $$;

create or replace function app.audit_item_status() returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if new.status is distinct from old.status then
    insert into audit_log(user_id, action, entity, entity_id, before, after, reason, correction_id)
    values (nullif(current_setting('app.user_id', true), '')::uuid, 'status', 'items', new.id::text,
            jsonb_build_object('status', old.status), jsonb_build_object('status', new.status),
            nullif(current_setting('app.change_reason', true), ''),
            nullif(current_setting('app.correction_id', true), '')::uuid);
  end if;
  return new;
end $$;

-- ---------- 2. items: a "damaged" status ----------
do $$
declare def text;
begin
  select pg_get_constraintdef(oid) into def from pg_constraint where conrelid = 'items'::regclass and conname = 'items_status_check';
  if def is null or def not like '%damaged%' then
    alter table items drop constraint if exists items_status_check;
    alter table items add constraint items_status_check check (status in (
      'reserved_label','in_stock','processing','listed','reserved','sold','shipped','returned','missing','donated','disposed','damaged','removed'));
  end if;
end $$;

-- ---------- 3. sales that wait for a physical unit, and sales tax ----------
alter table sales alter column item_id drop not null;
alter table sales add column if not exists product_id uuid references products(id);
alter table sales add column if not exists variant_id uuid references variants(id);
alter table sales add column if not exists needs_unit boolean generated always as (item_id is null) stored;
-- collected from the buyer on top of the price. Never revenue. NULL = not known.
alter table sales add column if not exists sales_tax_cents bigint default 0 check (sales_tax_cents >= 0);
alter table refunds add column if not exists sales_tax_refund_cents bigint not null default 0 check (sales_tax_refund_cents >= 0);
do $$ begin
  if not exists (select 1 from pg_constraint where conrelid = 'sales'::regclass and conname = 'sales_unit_or_product') then
    alter table sales add constraint sales_unit_or_product check (item_id is not null or product_id is not null);
  end if;
end $$;
update sales s set product_id = i.product_id, variant_id = i.variant_id
  from items i where i.id = s.item_id and s.product_id is null and i.product_id is not null;
create index if not exists sales_unbound_idx on sales(product_id, variant_id) where item_id is null;

alter table channels add column if not exists marketplace_remits_tax boolean not null default false;

create table if not exists sales_tax_remittances (
  id uuid primary key default gen_random_uuid(),
  paid_on date not null,
  amount_cents bigint not null check (amount_cents > 0),
  period_note text,                          -- which months this payment covered, in her words
  note text,
  created_by uuid,
  created_at timestamptz not null default now()
);

-- ---------- 4. inventory write-offs ----------
create table if not exists write_offs (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references items(id),
  kind text not null check (kind in ('donated','disposed','damaged','lost')),
  happened_on date not null,
  cost_cents bigint check (cost_cents >= 0),  -- the item's cost when written off; follows later cost corrections. NULL = unknown
  cost_status text not null default 'unknown' check (cost_status in ('verified','estimated','unknown')),
  note text,
  prior_status text,                          -- what the item was before, so an undo can put it back
  created_by uuid,
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by uuid,
  undone_note text,
  check ((cost_status = 'unknown') = (cost_cents is null))
);
create unique index if not exists write_offs_one_active on write_offs(item_id) where undone_at is null;
create index if not exists write_offs_date_idx on write_offs(happened_on) where undone_at is null;

-- A corrected cost follows the item onto its sale and onto its write-off.
create or replace function app.sync_sale_cogs() returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if new.cost_cents is distinct from old.cost_cents or new.cost_status is distinct from old.cost_status then
    update sales set cogs_cents = new.cost_cents, cogs_status = new.cost_status
    where item_id = new.item_id and status <> 'canceled';
    update write_offs set cost_cents = new.cost_cents, cost_status = new.cost_status
    where item_id = new.item_id and undone_at is null;
  end if;
  return new;
end $$;

-- An item that was written off and then turns up again (found in a bin, sold after all) is no longer written off.
-- Without this its cost would be counted twice: once as a loss and once as inventory or cost of a sale.
create or replace function app.item_back_from_write_off() returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if new.status is distinct from old.status
     and old.status in ('missing','donated','disposed','damaged')
     and new.status in ('in_stock','processing','listed','reserved','sold','shipped','returned') then
    update write_offs set undone_at = now(), undone_by = nullif(current_setting('app.user_id', true), '')::uuid,
           undone_note = coalesce(undone_note, 'The item is back (' || replace(new.status, '_', ' ') || ').')
    where item_id = new.id and undone_at is null;
  end if;
  return new;
end $$;
drop trigger if exists items_back_from_write_off on items;
create trigger items_back_from_write_off after update of status on items for each row execute function app.item_back_from_write_off();

-- ---------- 5. money movements that are not a sale or a refund ----------
create table if not exists sale_adjustments (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid references sales(id),
  order_ref text,
  channel_id uuid references channels(id),
  kind text not null check (kind in ('tip','shipping_adjustment','carrier_adjustment','fee_adjustment','other')),
  amount_cents bigint not null,               -- signed from the seller's side: positive = money to her, negative = money taken from her
  happened_at timestamptz not null default now(),
  external_ref text,
  note text,
  exception_id uuid,
  created_by uuid,
  created_at timestamptz not null default now()
);
create unique index if not exists sale_adjustments_external_idx
  on sale_adjustments(coalesce(channel_id, '00000000-0000-0000-0000-000000000000'::uuid), external_ref) where external_ref is not null;
create index if not exists sale_adjustments_when_idx on sale_adjustments(happened_at);
create index if not exists sale_adjustments_sale_idx on sale_adjustments(sale_id);

-- ---------- 6. the review queue: anything the app could not classify ----------
create table if not exists finance_exceptions (
  id uuid primary key default gen_random_uuid(),
  source text not null,                       -- whatnot_report | bank_import | sales_import | manual | sale | bank_match ...
  kind text not null,
  summary text not null,
  raw jsonb,
  amount_cents bigint,
  external_ref text,
  status text not null default 'open' check (status in ('open','resolved','dismissed')),
  resolution text,
  resolved_by uuid,
  resolved_at timestamptz,
  dedupe_key text unique,
  sale_id uuid references sales(id),
  linked_entity text,                         -- what it became when resolved: sale_adjustments | expenses | sales | bank_transactions
  linked_id uuid,
  created_by uuid,
  created_at timestamptz not null default now(),
  check (status = 'open' or (resolution is not null and length(btrim(resolution)) > 0))
);
create index if not exists finance_exceptions_open_idx on finance_exceptions(status, created_at desc);

-- ---------- 7. bank matching protection ----------
alter table bank_transactions add column if not exists match_split boolean not null default false;
alter table bank_transactions add column if not exists match_reason text;
do $$
declare def text;
begin
  select pg_get_constraintdef(oid) into def from pg_constraint where conrelid = 'bank_transactions'::regclass and conname = 'bank_transactions_matched_kind_check';
  if def is null or def not like '%sales_tax_remittance%' then
    alter table bank_transactions drop constraint if exists bank_transactions_matched_kind_check;
    alter table bank_transactions add constraint bank_transactions_matched_kind_check
      check (matched_kind in ('purchase_lot','expense','payout','owner_equity','refund','sales_tax_remittance','ignored'));
  end if;
end $$;
-- Records that were already matched by more than one bank line before this rule existed: keep them, mark them as a
-- split so nothing is silently undone, and put each one in the review queue.
with dup as (
  select matched_kind, matched_id from bank_transactions
  where matched_id is not null and not match_split group by 1, 2 having count(*) > 1
), marked as (
  update bank_transactions b set match_split = true from dup d
  where b.matched_kind = d.matched_kind and b.matched_id = d.matched_id returning b.matched_kind, b.matched_id
)
insert into finance_exceptions (source, kind, summary, raw, dedupe_key)
select distinct 'bank_match', 'matched_more_than_once',
       'One record was matched to more than one bank line. Check that the lines add up to it.',
       jsonb_build_object('matched_kind', matched_kind, 'matched_id', matched_id),
       'bank_multi:' || matched_kind || ':' || matched_id
from marked on conflict (dedupe_key) do nothing;
create unique index if not exists bank_one_line_per_record on bank_transactions(matched_kind, matched_id)
  where matched_id is not null and not match_split;
create index if not exists bank_probable_dup_idx on bank_transactions(account, posted_on, amount_cents);

-- ---------- 8. security ----------
do $$
declare t text;
begin
  foreach t in array array['corrections','sales_tax_remittances','write_offs','sale_adjustments','finance_exceptions'] loop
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
  end loop;
  foreach t in array array['sales_tax_remittances','write_offs','sale_adjustments','finance_exceptions'] loop
    execute format('drop trigger if exists %I on %I', t || '_audit', t);
    execute format('create trigger %I after insert or update or delete on %I for each row execute function app.audit_row()', t || '_audit', t);
  end loop;
end $$;
-- a correction's reason is permanent
drop policy if exists corrections_upd on corrections;
drop policy if exists corrections_del on corrections;

-- ---------- 9. views ----------
create or replace view v_sale_profit with (security_invoker = true) as
select
  s.id as sale_id, s.item_id, s.order_id, s.channel_id, s.show_id, s.sold_at, s.status,
  s.gross_cents, s.discount_cents, s.shipping_charged_cents,
  coalesce(r.refunded_cents, 0) as refunded_cents,
  -- what the business actually kept from the buyer
  (s.gross_cents - s.discount_cents + s.shipping_charged_cents - coalesce(r.refunded_cents, 0)) as net_revenue_cents,
  (s.marketplace_fee_cents + s.processing_fee_cents - coalesce(r.fee_refund_cents, 0)) as fees_cents,
  (s.shipping_cost_cents + coalesce(r.return_shipping_cents, 0)) as shipping_cost_cents,
  s.fees_estimated,
  coalesce(r.restocked, false) as restocked,
  -- a returned and restocked item is back in inventory, so its cost is not an expense of this sale
  case when coalesce(r.restocked, false) then 0 else s.cogs_cents end as cogs_cents,
  (coalesce(r.restocked, false) or s.cogs_cents is not null) as cogs_known,
  case when coalesce(r.restocked, false) then 'verified' else s.cogs_status end as cogs_status,
  case when coalesce(r.restocked, false) or s.cogs_cents is not null then
    (s.gross_cents - s.discount_cents + s.shipping_charged_cents - coalesce(r.refunded_cents, 0))
    - (s.marketplace_fee_cents + s.processing_fee_cents - coalesce(r.fee_refund_cents, 0))
    - (s.shipping_cost_cents + coalesce(r.return_shipping_cents, 0))
    - case when coalesce(r.restocked, false) then 0 else s.cogs_cents end
  end as profit_cents,           -- NULL when the item's cost is unknown: never guessed
  s.product_id, s.variant_id, s.needs_unit,
  s.sales_tax_cents,             -- collected from the buyer; not revenue. NULL = unknown
  coalesce(r.sales_tax_refund_cents, 0) as sales_tax_refunded_cents
from sales s
left join lateral (
  select sum(amount_cents) as refunded_cents, sum(fee_refund_cents) as fee_refund_cents,
         sum(return_shipping_cents) as return_shipping_cents, bool_or(restocked) as restocked,
         sum(sales_tax_refund_cents) as sales_tax_refund_cents
  from refunds where sale_id = s.id
) r on true
where s.status <> 'canceled';

-- money-free order lines for the pick and pack screens. A line with needs_unit = true says "scan any <display_name>".
create or replace view order_lines as
  select s.id as sale_id, s.order_id, s.item_id, s.pick_scanned_at, s.pack_scanned_at, s.status,
         s.product_id, s.variant_id, s.needs_unit,
         coalesce(
           nullif(concat_ws(' ', nullif(concat_ws(' / ', nullif(v.color, ''), nullif(v.size, '')), ''), p.name), ''),
           i.quick_name, 'Unidentified item') as display_name
  from sales s
  left join items i on i.id = s.item_id
  left join products p on p.id = coalesce(i.product_id, s.product_id)
  left join variants v on v.id = coalesce(i.variant_id, s.variant_id)
  where app.is_active();

-- One central count of what can still be sold, per product and size/color. No money in it.
-- available = on hand - on hold - returned - sold but not yet matched to a physical unit.
-- A returned item is in the building (so it is on hand) but is not available until someone has inspected it and
-- put it back in stock: the same rule the stock screen uses.
create or replace view v_availability as
  select p.id as product_id, x.variant_id, p.product_code, p.name as product_name, p.brand,
         v.size, v.color, v.pattern,
         nullif(concat_ws(' ', nullif(concat_ws(' / ', nullif(v.color, ''), nullif(v.size, '')), ''), p.name), '') as display_name,
         x.on_hand, x.on_hold, x.listed, x.unbound_sold,
         (x.on_hand - x.on_hold - x.returned - x.unbound_sold) as available,
         x.in_stock, x.processing, x.returned, x.sold, x.shipped, x.missing, x.damaged, x.donated, x.disposed
  from (
    select product_id, variant_id,
           sum(on_hand)::int as on_hand, sum(on_hold)::int as on_hold, sum(listed)::int as listed, sum(unbound_sold)::int as unbound_sold,
           sum(in_stock)::int as in_stock, sum(processing)::int as processing, sum(returned)::int as returned, sum(sold)::int as sold,
           sum(shipped)::int as shipped, sum(missing)::int as missing, sum(damaged)::int as damaged, sum(donated)::int as donated, sum(disposed)::int as disposed
    from (
      select i.product_id, i.variant_id,
             count(*) filter (where i.status in ('in_stock','processing','listed','reserved','returned')) as on_hand,
             count(*) filter (where i.status = 'reserved') as on_hold,
             count(*) filter (where i.status = 'listed') as listed,
             0::bigint as unbound_sold,
             count(*) filter (where i.status = 'in_stock') as in_stock,
             count(*) filter (where i.status = 'processing') as processing,
             count(*) filter (where i.status = 'returned') as returned,
             count(*) filter (where i.status = 'sold') as sold,
             count(*) filter (where i.status = 'shipped') as shipped,
             count(*) filter (where i.status = 'missing') as missing,
             count(*) filter (where i.status = 'damaged') as damaged,
             count(*) filter (where i.status = 'donated') as donated,
             count(*) filter (where i.status = 'disposed') as disposed
      from items i where i.product_id is not null and i.status not in ('reserved_label','removed')
      group by 1, 2
      union all
      select s.product_id, s.variant_id, 0, 0, 0, count(*), 0, 0, 0, 0, 0, 0, 0, 0, 0
      from sales s where s.item_id is null and s.status in ('completed','partially_refunded')
      group by 1, 2
    ) u group by 1, 2
  ) x
  join products p on p.id = x.product_id
  left join variants v on v.id = x.variant_id
  where app.is_active();

grant select on v_sale_profit, order_lines, v_availability to authenticated;
revoke all on v_sale_profit, order_lines, v_availability from anon;

-- ---------- 10. matching a sale to the physical unit that was scanned ----------
-- These run with elevated rights on purpose: the person scanning at the packing table usually has no access to money
-- tables, exactly like app.mark_scanned. Each function checks the caller's role itself. Messages meant for the person
-- on screen use error code RS001.

-- When an item sells: close its listing where it sold, and ask for every other live listing to come down or be lowered.
create or replace function app.sale_takedown(p_sale uuid) returns integer
language plpgsql security definer set search_path = public, app as $$
declare s record; o record; m record; n integer := 0; v_title text; v_same boolean;
begin
  if app.uid() is not null and not app.has_role('owner','partner','fulfillment_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  select sa.id, sa.item_id, sa.channel_id, i.item_code into s from sales sa join items i on i.id = sa.item_id
   where sa.id = p_sale and sa.status in ('completed','partially_refunded');
  if not found then return 0; end if;

  if s.channel_id is not null then
    update listings set status = 'sold' where item_id = s.item_id and channel_id = s.channel_id and status in ('active','ready','draft');
  end if;
  for o in
    update listings l set status = 'delist_needed'
     where l.item_id = s.item_id and l.status = 'active' and l.channel_id is distinct from s.channel_id
    returning l.id, (select name from channels c where c.id = l.channel_id) as channel_name
  loop
    n := n + 1;
    insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
    values ('delist', 'Take ' || s.item_code || ' down from ' || coalesce(o.channel_name, 'the other marketplace'),
            'It just sold somewhere else. Remove this listing so it can''t sell twice.', 'urgent', s.item_id, o.id, now());
    insert into notifications (kind, title, body, link, dedupe_key)
    values ('sold_elsewhere', s.item_code || ' sold. Remove it from ' || coalesce(o.channel_name, 'the other marketplace'),
            'It is still listed there.', '/inventory/' || s.item_code, 'delist:' || o.id)
    on conflict (dedupe_key) do nothing;
  end loop;
  update listings set status = 'ended' where item_id = s.item_id and status in ('draft','ready') and channel_id is distinct from s.channel_id;

  -- listings that cover several identical items: the count shown on other marketplaces is now one too high
  for m in
    select l.id, l.channel_id, (select name from channels c where c.id = l.channel_id) as channel_name,
           (select count(*)::int from listing_items x join items i on i.id = x.item_id
             where x.listing_id = l.id and i.status in ('in_stock','listed','processing','reserved','returned')) as remaining
    from listing_items li join listings l on l.id = li.listing_id where li.item_id = s.item_id and l.status = 'active'
  loop
    v_same := s.channel_id is not null and m.channel_id = s.channel_id;   -- the marketplace it sold on lowers its own count
    if m.remaining = 0 then
      update listings set status = case when v_same then 'sold' else 'delist_needed' end where id = m.id;
    end if;
    if v_same then continue; end if;
    n := n + 1;
    v_title := case when m.remaining = 0 then 'Take the ' || coalesce(m.channel_name, 'other') || ' listing down: the last one sold'
                    else 'Lower the quantity on ' || coalesce(m.channel_name, 'the other marketplace') || ' to ' || m.remaining end;
    insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
    values (case when m.remaining = 0 then 'delist' else 'update_quantity' end, v_title,
            s.item_code || ' just sold somewhere else. This app doesn''t change the marketplace for you.', 'urgent', s.item_id, m.id, now());
    insert into notifications (kind, title, body, link, dedupe_key)
    values ('sold_elsewhere', v_title, s.item_code || ' sold.', '/listings/' || m.id, 'qty:' || m.id || ':' || s.id)
    on conflict (dedupe_key) do nothing;
  end loop;
  return n;
end $$;

create or replace function app.bind_sale_item(p_sale uuid, p_item uuid, p_allow_mismatch boolean default false, p_override_hold boolean default false)
returns jsonb language plpgsql security definer set search_path = public, app as $$
declare s sales%rowtype; i items%rowtype; c record; v_show_hold boolean := false; v_mismatch boolean; v_corr uuid; v_tasks integer; v_want text; v_got text;
begin
  if app.uid() is not null and not app.has_role('owner','partner','fulfillment_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into s from sales where id = p_sale for update;
  if not found then raise exception 'Sale not found.' using errcode = 'RS001'; end if;
  select * into i from items where id = p_item for update;
  if not found then raise exception 'Item not found.' using errcode = 'RS001'; end if;
  if s.item_id = p_item then
    return jsonb_build_object('cogs_known', s.cogs_cents is not null, 'delist_tasks', 0, 'item_code', i.item_code, 'already', true);
  end if;
  if s.status not in ('completed','partially_refunded') then raise exception 'That sale is % and can''t be matched to an item.', replace(s.status, '_', ' ') using errcode = 'RS001'; end if;
  if s.item_id is not null then
    raise exception 'That sale is already matched to %. Unmatch it first if that was the wrong one.', (select item_code from items where id = s.item_id) using errcode = 'RS001';
  end if;
  if i.status in ('sold','shipped') or exists (select 1 from sales x where x.item_id = p_item and x.status in ('completed','partially_refunded')) then
    raise exception '% is already sold. It can''t be sold twice.', i.item_code using errcode = 'RS001';
  end if;
  if i.status = 'reserved' then
    v_show_hold := s.show_id is not null and exists (select 1 from show_items si where si.show_id = s.show_id and si.item_id = p_item and si.result = 'sold');
    if not v_show_hold and not coalesce(p_override_hold, false) then
      raise exception '% is on hold. Release the hold first, or choose to use it anyway.', i.item_code using errcode = 'RS001';
    end if;
  elsif i.status not in ('in_stock','listed','processing','returned') then
    raise exception '% isn''t available to sell (%).', i.item_code, replace(i.status, '_', ' ') using errcode = 'RS001';
  end if;

  -- a sale with no size/color recorded accepts any unit of the product
  v_mismatch := s.product_id is distinct from i.product_id or (s.variant_id is not null and s.variant_id is distinct from i.variant_id);
  if v_mismatch then
    select coalesce(nullif(concat_ws(' ', nullif(concat_ws(' / ', nullif(v.color, ''), nullif(v.size, '')), ''), p.name), ''), 'the item that was ordered') into v_want
      from products p left join variants v on v.id = s.variant_id where p.id = s.product_id;
    select coalesce(nullif(concat_ws(' ', nullif(concat_ws(' / ', nullif(v.color, ''), nullif(v.size, '')), ''), p.name), ''), i.quick_name, 'an unidentified item') into v_got
      from (select 1) z left join products p on p.id = i.product_id left join variants v on v.id = i.variant_id;
    if not coalesce(p_allow_mismatch, false) then
      raise exception '% is %, but this order is for %. Scan the right one, or choose to send this one anyway.', i.item_code, coalesce(v_got, 'something else'), coalesce(v_want, 'something else') using errcode = 'RS001';
    end if;
    insert into finance_exceptions (source, kind, summary, raw, sale_id, dedupe_key, created_by)
    values ('sale', 'unit_mismatch', i.item_code || ' (' || coalesce(v_got, 'unidentified') || ') was sent for an order of ' || coalesce(v_want, 'a different item') || '. Check the cost and the listing counts.',
            jsonb_build_object('sale_id', p_sale, 'item_id', p_item, 'item_code', i.item_code, 'ordered_product_id', s.product_id, 'ordered_variant_id', s.variant_id,
                               'scanned_product_id', i.product_id, 'scanned_variant_id', i.variant_id),
            p_sale, 'unit_mismatch:' || p_sale || ':' || p_item, app.uid())
    on conflict (dedupe_key) do update set status = 'open', resolution = null, resolved_by = null, resolved_at = null;
  end if;

  if i.status = 'reserved' and not v_show_hold then
    insert into corrections (entity, entity_id, action, reason, created_by)
    values ('items', p_item::text, 'override_hold', 'Sold while on hold: the hold was overridden on purpose.', app.uid()) returning id into v_corr;
    perform set_config('app.correction_id', v_corr::text, true), set_config('app.change_reason', 'Sold while on hold: the hold was overridden on purpose.', true);
  end if;

  select cost_cents, cost_status into c from item_costs where item_id = p_item;
  update sales set item_id = p_item, cogs_cents = c.cost_cents, cogs_status = coalesce(c.cost_status, 'unknown') where id = p_sale;
  update items set status = case when s.order_id is null then 'shipped' else 'sold' end, sold_at = s.sold_at where id = p_item;
  perform set_config('app.correction_id', '', true), set_config('app.change_reason', '', true);
  v_tasks := app.sale_takedown(p_sale);
  return jsonb_build_object('cogs_known', c.cost_cents is not null, 'delist_tasks', v_tasks, 'item_code', i.item_code, 'already', false, 'mismatch', v_mismatch);
end $$;

-- Take the unit back off a sale before it ships (the wrong one was scanned). The sale stays; it waits for a unit again.
create or replace function app.unbind_sale_item(p_sale uuid) returns uuid
language plpgsql security definer set search_path = public, app as $$
declare s sales%rowtype; v_order_status text; v_ids uuid[];
begin
  if app.uid() is not null and not app.has_role('owner','partner','fulfillment_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into s from sales where id = p_sale for update;
  if not found then raise exception 'Sale not found.' using errcode = 'RS001'; end if;
  if s.item_id is null then return null; end if;
  if s.product_id is null then raise exception 'This sale was recorded for one specific item that has no product, so it can''t wait for a different one. Undo the sale instead.' using errcode = 'RS001'; end if;
  if s.status not in ('completed','partially_refunded') or exists (select 1 from refunds where sale_id = p_sale) then
    raise exception 'This sale has a refund or was canceled, so its item can''t be changed.' using errcode = 'RS001';
  end if;
  if s.order_id is not null then
    select status into v_order_status from orders where id = s.order_id;
    if v_order_status not in ('awaiting_fulfillment','picked','packed') then
      raise exception 'This order has already shipped, so its item can''t be changed.' using errcode = 'RS001';
    end if;
  end if;
  perform 1 from items where id = s.item_id for update;
  update sales set item_id = null, cogs_cents = null, cogs_status = 'unknown', pick_scanned_at = null, pack_scanned_at = null where id = p_sale;
  if s.channel_id is not null then
    update listings set status = 'ready' where item_id = s.item_id and channel_id = s.channel_id and status = 'sold';
  end if;
  with closed as (
    update tasks set status = 'dismissed', done_at = now() where kind = 'delist' and item_id = s.item_id and status = 'open' returning listing_id
  ) select array_agg(listing_id) filter (where listing_id is not null) into v_ids from closed;
  if v_ids is not null then update listings set status = 'active' where id = any(v_ids) and status = 'delist_needed'; end if;
  update items it set sold_at = null,
         status = case when exists (select 1 from listings l where l.item_id = it.id and l.status = 'active') then 'listed' else 'in_stock' end
   where it.id = s.item_id and it.status in ('sold','shipped');
  return s.item_id;
end $$;

revoke execute on function app.sale_takedown(uuid), app.bind_sale_item(uuid, uuid, boolean, boolean), app.unbind_sale_item(uuid),
  app.item_back_from_write_off() from anon, public;
grant execute on function app.sale_takedown(uuid), app.bind_sale_item(uuid, uuid, boolean, boolean), app.unbind_sale_item(uuid) to authenticated;
