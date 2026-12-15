-- Floor wave 2: intake batches, label print tracking, label rolls, natural bin order, count drafts,
-- and two narrow permissions (reporting an item missing, undoing a just-saved item).
-- Additive only. Safe to run more than once. Nothing here reads or exposes cost.

-- ---------- intake batches ----------
-- One row for every "batch of the same thing" added on the Add screen and for every roll of preprinted
-- numbered labels. Items point at their batch, so "print this batch" never depends on item number ranges.
create sequence if not exists intake_batch_seq;
create table if not exists intake_batches (
  id uuid primary key default gen_random_uuid(),
  batch_seq bigint not null unique default nextval('intake_batch_seq'),
  batch_code text generated always as (app.fmt_code('BAT', batch_seq)) stored unique,
  kind text not null default 'intake' check (kind in ('intake','label_roll')),
  product_id uuid references products(id),
  lot_id uuid references purchase_lots(id),
  created_by uuid,
  created_at timestamptz not null default now(),
  item_count integer not null default 0 check (item_count >= 0),
  note text
);
alter table items add column if not exists intake_batch_id uuid references intake_batches(id);
-- first time a label for this item was confirmed as printed; null = not printed yet
alter table items add column if not exists label_printed_at timestamptz;
-- set when an unused preprinted label is thrown away (damaged, lost). The number is never given out again.
alter table items add column if not exists label_void_reason text;
create index if not exists items_intake_batch_idx on items (intake_batch_id, item_seq) where intake_batch_id is not null;
create index if not exists items_label_unprinted_idx on items (item_seq) where label_printed_at is null;
create index if not exists items_inventoried_at_idx on items ((coalesce(received_at, created_at)));

-- ---------- print jobs and print history ----------
-- A job is the exact list of labels offered as a PDF. Nothing counts as printed until a person confirms it.
create table if not exists label_jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('item','hangtag','location','lot','show')),
  format text not null,
  symbology text not null default 'code128',
  item_ids uuid[] not null default '{}',
  location_ids uuid[] not null default '{}',
  lot_ids uuid[] not null default '{}',
  copies integer not null default 1 check (copies between 1 and 100),
  show_id uuid references shows(id) on delete set null,
  batch_id uuid references intake_batches(id),
  label_count integer not null default 0,
  source text,
  reprint boolean not null default false,
  reason text check (reason in ('damaged','lost','wrong_size','other')),
  status text not null default 'ready' check (status in ('ready','printed','not_printed')),
  created_by uuid,
  created_at timestamptz not null default now(),
  confirmed_by uuid,
  confirmed_at timestamptz
);
create index if not exists label_jobs_recent_idx on label_jobs (created_at desc);

create table if not exists label_prints (
  id bigint generated always as identity primary key,
  job_id uuid references label_jobs(id) on delete set null,
  item_id uuid references items(id),
  location_id uuid references locations(id),
  lot_id uuid references purchase_lots(id),
  kind text not null check (kind in ('item','hangtag','location','lot','show')),
  format text not null,
  printed_at timestamptz not null default now(),
  printed_by uuid,
  reprint boolean not null default false,
  reason text check (reason in ('damaged','lost','wrong_size','other')),
  check (item_id is not null or location_id is not null or lot_id is not null)
);
create index if not exists label_prints_item_idx on label_prints (item_id, printed_at desc) where item_id is not null;
create index if not exists label_prints_location_idx on label_prints (location_id, printed_at desc) where location_id is not null;

alter table intake_batches enable row level security;
alter table label_jobs enable row level security;
alter table label_prints enable row level security;

drop policy if exists intake_batches_read on intake_batches;
drop policy if exists intake_batches_ins on intake_batches;
drop policy if exists intake_batches_upd on intake_batches;
drop policy if exists intake_batches_del on intake_batches;
create policy intake_batches_read on intake_batches for select to authenticated using (app.is_active());
create policy intake_batches_ins on intake_batches for insert to authenticated with check (app.has_role('owner','partner','inventory_assistant'));
create policy intake_batches_upd on intake_batches for update to authenticated using (app.has_role('owner','partner','inventory_assistant')) with check (app.has_role('owner','partner','inventory_assistant'));
create policy intake_batches_del on intake_batches for delete to authenticated using (app.is_admin());

drop policy if exists label_jobs_read on label_jobs;
drop policy if exists label_jobs_ins on label_jobs;
drop policy if exists label_jobs_upd on label_jobs;
drop policy if exists label_jobs_del on label_jobs;
create policy label_jobs_read on label_jobs for select to authenticated using (app.is_active());
create policy label_jobs_ins on label_jobs for insert to authenticated with check (app.has_role('owner','partner','inventory_assistant','photographer','fulfillment_assistant'));
create policy label_jobs_upd on label_jobs for update to authenticated using (app.has_role('owner','partner','inventory_assistant','photographer','fulfillment_assistant')) with check (app.has_role('owner','partner','inventory_assistant','photographer','fulfillment_assistant'));
create policy label_jobs_del on label_jobs for delete to authenticated using (app.is_admin());

drop policy if exists label_prints_read on label_prints;
drop policy if exists label_prints_ins on label_prints;
drop policy if exists label_prints_del on label_prints;
create policy label_prints_read on label_prints for select to authenticated using (app.is_active());
create policy label_prints_ins on label_prints for insert to authenticated with check (app.has_role('owner','partner','inventory_assistant','photographer','fulfillment_assistant'));
create policy label_prints_del on label_prints for delete to authenticated using (app.is_admin());

grant select, insert, update, delete on intake_batches, label_jobs, label_prints to authenticated;
grant usage, select on sequence intake_batch_seq to authenticated;
grant usage, select on all sequences in schema public to authenticated;
revoke all on intake_batches, label_jobs, label_prints from anon;
revoke all on sequence intake_batch_seq from anon;

