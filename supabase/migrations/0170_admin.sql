-- Resale Studio: imports with rollback, team expiry dates, and owner safeguards. Additive only.

-- ---------- team ----------
-- Temporary helpers: access ends after this date (the daily job turns the account off the day after).
alter table profiles add column if not exists expires_on date;

-- The business must always have at least one active owner. Enforced in the database, not just the app.
create or replace function app.keep_an_owner() returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if old.role = 'owner' and old.active
     and (tg_op = 'DELETE' or new.role <> 'owner' or not new.active)
     and not exists (select 1 from profiles where role = 'owner' and active and user_id <> old.user_id) then
    raise exception 'This is the only owner. Make someone else an owner first.' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists profiles_keep_owner on profiles;
create trigger profiles_keep_owner before update or delete on profiles for each row execute function app.keep_an_owner();

-- Access events that do not change a profiles row (a password reset happens in the sign-in system).
-- Only the owner can write one, and only about team access.
create or replace function app.log_access_event(p_action text, p_user uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = public, app as $$
begin
  if not app.is_owner() then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_action not in ('password_reset','member_added') then raise exception 'bad action'; end if;
  insert into audit_log(user_id, action, entity, entity_id, after) values (app.uid(), p_action, 'profiles', p_user::text, p_detail);
end $$;

-- ---------- imports ----------
-- One import row can create several things (a quantity of 3 makes three items, plus maybe a product and a shelf).
-- Everything an import created is listed here so it can be rolled back.
create table if not exists import_batch_entities (
  id bigint generated always as identity primary key,
  batch_id uuid not null references import_batches(id) on delete cascade,
  kind text not null,                 -- copy of import_batches.kind, so row level security needs no join
  row_number integer,
  entity text not null,               -- item | item_label | product | variant | location | supplier | purchase_lot | sale | order
  entity_id uuid not null,
  meta jsonb not null default '{}',   -- what is needed to undo, such as the item's status before a sale
  created_at timestamptz not null default now()
);
create index if not exists import_batch_entities_batch_idx on import_batch_entities(batch_id);
create index if not exists import_batch_entities_entity_idx on import_batch_entities(entity, entity_id);

alter table import_batch_entities enable row level security;
create policy import_batch_entities_read on import_batch_entities for select to authenticated
  using (app.can_fin() or (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant')));
create policy import_batch_entities_ins on import_batch_entities for insert to authenticated
  with check (app.can_fin_write() or (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant')));
create policy import_batch_entities_del on import_batch_entities for delete to authenticated
  using (app.can_fin_write() or (kind = 'inventory' and app.is_admin()));

-- Inventory spreadsheets carry no money, so the people who work inventory may import them.
-- (0002 limits import_batches and import_keys to financial users; these extra policies only open the inventory kind.)
create policy import_batches_inv_read on import_batches for select to authenticated
  using (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant'));
create policy import_batches_inv_ins on import_batches for insert to authenticated
  with check (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant'));
create policy import_batches_inv_upd on import_batches for update to authenticated
  using (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant'))
  with check (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant'));
create policy import_keys_inv_read on import_keys for select to authenticated
  using (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant'));
create policy import_keys_inv_ins on import_keys for insert to authenticated
  with check (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant'));
create policy import_keys_inv_upd on import_keys for update to authenticated
  using (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant'))
  with check (kind = 'inventory' and app.has_role('owner','partner','inventory_assistant'));
create policy import_keys_inv_del on import_keys for delete to authenticated
  using (kind = 'inventory' and app.is_admin());

-- A spreadsheet may carry item numbers that were written on labels by hand before the app existed.
-- Using a number above the newest one moves the counter past it, so the app can never hand that number out again.
create or replace function app.claim_item_seq(p_seq bigint) returns void
language plpgsql security definer set search_path = public, app as $$
declare last bigint;
begin
  if not app.has_role('owner','partner','inventory_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_seq < 1 then raise exception 'bad item number'; end if;
  perform pg_advisory_xact_lock(hashtext('app.claim_item_seq'));
  select last_value into last from item_seq;
  if p_seq > last then perform setval('item_seq', p_seq, true); end if;
end $$;

-- Newest item number handed out so far (people without sequence privileges can still ask).
create or replace function app.item_seq_last() returns bigint
language sql stable security definer set search_path = public, app as $$
  select case when is_called then last_value else 0 end from item_seq
$$;

-- Keep a purchase's "received" count right when floor staff (who cannot see purchases) add or remove its items.
create or replace function app.sync_lot_received(p_lot uuid) returns void
language plpgsql security definer set search_path = public, app as $$
begin
  if not app.has_role('owner','partner','inventory_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  update purchase_lots set qty_received = (select count(*) from items where lot_id = p_lot and status not in ('reserved_label','removed'))
  where id = p_lot;
end $$;

grant select, insert, update, delete on import_batch_entities to authenticated;
revoke all on import_batch_entities from anon;
revoke execute on function app.keep_an_owner(), app.log_access_event(text, uuid, jsonb), app.claim_item_seq(bigint), app.item_seq_last(), app.sync_lot_received(uuid) from anon, public;
grant execute on function app.log_access_event(text, uuid, jsonb), app.claim_item_seq(bigint), app.item_seq_last(), app.sync_lot_received(uuid) to authenticated;
