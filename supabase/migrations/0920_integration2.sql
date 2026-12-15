-- 0920: wave 2 integration. Safe to run more than once.
--  1. v_items: photo_path is the first photo's display copy when one exists (so every thumbnail can be drawn);
--     the original's path and the item's keywords are appended at the end (a view can only gain columns at the end).
--  2. app.inv_progress: shelf space counted once per spot, by the same rule as locations.capacityTotals
--     (a limit counts at the most specific level that has one).
--  3. app.inv_search_ids (0110) is dropped: app.inv_search_page / app.inv_search_total (0270) replaced it and nothing calls it.
--  4. app.bind_sale_item: a returned item that hasn't been checked yet is refused unless p_allow_returned is passed.
--     "Available" means the same thing everywhere: in stock, being processed or listed; a return is not available until inspected.

-- ---------- 1. v_items ----------
create or replace view v_items with (security_invoker = true) as
select i.id, i.item_code, i.item_seq, i.status, i.condition, i.defects, i.quick_name, i.notes,
       i.product_id, i.variant_id, i.lot_id, i.location_id,
       i.received_at, i.processed_at, i.listed_at, i.sold_at, i.created_at, i.updated_at,
       p.product_code, p.name as product_name, p.brand, p.model, p.category, p.subcategory, p.upc, p.photo_template,
       v.size, v.color, v.pattern,
       l.code as location_code,
       coalesce(p.name, i.quick_name, 'Unidentified item') as display_name,
       (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as photo_path,
       (select count(*)::int from photos ph where ph.item_id = i.id) as photo_count,
       app.age_days(i.received_at, i.created_at) as age_days,
       (select ph.storage_path from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as original_photo_path,
       i.keywords
from items i
left join products p on p.id = i.product_id
left join variants v on v.id = i.variant_id
left join locations l on l.id = i.location_id;
grant select on v_items to authenticated;
revoke all on v_items from anon;

-- ---------- 2. app.inv_progress ----------
create or replace function app.inv_progress() returns jsonb
language plpgsql stable security definer set search_path = public, app as $$
declare r jsonb; loc jsonb; fin jsonb := jsonb_build_object('verified_cost', null, 'unmatched_receipts', null);
begin
  if not app.is_active() then raise exception 'not allowed' using errcode = '42501'; end if;
  select jsonb_build_object(
    'inventoried', count(*) filter (where i.status not in ('reserved_label','removed')),
    'on_hand', count(*) filter (where i.status in ('in_stock','processing','listed','reserved','sold','returned')),
    'labels_unused', count(*) filter (where i.status = 'reserved_label'),
    'with_shelf', count(*) filter (where i.status in ('in_stock','processing','listed','reserved','sold','returned') and i.location_id is not null),
    'with_photos', (select count(*) from items i2 where i2.status not in ('reserved_label','removed') and exists (select 1 from photos ph where ph.item_id = i2.id)),
    'with_listings', (select count(distinct ls.item_id) from listings ls join items i3 on i3.id = ls.item_id
                      where ls.status = 'active' and i3.status in ('in_stock','processing','listed','reserved','sold','returned')))
  into r from items i;
  -- a limit counts only where nothing inside it has a limit of its own (bins inside a shelf win over the shelf)
  with recursive limited as (
    select id, parent_id from locations where capacity is not null and not archived
  ), above as (
    select parent_id as id from limited where parent_id is not null
    union
    select l.parent_id from above a join locations l on l.id = a.id where l.parent_id is not null
  ), counting as (
    select l.id, l.capacity from locations l where l.capacity is not null and not l.archived and l.id not in (select id from above)
  )
  select jsonb_build_object(
    'bins', (select count(*) from locations l where not l.archived and l.kind not in ('room','zone')),
    'capacity_total', (select sum(capacity) from counting),
    'capacity_used', (select count(*) from items i join counting c on c.id = i.location_id
                      where i.status in ('in_stock','processing','listed','reserved','sold','returned')))
  into loc;
  if app.can_fin() then
    fin := jsonb_build_object(
      'verified_cost', (select count(*) from item_costs c join items i on i.id = c.item_id where c.cost_status = 'verified' and i.status not in ('reserved_label','removed')),
      'unmatched_receipts', (select count(*) from documents d where d.lot_id is null and d.duplicate_of is null and d.kind in ('receipt','invoice','order_confirmation')));
  end if;
  return r || loc || fin;
end $$;
revoke execute on function app.inv_progress() from public, anon;
grant execute on function app.inv_progress() to authenticated;

-- ---------- 3. unused search function ----------
drop function if exists app.inv_search_ids(jsonb);

-- ---------- 4. matching a sale to a unit: returned items need a check first ----------
drop function if exists app.bind_sale_item(uuid, uuid, boolean, boolean);
create or replace function app.bind_sale_item(p_sale uuid, p_item uuid, p_allow_mismatch boolean default false, p_override_hold boolean default false, p_allow_returned boolean default false)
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
  elsif i.status = 'returned' and not coalesce(p_allow_returned, false) then
    raise exception '% came back from a buyer and hasn''t been checked yet. Check it and put it back in stock first, or choose to send it anyway.', i.item_code using errcode = 'RS001';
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

revoke execute on function app.bind_sale_item(uuid, uuid, boolean, boolean, boolean) from public, anon;
grant execute on function app.bind_sale_item(uuid, uuid, boolean, boolean, boolean) to authenticated;