-- ---------- natural order for shelf and bin codes ----------
-- A-2 sorts before A-10: every run of digits is padded to ten places. Always compare with collate "C":
--   order by app.natural_key(code) collate "C"
create or replace function app.natural_key(code text) returns text language sql immutable parallel safe as $$
  select regexp_replace(regexp_replace(upper(coalesce(code, '')), '(\d+)', '0000000000\1', 'g'), '0*(\d{10})', '\1', 'g')
$$;
create index if not exists locations_natural_idx on locations ((app.natural_key(code)) collate "C");

-- ---------- counting a bin: people who pick, pack and photograph can count too ----------
drop policy if exists inventory_audits_ins_floor on inventory_audits;
drop policy if exists inventory_audits_upd_floor on inventory_audits;
create policy inventory_audits_ins_floor on inventory_audits for insert to authenticated with check (app.has_role('photographer','fulfillment_assistant'));
create policy inventory_audits_upd_floor on inventory_audits for update to authenticated using (app.has_role('photographer','fulfillment_assistant')) with check (app.has_role('photographer','fulfillment_assistant'));
create index if not exists inventory_audits_open_idx on inventory_audits (started_by, started_at desc) where finished_at is null;

-- ---------- report an item missing (every floor role, nothing else) ----------
-- Marks one on-hand item missing, raises one "find it" to-do and one heads-up. Returns false when the item
-- is not on hand (already missing, shipped and so on), so calling it twice is harmless.
create or replace function app.report_missing(p_item uuid, p_location text default null) returns boolean
language plpgsql security definer set search_path = public, app as $$
declare v_code text; v_status text; v_where text; v_sold boolean;
begin
  if not app.has_role('owner','partner','inventory_assistant','photographer','fulfillment_assistant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select item_code, status into v_code, v_status from items where id = p_item for update;
  if not found or v_status not in ('in_stock','processing','listed','reserved','returned','sold') then return false; end if;
  update items set status = 'missing' where id = p_item;
  v_sold := v_status = 'sold';
  v_where := case when nullif(btrim(coalesce(p_location, '')), '') is not null then ' It was last recorded in ' || left(btrim(p_location), 40) || '.' else '' end;
  insert into tasks (kind, title, detail, urgency, item_id)
    select 'missing_item', 'Find ' || v_code,
           'It wasn''t there during a shelf count.' || v_where || case when v_sold then ' It is sold and waiting to ship.' else '' end,
           case when v_sold then 'urgent' else 'normal' end, p_item
    where not exists (select 1 from tasks where kind = 'missing_item' and status = 'open' and item_id = p_item);
  insert into notifications (kind, title, body, link, dedupe_key)
    values ('missing_inventory', v_code || ' is missing', 'It wasn''t found during a shelf count.' || v_where,
            '/inventory/' || v_code, 'missing:' || p_item::text || ':' || app.today()::text)
    on conflict (dedupe_key) do nothing;
  return true;
end $$;

-- ---------- undo the item you just saved ----------
-- Only for the person who saved it, only within 15 minutes, and only while nothing else has happened to it.
-- A preprinted label goes back to "not used yet". A freshly made number is retired (numbers are never reused).
-- Photos taken for it in that window are removed; their storage paths are returned so the app can delete the files.
create or replace function app.undo_intake(p_item uuid) returns jsonb
language plpgsql security definer set search_path = public, app as $$
declare it items%rowtype; v_activated boolean; v_paths text[]; v_win constant interval := interval '15 minutes';
begin
  if not app.has_role('owner','partner','inventory_assistant') then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into it from items where id = p_item for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if it.status not in ('in_stock','processing') then return jsonb_build_object('ok', false, 'reason', 'changed'); end if;
  if exists (select 1 from sales where item_id = p_item) or exists (select 1 from listings where item_id = p_item)
     or exists (select 1 from show_items where item_id = p_item) then
    return jsonb_build_object('ok', false, 'reason', 'in_use');
  end if;
  v_activated := exists (
    select 1 from audit_log a
    where a.entity = 'items' and a.entity_id = p_item::text and a.action = 'status'
      and a.before ->> 'status' = 'reserved_label' and a.user_id = app.uid() and a.at > now() - v_win);
  if not v_activated and not (it.created_by = app.uid() and it.created_at > now() - v_win) then
    return jsonb_build_object('ok', false, 'reason', 'too_late');
  end if;
  with gone as (delete from photos where item_id = p_item returning storage_path)
  select coalesce(array_agg(storage_path), '{}') into v_paths from gone;
  delete from ai_suggestions where item_id = p_item;
  perform set_config('app.move_reason', 'undo', true);
  if v_activated then
    update items set status = 'reserved_label', received_at = null, quick_name = null, quick_attrs = '{}', condition = null, defects = null,
                     notes = null, measurements = '{}', product_id = null, variant_id = null, lot_id = null, location_id = null
    where id = p_item;
  else
    update items set status = 'removed', location_id = null, notes = 'Added by mistake and undone right away.' where id = p_item;
  end if;
  perform set_config('app.move_reason', '', true);
  if it.lot_id is not null then
    update purchase_lots set qty_received = (select count(*) from items where lot_id = it.lot_id and status not in ('reserved_label','removed')) where id = it.lot_id;
  end if;
  return jsonb_build_object('ok', true, 'mode', case when v_activated then 'label_released' else 'number_retired' end,
                            'item_code', it.item_code, 'photo_paths', to_jsonb(v_paths));
end $$;

revoke execute on function app.natural_key(text), app.report_missing(uuid, text), app.undo_intake(uuid) from public, anon;
grant execute on function app.natural_key(text), app.report_missing(uuid, text), app.undo_intake(uuid) to authenticated;
