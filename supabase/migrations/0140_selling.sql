-- Selling module additions (orders, where I sell, listings). Additive only.

-- Whether a marketplace lets one listing cover several identical items. Unknown until the owner confirms it.
alter table channels add column if not exists quantity_listings text not null default 'unknown'
  check (quantity_listings in ('yes','no','unknown'));

-- Link she can paste after posting a listing herself.
alter table listings add column if not exists external_url text;

-- Which physical items a "several identical items" listing covers once it is live.
create table if not exists listing_items (
  listing_id uuid not null references listings(id) on delete cascade,
  item_id uuid not null references items(id),
  created_at timestamptz not null default now(),
  primary key (listing_id, item_id)
);
create index if not exists listing_items_item_idx on listing_items(item_id);

alter table listing_items enable row level security;
drop policy if exists listing_items_read on listing_items;
drop policy if exists listing_items_ins on listing_items;
drop policy if exists listing_items_upd on listing_items;
drop policy if exists listing_items_del on listing_items;
create policy listing_items_read on listing_items for select to authenticated using (app.is_active());
create policy listing_items_ins on listing_items for insert to authenticated with check (app.is_admin());
create policy listing_items_upd on listing_items for update to authenticated using (app.is_admin()) with check (app.is_admin());
create policy listing_items_del on listing_items for delete to authenticated using (app.is_admin());
grant select, insert, update, delete on listing_items to authenticated;
revoke all on listing_items from anon;

-- "Done, I removed it": closes an urgent take-down task and ends the listing it points at.
-- Fulfillment staff can update tasks but not listings, so this narrow function does both for them.
create or replace function app.complete_delist(p_task uuid) returns boolean
language plpgsql security definer set search_path = public, app as $$
declare v_listing uuid;
begin
  if not app.has_role('owner','partner','fulfillment_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  update tasks set status = 'done', done_by = app.uid(), done_at = now()
   where id = p_task and kind = 'delist' and status = 'open'
   returning listing_id into v_listing;
  if not found then return false; end if;
  if v_listing is not null then
    update listings set status = 'ended' where id = v_listing and status = 'delist_needed';
  end if;
  return true;
end $$;
revoke execute on function app.complete_delist(uuid) from anon, public;
grant execute on function app.complete_delist(uuid) to authenticated;
