-- Wave 2 selling: order corrections with history, holds with reasons, listing update inbox, per-listing details.
-- Additive, and safe to run more than once.

-- ---------- order corrections ----------

-- Every change to an order row (status, buyer, order number, ship-by, notes, carrier, tracking) is kept.
drop trigger if exists orders_audit on orders;
create trigger orders_audit after insert or update or delete on orders for each row execute function app.audit_row();

-- Undoing a pick or pack step has to clear the scan marks on the order's lines. Those live on sales, which
-- fulfillment staff can't touch, so this is the mirror image of app.mark_scanned and nothing more.
create or replace function app.clear_scanned(p_sale uuid, p_stage text) returns void
language plpgsql security definer set search_path = public, app as $$
begin
  if not app.has_role('owner','partner','fulfillment_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_stage = 'pick' then update sales set pick_scanned_at = null, pack_scanned_at = null where id = p_sale;
  elsif p_stage = 'pack' then update sales set pack_scanned_at = null where id = p_sale;
  else raise exception 'bad stage'; end if;
end $$;

-- A correction with its reason, written next to the automatic row-change entries so the order has one history.
create or replace function app.log_order_change(p_order uuid, p_action text, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, app as $$
begin
  if not app.has_role('owner','partner','fulfillment_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_action not in ('step_back','item_removed','item_added','hold_override') then raise exception 'bad action'; end if;
  if not exists (select 1 from orders where id = p_order) then raise exception 'order not found'; end if;
  insert into audit_log(user_id, action, entity, entity_id, before, after) values (app.uid(), p_action, 'orders', p_order::text, null, p_detail);
end $$;

-- The "Changes" list on an order. The audit log itself is for people with money access; order rows carry no
-- money, so anyone on the team may read an order's own history. Names are only shown to the owner, a partner, or yourself.
create or replace function app.order_history(p_order uuid)
returns table(at timestamptz, who text, action text, before jsonb, after jsonb)
language sql stable security definer set search_path = public, app as $$
  select a.at,
         case when a.user_id is null then 'The app'
              when a.user_id = app.uid() or app.is_admin() then coalesce(nullif(p.display_name, ''), p.email, 'A team member')
              else 'A team member' end,
         a.action, a.before, a.after
  from audit_log a left join profiles p on p.user_id = a.user_id
  where app.is_active() and a.entity = 'orders' and a.entity_id = p_order::text
  order by a.at desc, a.id desc limit 200
$$;

-- ---------- holds ----------

create table if not exists item_holds (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references items(id),
  reason text not null,
  until date,                                -- held through this day; null = until someone releases it
  placed_by uuid,
  placed_at timestamptz not null default now(),
  released_at timestamptz,
  released_by uuid,
  release_reason text                        -- 'released', 'expired', or why it was sold anyway
);
create unique index if not exists item_holds_one_active on item_holds(item_id) where released_at is null;
create index if not exists item_holds_item_idx on item_holds(item_id, placed_at desc);

alter table item_holds enable row level security;
drop policy if exists item_holds_read on item_holds;
drop policy if exists item_holds_ins on item_holds;
drop policy if exists item_holds_upd on item_holds;
create policy item_holds_read on item_holds for select to authenticated using (app.is_active());
create policy item_holds_ins on item_holds for insert to authenticated with check (app.has_role('owner','partner','inventory_assistant','fulfillment_assistant'));
create policy item_holds_upd on item_holds for update to authenticated
  using (app.has_role('owner','partner','inventory_assistant','fulfillment_assistant')) with check (app.has_role('owner','partner','inventory_assistant','fulfillment_assistant'));
grant select, insert, update on item_holds to authenticated;
revoke all on item_holds from anon;

-- Items that were already on hold before reasons were recorded get a hold row, so nothing on hold is invisible.
insert into item_holds (item_id, reason)
select i.id, 'On hold (placed before reasons were recorded)' from items i
where i.status = 'reserved' and not exists (select 1 from item_holds h where h.item_id = i.id and h.released_at is null);

-- Fulfillment staff may place holds; a hold on a listed item must raise a "pause this listing" to-do.
drop policy if exists tasks_ins_listing_updates on tasks;
create policy tasks_ins_listing_updates on tasks for insert to authenticated
  with check (app.has_role('fulfillment_assistant') and kind in ('pause_listing','resume_listing','update_quantity'));

-- ---------- listings ----------

-- Details that need to read differently on one listing than on the item. Null means "same as the item".
alter table listings add column if not exists brand text;
alter table listings add column if not exists category text;
alter table listings add column if not exists size text;
alter table listings add column if not exists color text;
alter table listings add column if not exists material text;
alter table listings add column if not exists condition text;
alter table listings add column if not exists measurements text;
-- Set when she confirms she paused the listing on the marketplace because its item is on hold.
alter table listings add column if not exists paused_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conrelid = 'listings'::regclass and conname = 'listings_condition_check') then
    alter table listings add constraint listings_condition_check
      check (condition is null or condition in ('new_with_tags','new_without_tags','like_new','good','fair','poor','for_parts'));
  end if;
end $$;

-- One-tap "Done" on a listing to-do. Fulfillment staff can close tasks but can't edit listings, so this does both.
-- Returns the kind of task it closed, or null when it was already taken care of.
create or replace function app.complete_listing_task(p_task uuid) returns text
language plpgsql security definer set search_path = public, app as $$
declare t record; v_remaining int;
begin
  if not app.has_role('owner','partner','fulfillment_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  select id, kind, listing_id into t from tasks
   where id = p_task and status = 'open' and kind in ('delist','update_quantity','pause_listing','resume_listing') for update;
  if not found then return null; end if;
  update tasks set status = 'done', done_by = app.uid(), done_at = now() where id = p_task;
  if t.listing_id is null then return t.kind; end if;
  if t.kind = 'delist' then
    update listings set status = 'ended' where id = t.listing_id and status = 'delist_needed';
  elsif t.kind = 'update_quantity' then
    select count(*)::int into v_remaining from listing_items li join items i on i.id = li.item_id
     where li.listing_id = t.listing_id and i.status in ('in_stock','listed','processing');
    update listings set quantity = v_remaining where id = t.listing_id and status = 'active';
    -- she has just set the count to what is left, so older "change the quantity" to-dos for this listing are done too
    update tasks set status = 'done', done_by = app.uid(), done_at = now() where listing_id = t.listing_id and kind = 'update_quantity' and status = 'open';
  elsif t.kind = 'pause_listing' then
    update listings set paused_at = now() where id = t.listing_id;
  elsif t.kind = 'resume_listing' then
    update listings set paused_at = null where id = t.listing_id;
  end if;
  return t.kind;
end $$;

-- ---------- picking list order ----------

-- Sort key that reads numbers as numbers: A-2 comes before A-10. Each run of digits is padded to ten places.
create or replace function app.natsort(t text) returns text language sql immutable as $$
  select regexp_replace(regexp_replace(coalesce(t, ''), '(\d+)', '0000000000\1', 'g'), '0*(\d{10})', '\1', 'g')
$$;

-- ---------- damaged items ----------

-- The inspection step for returns needs a "damaged" status. The ledger work adds the same value; this only
-- adds it if it is not there yet, and keeps every status that is already allowed.
do $$
declare def text; vals text[];
begin
  select pg_get_constraintdef(oid) into def from pg_constraint where conrelid = 'items'::regclass and conname = 'items_status_check';
  if def is not null and def not like '%''damaged''%' then
    select array_agg(m[1]) into vals from regexp_matches(def, '''([a-z_]+)''', 'g') m;
    alter table items drop constraint items_status_check;
    execute format('alter table items add constraint items_status_check check (status in (%s))',
      (select string_agg(quote_literal(v), ',') from unnest(vals || array['damaged']) v));
  end if;
end $$;

-- An inventory assistant may mark a returned item damaged, but can't edit listings. For an item that is already
-- marked damaged (and only then) this closes its drafts and raises an urgent take-down for each listing still live.
create or replace function app.take_down_damaged(p_item uuid) returns int
language plpgsql security definer set search_path = public, app as $$
declare v_code text; r record; n int := 0;
begin
  if not app.has_role('owner','partner','inventory_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  select item_code into v_code from items where id = p_item and status = 'damaged';
  if not found then return 0; end if;
  update listings set status = 'ended' where item_id = p_item and status in ('draft','ready');
  for r in update listings l set status = 'delist_needed' where l.item_id = p_item and l.status = 'active'
           returning l.id, (select name from channels c where c.id = l.channel_id) as channel_name loop
    insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
    values ('delist', 'Take ' || v_code || ' down from ' || coalesce(r.channel_name, 'the marketplace'),
            'It was marked damaged, so it can''t be sold as listed. Remove this listing.', 'urgent', p_item, r.id, now());
    n := n + 1;
  end loop;
  return n;
end $$;

revoke execute on all functions in schema app from anon, public;
grant execute on all functions in schema app to authenticated;
