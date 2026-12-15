-- Ops module, wave 2 (Home, work queue, snapshots, scheduled jobs, notices). Additive only. Safe to run more than once.

-- ---------------------------------------------------------------------------------------------------------
-- 1. Who may read a notice. Bank-matching and other money notices are for people cleared for financials;
--    housekeeping notices (backups, scheduled jobs) are for the owner and partners. Enforced here, in the
--    database, not only in the page query.
-- ---------------------------------------------------------------------------------------------------------
alter table notifications add column if not exists audience text not null default 'all';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'notifications_audience_check' and conrelid = 'public.notifications'::regclass) then
    alter table notifications add constraint notifications_audience_check check (audience in ('all','finance','admin'));
  end if;
end $$;
-- The audience follows from the kind of notice, and that rule lives here so no writer can forget it: a notice saved without
-- an audience (or with "all") gets the one its kind requires. Kinds not listed, and not named finance_* or admin_*, are for everyone.
create or replace function app.notification_audience_for(p_kind text) returns text language sql immutable as $$
  select case
    when p_kind in ('unreconciled') or p_kind like 'finance\_%' or p_kind like 'money\_%' then 'finance'
    when p_kind in ('backup_overdue','job_failed') or p_kind like 'admin\_%' then 'admin'
    else 'all' end
$$;
create or replace function app.notification_set_audience() returns trigger language plpgsql as $$
begin
  if new.audience is null or new.audience = 'all' then new.audience := app.notification_audience_for(new.kind); end if;
  return new;
end $$;
drop trigger if exists notifications_audience_default on notifications;
create trigger notifications_audience_default before insert or update of kind, audience on notifications
  for each row execute function app.notification_set_audience();
update notifications set audience = app.notification_audience_for(kind) where audience = 'all' and app.notification_audience_for(kind) <> 'all';

drop policy if exists notifications_read on notifications;
create policy notifications_read on notifications for select to authenticated
  using (app.is_active() and (audience = 'all' or (audience = 'finance' and app.can_fin()) or (audience = 'admin' and app.is_admin())));
-- People who may read every audience (an owner or partner who is also cleared for financials) get a rule that does not
-- depend on the row. It changes nothing about who sees what; it lets the complete data export tell, without reading a row,
-- that this person's copy of the table is whole.
drop policy if exists notifications_read_everything on notifications;
create policy notifications_read_everything on notifications for select to authenticated using (app.is_admin() and app.can_fin());
-- The write policies from 0002 are permissive, so a restrictive policy is what actually stops a floor account
-- from marking, changing, removing or creating a notice it is not allowed to read.
drop policy if exists notifications_audience on notifications;
create policy notifications_audience on notifications as restrictive for all to authenticated
  using (audience = 'all' or (audience = 'finance' and app.can_fin()) or (audience = 'admin' and app.is_admin()))
  with check (audience = 'all' or (audience = 'finance' and app.can_fin()) or (audience = 'admin' and app.is_admin()));

-- ---------------------------------------------------------------------------------------------------------
-- 2. One row per business day, so Home can say whether the to-do pile is getting smaller.
--    State measures (everything except items_added and items_sold) are only ever written on the day itself:
--    they cannot be reconstructed afterwards, so past days keep them null rather than guessed.
--    taken_at is null for rows that only hold the two measures derived from timestamps.
-- ---------------------------------------------------------------------------------------------------------
create table if not exists daily_snapshots (
  day date primary key,                 -- calendar day in the business time zone (app.tz())
  units_on_hand integer,
  no_shelf integer,
  no_photos integer,
  no_product integer,
  unlisted_ready integer,
  listed integer,
  orders_open integer,
  open_tasks integer,
  items_added integer,
  items_sold integer,
  backlog_units integer,                -- distinct pieces that still need something (definition in app.backlog_counts)
  extras jsonb not null default '{}',   -- never holds money
  taken_at timestamptz
);
alter table daily_snapshots enable row level security;
drop policy if exists daily_snapshots_read on daily_snapshots;
create policy daily_snapshots_read on daily_snapshots for select to authenticated using (app.is_active());
-- No write policy on purpose: rows are written only by app.take_snapshot / app.backfill_snapshots below.
revoke all on daily_snapshots from anon, authenticated;
grant select on daily_snapshots to authenticated;

