-- Inventory module: search indexes and the quick details captured while getting organized.
-- Additive only. Safe to run more than once.

create extension if not exists pg_trgm;

-- Basic identifying details captured before a product record exists (brand, category, size as tapped in recovery mode).
-- The readable version is also written into items.quick_name so one search box finds it.
alter table items add column if not exists quick_attrs jsonb not null default '{}';

-- One search box: "contains" matching that stays fast with hundreds of thousands of items.
create index if not exists products_trgm_idx on products using gin (
  (coalesce(brand,'') || ' ' || name || ' ' || coalesce(model,'') || ' ' || coalesce(category,'')) gin_trgm_ops);
create index if not exists items_quick_name_trgm_idx on items using gin (quick_name gin_trgm_ops) where quick_name is not null;
create index if not exists variants_size_lower_idx on variants (lower(size));
create index if not exists variants_color_trgm_idx on variants using gin ((color || ' ' || pattern || ' ' || material || ' ' || style) gin_trgm_ops);
create index if not exists products_brand_lower_idx on products (lower(brand));

-- Filter chips, newest first.
create index if not exists items_status_seq_idx on items (status, item_seq desc);
create index if not exists items_location_seq_idx on items (location_id, item_seq desc);
create index if not exists items_no_location_idx on items (item_seq desc) where location_id is null;
create index if not exists items_product_variant_status_idx on items (product_id, variant_id, status);
create index if not exists listings_active_item_idx on listings (item_id) where status = 'active';
create index if not exists variants_color_lower_idx on variants (lower(color));
create index if not exists items_quick_size_idx on items (lower(quick_attrs->>'size')) where quick_attrs <> '{}';

-- ---------------------------------------------------------------------------------------------------------
-- Fast search and progress counts.
--
-- Why these are functions: the row level security policies call app.is_active() once for every row a query
-- looks at, and "contains" matching is not allowed to use an index underneath a policy. With a few hundred
-- thousand items that turns one search into seconds. These functions check the caller once, then do the
-- matching with the indexes above. They hand back only item ids and counts that every active team member is
-- already allowed to see; the pages then read the rows themselves under the normal policies.
-- Anything about cost is answered only for people cleared for financials (app.can_fin()).
-- ---------------------------------------------------------------------------------------------------------

-- p: { words: text[], statuses: text[]|null, location: uuid|null, variant: uuid|null,
--      no_photos: bool, no_shelf: bool, cost_unknown: bool, before: bigint|null, limit: int }
create or replace function app.inv_search_ids(p jsonb) returns table (id uuid, item_seq bigint)
language plpgsql stable security definer set search_path = public, app as $$
declare
  cap constant int := 400;
  on_hand constant text := '''in_stock'',''processing'',''listed'',''reserved'',''sold'',''returned''';
  w text; t text; lk text; is_long boolean; ors text[]; ids uuid[]; n int;
  conds text := 'true';
  lim int := least(greatest(coalesce((p->>'limit')::int, 48), 1), 201);
  statuses text[];
begin
  if not app.is_active() then raise exception 'not allowed' using errcode = '42501'; end if;

  for w in select jsonb_array_elements_text(coalesce(p->'words', '[]'::jsonb)) limit 6 loop
    t := lower(left(btrim(w), 60));
    continue when t = '';
    if t ~ '^itm-?\d{1,12}$' then conds := conds || format(' and i.item_seq = %s', regexp_replace(t, '\D', '', 'g')::bigint); continue; end if;
    if t ~ '^prd-?\d{1,12}$' then conds := conds || format(' and i.product_id = (select pp.id from products pp where pp.product_seq = %s)', regexp_replace(t, '\D', '', 'g')::bigint); continue; end if;
    if t ~ '^lot-?\d{1,12}$' then conds := conds || format(' and i.lot_id = (select pl.id from purchase_lots pl where pl.lot_seq = %s)', regexp_replace(t, '\D', '', 'g')::bigint); continue; end if;

    lk := '%' || replace(replace(replace(t, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    is_long := length(t) >= 3;
    ors := '{}';
    if t ~ '^\d{1,12}$' then ors := array_append(ors, format('i.item_seq = %s', t::bigint)); end if;

    -- brand, product name, model, category, or an exact barcode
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
      -- a very common word: filtering the joined product is quicker than a huge list, because matches turn up right away
      ors := array_append(ors, case when is_long
        then format('(coalesce(p.brand,'''') || '' '' || p.name || '' '' || coalesce(p.model,'''') || '' '' || coalesce(p.category,'''')) ilike %L', lk)
        else format('(lower(p.brand) = %L or lower(p.model) = %L)', t, t) end);
    elsif n > 0 then
      ors := array_append(ors, format('i.product_id = any(%L::uuid[])', ids));
    end if;

    -- size (exact), or color, pattern, material, style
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

    -- items that only have a quick name so far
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
  if nullif(p->>'before', '') is not null then conds := conds || format(' and i.item_seq < %s', (p->>'before')::bigint); end if;

  return query execute
    'select i.id, i.item_seq from items i left join products p on p.id = i.product_id left join variants v on v.id = i.variant_id where '
    || conds || format(' order by i.item_seq desc limit %s', lim);
end $$;

-- Counts for the Get Organized screen. The two money-related counts are null unless the caller is cleared for financials.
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
  select jsonb_build_object(
    'bins', count(*), 'capacity_total', sum(l.capacity),
    'capacity_used', (select count(*) from items i join locations l2 on l2.id = i.location_id
                      where l2.capacity is not null and not l2.archived and i.status in ('in_stock','processing','listed','reserved','sold','returned')))
  into loc from locations l where not l.archived and l.kind not in ('room','zone');
  if app.can_fin() then
    fin := jsonb_build_object(
      'verified_cost', (select count(*) from item_costs c join items i on i.id = c.item_id where c.cost_status = 'verified' and i.status not in ('reserved_label','removed')),
      'unmatched_receipts', (select count(*) from documents d where d.lot_id is null and d.duplicate_of is null and d.kind in ('receipt','invoice','order_confirmation')));
  end if;
  return r || loc || fin;
end $$;

revoke execute on function app.inv_search_ids(jsonb), app.inv_progress() from public, anon;
grant execute on function app.inv_search_ids(jsonb), app.inv_progress() to authenticated;
