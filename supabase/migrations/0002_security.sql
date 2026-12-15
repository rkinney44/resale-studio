-- Resale Studio: row level security. Least privilege by role.
-- Every request runs as role "authenticated" with the user's id in the JWT claims,
-- so these policies are the real gate, not just the app code.

create or replace function app.uid() returns uuid language sql stable as $$
  select nullif(coalesce(
    current_setting('request.jwt.claim.sub', true),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')), '')::uuid
$$;

create or replace function app.my_role() returns text language sql stable security definer set search_path = public, app as $$
  select role from profiles where user_id = app.uid() and active
$$;
create or replace function app.is_active() returns boolean language sql stable security definer set search_path = public, app as $$
  select exists (select 1 from profiles where user_id = app.uid() and active)
$$;
create or replace function app.is_admin() returns boolean language sql stable security definer set search_path = public, app as $$
  select coalesce(app.my_role() in ('owner','partner'), false)
$$;
create or replace function app.is_owner() returns boolean language sql stable security definer set search_path = public, app as $$
  select coalesce(app.my_role() = 'owner', false)
$$;
create or replace function app.can_fin() returns boolean language sql stable security definer set search_path = public, app as $$
  select exists (select 1 from profiles where user_id = app.uid() and active and (role = 'owner' or can_view_financials))
$$;
create or replace function app.can_fin_write() returns boolean language sql stable security definer set search_path = public, app as $$
  select app.is_admin() and app.can_fin()
$$;
create or replace function app.has_role(variadic roles text[]) returns boolean language sql stable security definer set search_path = public, app as $$
  select coalesce(app.my_role() = any(roles), false)
$$;

-- first person to sign in becomes the owner; after that only the owner adds people
create or replace function app.bootstrap_owner(p_email text, p_name text) returns text
language plpgsql security definer set search_path = public, app as $$
begin
  if app.uid() is null then raise exception 'not signed in'; end if;
  if exists (select 1 from profiles where user_id = app.uid()) then
    return (select role from profiles where user_id = app.uid());
  end if;
  if not exists (select 1 from profiles) then
    insert into profiles(user_id, email, display_name, role, can_view_financials)
    values (app.uid(), p_email, coalesce(p_name, ''), 'owner', true);
    return 'owner';
  end if;
  return null; -- not invited
end $$;

do $$
declare t text;
begin
  -- inventory tables: everyone active reads; inventory staff write
  foreach t in array array['products','variants','locations','items','item_movements','suppliers','supplies','inventory_audits','tasks','notifications','work_sessions'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I for select to authenticated using (app.is_active())', t || '_read', t);
    execute format('create policy %I on %I for insert to authenticated with check (app.has_role(''owner'',''partner'',''inventory_assistant''))', t || '_ins', t);
    execute format('create policy %I on %I for update to authenticated using (app.has_role(''owner'',''partner'',''inventory_assistant'')) with check (app.has_role(''owner'',''partner'',''inventory_assistant''))', t || '_upd', t);
    execute format('create policy %I on %I for delete to authenticated using (app.is_admin())', t || '_del', t);
  end loop;

  -- photos and AI suggestions: photographers can add too
  foreach t in array array['photos','ai_suggestions'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I for select to authenticated using (app.is_active())', t || '_read', t);
    execute format('create policy %I on %I for insert to authenticated with check (app.has_role(''owner'',''partner'',''inventory_assistant'',''photographer''))', t || '_ins', t);
    execute format('create policy %I on %I for update to authenticated using (app.has_role(''owner'',''partner'',''inventory_assistant'',''photographer''))', t || '_upd', t);
    execute format('create policy %I on %I for delete to authenticated using (app.is_admin())', t || '_del', t);
  end loop;

  -- financial tables: only people the owner has cleared for financials
  foreach t in array array['purchase_lots','documents','item_costs','sales','refunds','expenses','payouts','owner_equity','bank_transactions','comps','price_rules','import_batches','import_keys'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I for select to authenticated using (app.can_fin())', t || '_read', t);
    execute format('create policy %I on %I for insert to authenticated with check (app.can_fin_write())', t || '_ins', t);
    execute format('create policy %I on %I for update to authenticated using (app.can_fin_write()) with check (app.can_fin_write())', t || '_upd', t);
    execute format('create policy %I on %I for delete to authenticated using (app.can_fin_write())', t || '_del', t);
  end loop;

  -- selling tables: everyone active reads; owner and partner write
  foreach t in array array['channels','listings','shows','show_items','orders','settings'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I for select to authenticated using (app.is_active())', t || '_read', t);
    execute format('create policy %I on %I for insert to authenticated with check (app.is_admin())', t || '_ins', t);
    execute format('create policy %I on %I for update to authenticated using (app.is_admin()) with check (app.is_admin())', t || '_upd', t);
    execute format('create policy %I on %I for delete to authenticated using (app.is_admin())', t || '_del', t);
  end loop;
end $$;

-- extra write paths for narrow roles
create policy items_upd_floor on items for update to authenticated
  using (app.has_role('photographer','fulfillment_assistant')) with check (app.has_role('photographer','fulfillment_assistant'));
create policy movements_ins_floor on item_movements for insert to authenticated
  with check (app.has_role('photographer','fulfillment_assistant'));
create policy orders_upd_fulfill on orders for update to authenticated
  using (app.has_role('fulfillment_assistant')) with check (app.has_role('fulfillment_assistant'));
create policy tasks_upd_floor on tasks for update to authenticated
  using (app.has_role('photographer','fulfillment_assistant')) with check (app.has_role('photographer','fulfillment_assistant'));
create policy sessions_own on work_sessions for all to authenticated
  using (user_id = app.uid() and app.is_active()) with check (user_id = app.uid() and app.is_active());
create policy notifications_mark on notifications for update to authenticated using (app.is_active()) with check (app.is_active());

-- profiles: you see yourself; owner and partner see the team; only the owner changes it
alter table profiles enable row level security;
create policy profiles_read on profiles for select to authenticated using (user_id = app.uid() or app.is_admin());
create policy profiles_ins on profiles for insert to authenticated with check (app.is_owner());
create policy profiles_upd on profiles for update to authenticated using (app.is_owner()) with check (app.is_owner());
create policy profiles_del on profiles for delete to authenticated using (app.is_owner() and user_id <> app.uid());

-- audit log: read only, and only for financial viewers. Rows are written by triggers.
alter table audit_log enable row level security;
create policy audit_read on audit_log for select to authenticated using (app.can_fin());

-- money-free views for floor staff (views run as their owner, so they bypass the financial policies on purpose)
create or replace view lot_labels as
  select l.id, l.lot_code, l.purchase_date, l.qty_purchased, l.qty_received, l.status, l.return_deadline, s.name as supplier_name
  from purchase_lots l left join suppliers s on s.id = l.supplier_id
  where app.is_active();

create or replace view order_lines as
  select s.id as sale_id, s.order_id, s.item_id, s.pick_scanned_at, s.pack_scanned_at, s.status
  from sales s where app.is_active();

create or replace function app.mark_scanned(p_sale uuid, p_stage text) returns void
language plpgsql security definer set search_path = public, app as $$
begin
  if not app.has_role('owner','partner','fulfillment_assistant') then raise exception 'not allowed'; end if;
  if p_stage = 'pick' then update sales set pick_scanned_at = now() where id = p_sale;
  elsif p_stage = 'pack' then update sales set pack_scanned_at = now() where id = p_sale;
  else raise exception 'bad stage'; end if;
end $$;

-- grants: signed-in users only. Nothing for anonymous visitors.
grant usage on schema public, app to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on all functions in schema app to authenticated;
revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon;
revoke all on schema app from anon;
revoke execute on all functions in schema app from anon, public;
grant execute on all functions in schema app to authenticated;
