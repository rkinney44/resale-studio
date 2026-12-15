-- Reporting helpers. Views run with the caller's permissions (security_invoker), so financial row level security still applies.

-- When a cost is corrected later (very common while historical records are being recovered),
-- the cost of goods on any existing sale of that item follows it. The audit log keeps both versions.
create or replace function app.sync_sale_cogs() returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if new.cost_cents is distinct from old.cost_cents or new.cost_status is distinct from old.cost_status then
    update sales set cogs_cents = new.cost_cents, cogs_status = new.cost_status
    where item_id = new.item_id and status <> 'canceled';
  end if;
  return new;
end $$;
create trigger item_costs_sync_sales after update on item_costs for each row execute function app.sync_sale_cogs();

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
  end as profit_cents            -- NULL when the item's cost is unknown: never guessed
from sales s
left join lateral (
  select sum(amount_cents) as refunded_cents, sum(fee_refund_cents) as fee_refund_cents,
         sum(return_shipping_cents) as return_shipping_cents, bool_or(restocked) as restocked
  from refunds where sale_id = s.id
) r on true
where s.status <> 'canceled';

-- one row per item with the things people search and filter by
create or replace view v_items with (security_invoker = true) as
select i.id, i.item_code, i.item_seq, i.status, i.condition, i.defects, i.quick_name, i.notes,
       i.product_id, i.variant_id, i.lot_id, i.location_id,
       i.received_at, i.processed_at, i.listed_at, i.sold_at, i.created_at, i.updated_at,
       p.product_code, p.name as product_name, p.brand, p.model, p.category, p.subcategory, p.upc, p.photo_template,
       v.size, v.color, v.pattern,
       l.code as location_code,
       coalesce(p.name, i.quick_name, 'Unidentified item') as display_name,
       (select ph.storage_path from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as photo_path,
       (select count(*)::int from photos ph where ph.item_id = i.id) as photo_count,
       greatest(0, (current_date - coalesce(i.received_at, i.created_at)::date))::int as age_days
from items i
left join products p on p.id = i.product_id
left join variants v on v.id = i.variant_id
left join locations l on l.id = i.location_id;

grant select on v_sale_profit, v_items to authenticated;
revoke all on v_sale_profit, v_items from anon;