-- The one financial measure of the day (how many pieces on hand had no cost) lives in its own table, so that
-- everyone may read the snapshot row itself (the data export reads whole tables) while only people cleared for
-- financials can read this. Same day key; written by app.take_snapshot only.
alter table daily_snapshots drop column if exists cost_unknown_units;
create table if not exists daily_snapshot_costs (
  day date primary key,
  cost_unknown_units integer not null
);
alter table daily_snapshot_costs enable row level security;
drop policy if exists daily_snapshot_costs_read on daily_snapshot_costs;
create policy daily_snapshot_costs_read on daily_snapshot_costs for select to authenticated using (app.can_fin());
revoke all on daily_snapshot_costs from anon, authenticated;
grant select on daily_snapshot_costs to authenticated;

-- What each scheduled job step did. Read by the owner and partners; written by the jobs.
create table if not exists job_runs (
  id bigint generated by default as identity primary key,   -- "by default" so a restore can put the original ids back
  run_id uuid not null,
  job text not null,
  step text not null,
  ok boolean not null,
  ms integer not null default 0,
  error text,
  detail jsonb,
  ran_at timestamptz not null default now()
);
do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'job_runs' and column_name = 'id' and identity_generation = 'ALWAYS') then
    alter table job_runs alter column id set generated by default;
  end if;
end $$;
create index if not exists job_runs_recent_idx on job_runs (ran_at desc);
create index if not exists job_runs_step_idx on job_runs (job, step, ran_at desc);
alter table job_runs enable row level security;
drop policy if exists job_runs_read on job_runs;
create policy job_runs_read on job_runs for select to authenticated using (app.is_admin());
revoke all on job_runs from anon, authenticated;
grant select on job_runs to authenticated;

-- ---------------------------------------------------------------------------------------------------------
-- 3. The backlog measures, in one place. Runs with the caller's own rights (row level security applies),
--    and holds no money. "On hand" is the same list reports.inventorySnapshot uses.
--      no_photos      not listed yet and no photo of its own, unless its product shares photos and has some
--      unlisted_ready not listed yet and has photos (its own or shared)
--      backlog_units  each piece counted once if it is not listed yet, or has no shelf, or has no product
-- ---------------------------------------------------------------------------------------------------------
create or replace function app.backlog_counts() returns jsonb language sql stable set search_path = public, app as $$
  select jsonb_build_object(
    'units_on_hand', count(*),
    'no_shelf', count(*) filter (where x.location_id is null),
    'no_photos', count(*) filter (where x.unlisted and not x.has_photo),
    'no_product', count(*) filter (where x.product_id is null),
    'unlisted_ready', count(*) filter (where x.unlisted and x.has_photo),
    'listed', count(*) filter (where x.status = 'listed'),
    'backlog_units', count(*) filter (where x.unlisted or x.location_id is null or x.product_id is null),
    'orders_open', (select count(*) from orders o where o.status in ('awaiting_fulfillment','picked','packed')),
    'open_tasks', (select count(*) from tasks t where t.status = 'open'))
  from (
    select i.status, i.location_id, i.product_id,
           i.status in ('in_stock','processing','returned') as unlisted,
           (exists (select 1 from photos ph where ph.item_id = i.id)
             or (coalesce(p.shared_photos_ok, false) and exists (select 1 from photos ph where ph.product_id = i.product_id))) as has_photo
    from items i left join products p on p.id = i.product_id
    where i.status in ('in_stock','processing','listed','reserved','returned')) x
$$;

-- Items added and sold per past day: the only history that can be rebuilt exactly, because it comes straight
-- from each item's own timestamps (as they are recorded now). Never touches the state measures.
create or replace function app.backfill_snapshots(p_days integer default 400) returns integer
language plpgsql security definer set search_path = public, app as $$
declare z text := app.tz(); t date := app.today(); n integer; first_day date;
begin
  if app.uid() is not null and not app.is_active() then raise exception 'not allowed' using errcode = '42501'; end if;
  select min((coalesce(received_at, created_at) at time zone z)::date) into first_day from items where status not in ('reserved_label','removed');
  if first_day is null then return 0; end if;
  first_day := greatest(first_day, t - least(greatest(coalesce(p_days, 400), 1), 1100));
  if first_day > t - 1 then return 0; end if;
  with days as (select g::date as day from generate_series(first_day::timestamp, (t - 1)::timestamp, interval '1 day') g),
  a as (select (coalesce(received_at, created_at) at time zone z)::date as day, count(*)::int as n from items
        where status not in ('reserved_label','removed') and coalesce(received_at, created_at) >= (first_day::timestamp at time zone z) group by 1),
  s as (select (sold_at at time zone z)::date as day, count(*)::int as n from items
        where status in ('sold','shipped') and sold_at >= (first_day::timestamp at time zone z) group by 1),
  w as (insert into daily_snapshots (day, items_added, items_sold)
        select d.day, coalesce(a.n, 0), coalesce(s.n, 0) from days d left join a on a.day = d.day left join s on s.day = d.day
        on conflict (day) do update set items_added = excluded.items_added, items_sold = excluded.items_sold
        where daily_snapshots.items_added is distinct from excluded.items_added or daily_snapshots.items_sold is distinct from excluded.items_sold
        returning 1)
  select count(*) into n from w;
  return n;
