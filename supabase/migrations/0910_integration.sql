-- Integration fixes found while joining the modules together.

-- The business's home time zone, used wherever "today" matters. Change it under settings key "business" -> "timezone".
create or replace function app.tz() returns text language sql stable security definer set search_path = public, app as $$
  select coalesce((select value ->> 'timezone' from settings where key = 'business'), 'America/Chicago')
$$;
create or replace function app.today() returns date language sql stable as $$ select (now() at time zone app.tz())::date $$;

-- A temporary helper's access ends exactly when their end date passes, not at the next scheduled job.
create or replace function app.my_role() returns text language sql stable security definer set search_path = public, app as $$
  select role from profiles where user_id = app.uid() and active and (expires_on is null or expires_on >= app.today())
$$;
create or replace function app.is_active() returns boolean language sql stable security definer set search_path = public, app as $$
  select exists (select 1 from profiles where user_id = app.uid() and active and (expires_on is null or expires_on >= app.today()))
$$;
create or replace function app.can_fin() returns boolean language sql stable security definer set search_path = public, app as $$
  select exists (select 1 from profiles where user_id = app.uid() and active and (expires_on is null or expires_on >= app.today()) and (role = 'owner' or can_view_financials))
$$;

-- Item age counts calendar days in the business time zone.
create or replace function app.age_days(received timestamptz, created timestamptz) returns int language sql stable as $$
  select greatest(0, app.today() - (coalesce(received, created) at time zone app.tz())::date)::int
$$;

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
       app.age_days(i.received_at, i.created_at) as age_days
from items i
left join products p on p.id = i.product_id
left join variants v on v.id = i.variant_id
left join locations l on l.id = i.location_id;

grant execute on all functions in schema app to authenticated;
revoke execute on all functions in schema app from anon, public;
grant execute on all functions in schema app to authenticated;