end $$;

-- Take (or refresh) the snapshot for a day. Returns true when a row was written.
--   today      measures everything as it stands right now. A signed-in person may do this once a day
--              (the first visit to Home); the scheduled job may refresh it.
--   a past day only the two exact measures (items added, items sold). Scheduled job only.
--   the future refused.
create or replace function app.take_snapshot(p_day date default null) returns boolean
language plpgsql security definer set search_path = public, app as $$
declare z text := app.tz(); t date := app.today(); d date := coalesce(p_day, app.today());
        c jsonb; cu integer; added integer; sold integer; as_user boolean := app.uid() is not null;
begin
  if as_user then
    if not app.is_active() then raise exception 'not allowed' using errcode = '42501'; end if;
    if d <> t then raise exception 'A snapshot can only be taken for today.' using errcode = '22023'; end if;
    if exists (select 1 from daily_snapshots where day = d and taken_at is not null) then return false; end if;
  end if;
  if d > t then raise exception 'A snapshot cannot be taken for a day that has not happened yet.' using errcode = '22023'; end if;

  select count(*)::int into added from items
    where status not in ('reserved_label','removed')
      and coalesce(received_at, created_at) >= (d::timestamp at time zone z) and coalesce(received_at, created_at) < ((d + 1)::timestamp at time zone z);
  select count(*)::int into sold from items
    where status in ('sold','shipped') and sold_at >= (d::timestamp at time zone z) and sold_at < ((d + 1)::timestamp at time zone z);

  if d < t then
    insert into daily_snapshots (day, items_added, items_sold) values (d, added, sold)
    on conflict (day) do update set items_added = excluded.items_added, items_sold = excluded.items_sold;
    return true;
  end if;

  c := app.backlog_counts();
  select count(*)::int into cu from items i join item_costs k on k.item_id = i.id
    where i.status in ('in_stock','processing','listed','reserved','returned') and k.cost_status = 'unknown';
  insert into daily_snapshots (day, units_on_hand, no_shelf, no_photos, no_product, unlisted_ready, listed, orders_open, open_tasks,
                               items_added, items_sold, backlog_units, extras, taken_at)
  values (d, (c->>'units_on_hand')::int, (c->>'no_shelf')::int, (c->>'no_photos')::int, (c->>'no_product')::int, (c->>'unlisted_ready')::int, (c->>'listed')::int,
          (c->>'orders_open')::int, (c->>'open_tasks')::int, added, sold, (c->>'backlog_units')::int, jsonb_build_object('tz', z), now())
  on conflict (day) do update set
    units_on_hand = excluded.units_on_hand, no_shelf = excluded.no_shelf, no_photos = excluded.no_photos, no_product = excluded.no_product,
    unlisted_ready = excluded.unlisted_ready, listed = excluded.listed, orders_open = excluded.orders_open,
    open_tasks = excluded.open_tasks, items_added = excluded.items_added, items_sold = excluded.items_sold, backlog_units = excluded.backlog_units,
    extras = daily_snapshots.extras || excluded.extras, taken_at = excluded.taken_at;
  insert into daily_snapshot_costs (day, cost_unknown_units) values (d, cu)
  on conflict (day) do update set cost_unknown_units = excluded.cost_unknown_units;
  -- keep the recent past exact too (yesterday's "added" and "sold" were only part of a day when its own snapshot was taken)
  perform app.backfill_snapshots(case when as_user then 35 else 400 end);
  return true;
end $$;

drop function if exists app.snapshot_cost_unknown(date);

-- ---------------------------------------------------------------------------------------------------------
-- 4. Inventory search, second version: the same matching as app.inv_search_ids (0110), plus
--      - a total for the whole result, counted in the database (never the length of one page)
--      - "place" and "needs" filters, so every count on Home opens exactly the list it counted.
--    p: { words, statuses, location, variant, no_photos, no_shelf, cost_unknown,
--         place: shelf | noshelf | station,  needs: photos | product | listing | backlog,  before, limit }
--    Same safety model as 0110: the caller is checked once, only ids and counts come back, cost questions are
--    answered only for people cleared for financials.
-- ---------------------------------------------------------------------------------------------------------
create or replace function app.inv_filter_sql(p jsonb) returns text
language plpgsql stable security definer set search_path = public, app as $$
declare
  cap constant int := 400;
  on_hand constant text := '''in_stock'',''processing'',''listed'',''reserved'',''sold'',''returned''';
  free constant text := '''in_stock'',''processing'',''listed'',''returned''';
  ours constant text := '''in_stock'',''processing'',''listed'',''reserved'',''returned''';
  unlisted constant text := '''in_stock'',''processing'',''returned''';
  has_photo constant text := '(exists (select 1 from photos ph where ph.item_id = i.id) or (coalesce(p.shared_photos_ok, false) and exists (select 1 from photos ph where ph.product_id = i.product_id)))';
  w text; t text; lk text; is_long boolean; ors text[]; ids uuid[]; n int;
  conds text := 'true';
  statuses text[];
begin
  if not app.is_active() then raise exception 'not allowed' using errcode = '42501'; end if;

  for w in select jsonb_array_elements_text(case when jsonb_typeof(p->'words') = 'array' then p->'words' else '[]'::jsonb end) limit 6 loop
    t := lower(left(btrim(w), 60));
    continue when t = '';
    if t ~ '^itm-?\d{1,12}$' then conds := conds || format(' and i.item_seq = %s', regexp_replace(t, '\D', '', 'g')::bigint); continue; end if;
    if t ~ '^prd-?\d{1,12}$' then conds := conds || format(' and i.product_id = (select pp.id from products pp where pp.product_seq = %s)', regexp_replace(t, '\D', '', 'g')::bigint); continue; end if;
    if t ~ '^lot-?\d{1,12}$' then conds := conds || format(' and i.lot_id = (select pl.id from purchase_lots pl where pl.lot_seq = %s)', regexp_replace(t, '\D', '', 'g')::bigint); continue; end if;

    lk := '%' || replace(replace(replace(t, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    is_long := length(t) >= 3;
    ors := '{}';
    if t ~ '^\d{1,12}$' then ors := array_append(ors, format('i.item_seq = %s', t::bigint)); end if;

    if is_long then
      select array_agg(x.id) into ids from (
        select pr.id from products pr
        where (coalesce(pr.brand,'') || ' ' || pr.name || ' ' || coalesce(pr.model,'') || ' ' || coalesce(pr.category,'')) ilike lk
           or (t ~ '^(\d{8}|\d{12,14})$' and pr.upc = t)
        limit cap + 1) x;
    else
      select array_agg(x.id) into ids from (select pr.id from products pr where lower(pr.brand) = t or lower(pr.model) = t limit cap + 1) x;
    end if;
    n := coalesce(array_length(ids, 1), 0);
    if n > cap then
      ors := array_append(ors, case when is_long
        then format('(coalesce(p.brand,'''') || '' '' || p.name || '' '' || coalesce(p.model,'''') || '' '' || coalesce(p.category,'''')) ilike %L', lk)
        else format('(lower(p.brand) = %L or lower(p.model) = %L)', t, t) end);
    elsif n > 0 then
      ors := array_append(ors, format('i.product_id = any(%L::uuid[])', ids));
    end if;

    if is_long then
      select array_agg(x.id) into ids from (
        select va.id from variants va
        where lower(va.size) = t or (va.color || ' ' || va.pattern || ' ' || va.material || ' ' || va.style) ilike lk
        limit cap + 1) x;
    else
      select array_agg(x.id) into ids from (select va.id from variants va where lower(va.size) = t or lower(va.color) = t limit cap + 1) x;
    end if;
    n := coalesce(array_length(ids, 1), 0);
    if n > cap then
      ors := array_append(ors, case when is_long
        then format('(lower(v.size) = %L or (v.color || '' '' || v.pattern || '' '' || v.material || '' '' || v.style) ilike %L)', t, lk)
        else format('(lower(v.size) = %L or lower(v.color) = %L)', t, t) end);
    elsif n > 0 then
      ors := array_append(ors, format('i.variant_id = any(%L::uuid[])', ids));
    end if;

    if is_long then ors := array_append(ors, format('(i.quick_name is not null and i.quick_name ilike %L)', lk)); end if;
    ors := array_append(ors, format('(i.quick_attrs <> ''{}'' and lower(i.quick_attrs->>''size'') = %L)', t));
    conds := conds || ' and (' || array_to_string(ors, ' or ') || ')';
  end loop;

  if jsonb_typeof(p->'statuses') = 'array' then
    statuses := array(select jsonb_array_elements_text(p->'statuses'));
    conds := conds || format(' and i.status = any(%L::text[])', statuses);
  else
    conds := conds || ' and i.status <> ''reserved_label''';
  end if;
  if nullif(p->>'location', '') is not null then conds := conds || format(' and i.location_id = %L::uuid', p->>'location'); end if;
  if nullif(p->>'variant', '') is not null then conds := conds || format(' and i.variant_id = %L::uuid', p->>'variant'); end if;
  if coalesce((p->>'no_shelf')::boolean, false) then conds := conds || ' and i.location_id is null and i.status in (' || on_hand || ')'; end if;
  if coalesce((p->>'no_photos')::boolean, false) then conds := conds || ' and not exists (select 1 from photos ph where ph.item_id = i.id)'; end if;
  if coalesce((p->>'cost_unknown')::boolean, false) and app.can_fin() then
    conds := conds || ' and exists (select 1 from item_costs c where c.item_id = i.id and c.cost_status = ''unknown'')';
  end if;

  -- where it physically is, for pieces that are ours and not spoken for
  case p->>'place'
    when 'shelf' then conds := conds || ' and i.status in (' || free || ') and exists (select 1 from locations lo where lo.id = i.location_id and lo.kind <> ''station'')';
    when 'noshelf' then conds := conds || ' and i.status in (' || free || ') and i.location_id is null';
    when 'station' then conds := conds || ' and i.status in (' || free || ') and exists (select 1 from locations lo where lo.id = i.location_id and lo.kind = ''station'')';
    else null;
  end case;
  -- what it still needs (the same rules as app.backlog_counts)
  case p->>'needs'
    when 'photos' then conds := conds || ' and i.status in (' || unlisted || ') and not ' || has_photo;
    when 'listing' then conds := conds || ' and i.status in (' || unlisted || ') and ' || has_photo;
    when 'product' then conds := conds || ' and i.status in (' || ours || ') and i.product_id is null';
    when 'backlog' then conds := conds || ' and i.status in (' || ours || ') and (i.status in (' || unlisted || ') or i.location_id is null or i.product_id is null)';
    else null;
  end case;
  return conds;
end $$;

create or replace function app.inv_search_page(p jsonb) returns table (id uuid, item_seq bigint)
language plpgsql stable security definer set search_path = public, app as $$
declare
  lim int := least(greatest(coalesce((p->>'limit')::int, 48), 1), 201);
  conds text := app.inv_filter_sql(p);
begin
  if nullif(p->>'before', '') is not null then conds := conds || format(' and i.item_seq < %s', (p->>'before')::bigint); end if;
  return query execute
    'select i.id, i.item_seq from items i left join products p on p.id = i.product_id left join variants v on v.id = i.variant_id where '
    || conds || format(' order by i.item_seq desc limit %s', lim);
end $$;

-- The size of the whole result, whatever page is on screen.
create or replace function app.inv_search_total(p jsonb) returns bigint
language plpgsql stable security definer set search_path = public, app as $$
declare n bigint;
begin
  execute 'select count(*) from items i left join products p on p.id = i.product_id left join variants v on v.id = i.variant_id where ' || app.inv_filter_sql(p) into n;
  return n;
end $$;

revoke execute on function app.backlog_counts(), app.backfill_snapshots(integer), app.take_snapshot(date),
  app.inv_filter_sql(jsonb), app.inv_search_page(jsonb), app.inv_search_total(jsonb) from public, anon;
grant execute on function app.backlog_counts(), app.backfill_snapshots(integer), app.take_snapshot(date),
  app.inv_filter_sql(jsonb), app.inv_search_page(jsonb), app.inv_search_total(jsonb) to authenticated;
