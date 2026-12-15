// Inventory, products, intake, scanning and "Get Organized" logic.
// Every function takes a transaction already running as the signed-in user, so row level security applies.
// No Next.js imports here: tests call these directly.
import type { Tx } from "@/lib/db";
import { classifyScan, fmtCode } from "@/lib/codes";
import { UserError, createBatch, createItems, findLocation, moveItems, resolveScan, setItemCost } from "@/server/core";
import { CONDITION_VALUES, EXTRA_STATUS_FILTERS, MANUAL_STATUSES, NEEDS_FILTERS, PAGE_SIZE, PHOTO_TEMPLATE_VALUES, PLACE_FILTERS, STATUS_GROUPS, allowedStatusChanges, type ManualStatus } from "@/app/(app)/inventory/shared";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Frag = any;

const ON_HAND = ["in_stock", "processing", "listed", "reserved", "sold", "returned"];
const clean = (s: string | null | undefined, max = 500): string | null => {
  const v = (s ?? "").trim().replace(/\s+/g, " ");
  return v ? v.slice(0, max) : null;
};
const cleanLong = (s: string | null | undefined, max = 5000): string | null => {
  const v = (s ?? "").trim();
  return v ? v.slice(0, max) : null;
};
const likeEsc = (s: string) => s.replace(/[\\%_]/g, (m) => "\\" + m);
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** "ITM-000123", "itm123" or just "123" -> "ITM-000123". null when it isn't an item number. */
export function normalizeItemCode(raw: string): string | null {
  let s = (raw ?? "").trim();
  try { s = decodeURIComponent(s); } catch { /* not URL-encoded: use as typed */ }
  s = s.replace(/\s+/g, "");
  if (/^\d{1,12}$/.test(s)) return fmtCode("ITM", Number(s));
  const c = classifyScan(s);
  return c.kind === "item" ? c.value : null;
}

// ---------- who may write ----------
// Row level security is the real gate. These give a clear message instead of a silent "nothing changed".

export async function requireInventoryWrite(tx: Tx) {
  const ok = (await tx`select app.has_role('owner','partner','inventory_assistant') as ok`)[0]?.ok;
  if (!ok) throw new UserError("Your account can look at inventory but can't change it. Ask the owner if you need access.");
}
export async function requireFloorWrite(tx: Tx) {
  const ok = (await tx`select app.has_role('owner','partner','inventory_assistant','photographer','fulfillment_assistant') as ok`)[0]?.ok;
  if (!ok) throw new UserError("Your account can look at inventory but can't move items. Ask the owner if you need access.");
}

// ---------- search ----------

export type ItemCard = {
  id: string; item_code: string; item_seq: number; status: string; condition: string | null;
  display_name: string; brand: string | null; size: string | null; color: string | null;
  product_id: string | null; product_code: string | null; location_code: string | null;
  photo_path: string | null; photo_count: number; age_days: number; sold_at: Date | null;
};
export type ItemFilters = {
  q?: string | null; status?: string | null; locationId?: string | null; variantId?: string | null;
  noPhotos?: boolean; noShelf?: boolean; costUnknown?: boolean;
  /** where it physically is: shelf | noshelf | station (see PLACE_FILTERS) */
  place?: string | null;
  /** what it still needs: photos | product | listing | backlog (see NEEDS_FILTERS) */
  needs?: string | null;
  /** keyset pagination: only items with a number below this one */
  before?: number | null; limit?: number;
};

const CARD_COLUMNS = (tx: Tx): Frag => tx`
  i.id, i.item_code, i.item_seq, i.status, i.condition, i.sold_at,
  coalesce(p.name, i.quick_name, 'Unidentified item') as display_name,
  coalesce(p.brand, i.quick_attrs->>'brand') as brand,
  coalesce(nullif(v.size,''), i.quick_attrs->>'size') as size, nullif(v.color,'') as color,
  i.product_id, p.product_code, l.code as location_code,
  (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as photo_path,
  (select count(*)::int from photos ph where ph.item_id = i.id) as photo_count,
  app.age_days(i.received_at, i.created_at) as age_days`;

/**
 * Search and filter items, newest first, one page at a time. Never loads everything.
 * The matching runs in the database (app.inv_search_page and app.inv_search_total in 0270_ops.sql; see 0110_inventory.sql for why),
 * which returns one page of ids and, separately, the size of the whole result; the rows themselves are then read here under the
 * normal row level security. `total` is always the count of everything that matches, never the length of the page.
 * One box matches brand, size, color, product name, model, category, item number ("ITM-000123" or "123"),
 * product number ("PRD-000012"), purchase number, barcode and quick name. Every word typed must match something.
 */
export async function searchItems(tx: Tx, f: ItemFilters, opts: { canFin: boolean; withTotal?: boolean }): Promise<{ items: ItemCard[]; nextBefore: number | null; exact: ItemCard | null; total: number | null }> {
  const limit = Math.min(Math.max(f.limit ?? PAGE_SIZE, 1), 200);
  const words = (f.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6).map((w) => w.slice(0, 60));
  const group = [...STATUS_GROUPS, ...EXTRA_STATUS_FILTERS].find((g) => g.key === f.status);
  const filter = {
    words, statuses: group ? group.statuses : null,
    location: isUuid(f.locationId) ? f.locationId : null, variant: isUuid(f.variantId) ? f.variantId : null,
    no_photos: !!f.noPhotos, no_shelf: !!f.noShelf, cost_unknown: !!f.costUnknown && opts.canFin,
    place: PLACE_FILTERS.some((p) => p.key === f.place) ? f.place : null, needs: NEEDS_FILTERS.some((n) => n.key === f.needs) ? f.needs : null,
  };
  const params = { ...filter, before: f.before && Number.isFinite(f.before) ? Math.floor(f.before) : null, limit: limit + 1 };
  const hits = await tx<{ id: string; item_seq: number }[]>`select id, item_seq from app.inv_search_page(${tx.json(params)})`;
  // the whole result, counted in the database with the same filter (never the page length); skipped only when a caller says it doesn't need it
  const total = opts.withTotal === false ? null : Number((await tx`select app.inv_search_total(${tx.json(filter)}) as n`)[0].n);
  const pageIds = hits.slice(0, limit).map((h) => h.id);
  const cards = (ids: Frag) => tx<ItemCard[]>`
    select ${CARD_COLUMNS(tx)}
    from items i
    left join products p on p.id = i.product_id
    left join variants v on v.id = i.variant_id
    left join locations l on l.id = i.location_id
    where ${ids}
    order by i.item_seq desc`;
  const items = pageIds.length ? [...(await cards(tx`i.id in ${tx(pageIds)}`))] : [];

  // typing an item number should always land on that exact item, whatever the filters say
  let exact: ItemCard | null = null;
  if (words.length === 1 && !f.before) {
    const code = normalizeItemCode(words[0]);
    if (code) exact = (await cards(tx`i.item_code = ${code}`))[0] ?? null;
  }
  return { items, nextBefore: hits.length > limit && items.length ? items[items.length - 1].item_seq : null, exact, total };
}

// ---------- item detail ----------

export type ItemDetail = Awaited<ReturnType<typeof getItemDetail>>;

/** Everything the item screen shows. Money (cost, sales, refunds) is only read when the person is cleared for financials. */
export async function getItemDetail(tx: Tx, rawCode: string, opts: { canFin: boolean }) {
  const code = normalizeItemCode(rawCode);
  if (!code) return null;
  const item = (await tx`
    select i.id, i.item_code, i.item_seq, i.status, i.condition, i.defects, i.measurements, i.quick_name, i.quick_attrs, i.notes,
           i.product_id, i.variant_id, i.lot_id, i.location_id,
           i.received_at, i.processed_at, i.listed_at, i.sold_at, i.last_audited_at, i.created_at,
           p.product_code, p.name as product_name, p.brand, p.model, p.category, p.photo_template,
           v.size, v.color, v.pattern, v.material as variant_material, v.style,
           coalesce(p.name, i.quick_name, 'Unidentified item') as display_name,
           l.code as location_code, l.name as location_name, l.kind as location_kind,
           ll.lot_code, ll.supplier_name, ll.purchase_date,
           app.age_days(i.received_at, i.created_at) as age_days
    from items i
    left join products p on p.id = i.product_id
    left join variants v on v.id = i.variant_id
    left join locations l on l.id = i.location_id
    left join lot_labels ll on ll.id = i.lot_id
    where i.item_code = ${code}`)[0];
  if (!item) return null;

  const photos = await tx<{ id: string; storage_path: string; display_path: string | null; needs_display_copy: boolean; shot_type: string; created_at: Date }[]>`
    select id, storage_path, display_path, needs_display_copy, shot_type, created_at from photos where item_id = ${item.id} order by sort, created_at limit 60`;
  const movements = await tx<{ id: number; from_code: string | null; to_code: string | null; reason: string; moved_at: Date; moved_by_name: string | null }[]>`
    select m.id, lf.code as from_code, lt.code as to_code, m.reason, m.moved_at, nullif(pr.display_name, '') as moved_by_name
    from item_movements m
    left join locations lf on lf.id = m.from_location_id
    left join locations lt on lt.id = m.to_location_id
    left join profiles pr on pr.user_id = m.moved_by
    where m.item_id = ${item.id} order by m.moved_at desc, m.id desc limit 40`;
  const listings = await tx<{ id: string; status: string; title: string | null; price_cents: number | null; channel_name: string | null; published_at: Date | null; external_id: string | null }[]>`
    select ls.id, ls.status, ls.title, ls.price_cents, c.name as channel_name, ls.published_at, ls.external_id
    from listings ls left join channels c on c.id = ls.channel_id
    where ls.item_id = ${item.id} order by ls.created_at desc limit 40`;
  // money-free: is there an order waiting on this item?
  const order = (await tx<{ order_id: string; status: string; ship_by: Date | null; external_order_id: string | null; picked: boolean; packed: boolean }[]>`
    select o.id as order_id, o.status, o.ship_by, o.external_order_id, ol.pick_scanned_at is not null as picked, ol.pack_scanned_at is not null as packed
    from order_lines ol join orders o on o.id = ol.order_id
    where ol.item_id = ${item.id} and ol.status in ('completed','partially_refunded')
    order by o.ordered_at desc limit 1`)[0] ?? null;

  let finance: null | {
    cost: { cost_cents: number | null; cost_status: "verified" | "estimated" | "unknown"; method: string | null };
    sales: { sale_id: string; sold_at: Date; status: string; channel_name: string | null; net_revenue_cents: number; fees_cents: number; shipping_cost_cents: number; cogs_cents: number | null; profit_cents: number | null; fees_estimated: boolean; refunded_cents: number; restocked: boolean }[];
    refunds: { id: string; sale_id: string; refunded_at: Date; amount_cents: number; item_returned: boolean; restocked: boolean; reason: string | null }[];
  } = null;
  if (opts.canFin) {
    const cost = (await tx`select cost_cents, cost_status, method from item_costs where item_id = ${item.id}`)[0] ?? { cost_cents: null, cost_status: "unknown", method: null };
    const sales = await tx`
      select sp.sale_id, sp.sold_at, sp.status, c.name as channel_name, sp.net_revenue_cents, sp.fees_cents, sp.shipping_cost_cents,
             sp.cogs_cents, sp.profit_cents, sp.fees_estimated, sp.refunded_cents, sp.restocked
      from v_sale_profit sp left join channels c on c.id = sp.channel_id
      where sp.item_id = ${item.id} order by sp.sold_at desc`;
    const refunds = await tx`
      select r.id, r.sale_id, r.refunded_at, r.amount_cents, r.item_returned, r.restocked, r.reason
      from refunds r join sales s on s.id = r.sale_id where s.item_id = ${item.id} order by r.refunded_at desc`;
    finance = { cost: cost as never, sales: sales as never, refunds: refunds as never };
  }
  return { item, photos: [...photos], movements: [...movements], listings: [...listings], order, finance };
}

export type ItemEdit = { condition?: string | null; defects?: string | null; notes?: string | null; measurements?: Record<string, string> | null };

export function cleanMeasurements(m: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m ?? {}).slice(0, 30)) {
    const key = clean(k, 40), val = clean(v == null ? "" : String(v), 60);
    if (key && val) out[key] = val;
  }
  return out;
}

export async function updateItemDetails(tx: Tx, itemId: string, a: ItemEdit) {
  await requireInventoryWrite(tx);
  const condition = a.condition || null;
  if (condition && !CONDITION_VALUES.includes(condition)) throw new UserError("Pick a condition from the list.");
  const r = await tx`
    update items set condition = ${condition}, defects = ${cleanLong(a.defects, 2000)}, notes = ${cleanLong(a.notes, 4000)},
                     measurements = ${tx.json(cleanMeasurements(a.measurements))}
    where id = ${itemId} and status <> 'reserved_label'`;
  if (!r.count) throw new UserError("That item couldn't be updated.");
}

/** Missing, donated, disposed, or back in stock. Items are never deleted. */
export async function changeItemStatus(tx: Tx, itemId: string, to: ManualStatus): Promise<{ status: string; delistTasks: number }> {
  await requireInventoryWrite(tx);
  if (!MANUAL_STATUSES.includes(to)) throw new UserError("That status can't be set by hand.");
  const item = (await tx`select id, item_code, status from items where id = ${itemId} for update`)[0];
  if (!item) throw new UserError("Item not found.");
  if (item.status === to) return { status: to, delistTasks: 0 };
  if (["sold", "shipped"].includes(item.status)) throw new UserError(`${item.item_code} has been sold. Use the order or the return screen to change it.`);
  if (!allowedStatusChanges(item.status).includes(to)) throw new UserError("That change isn't available for this item.");
  const gone = to === "donated" || to === "disposed";
  if (gone) await tx`select set_config('app.move_reason', ${to}, true)`;
  await tx`update items set status = ${to}, location_id = ${gone ? tx`null` : tx`location_id`} where id = ${itemId}`;
  if (gone) await tx`select set_config('app.move_reason', '', true)`;

  // anything still listed for sale needs to come down, and that needs a person
  let delistTasks = 0;
  if (to !== "in_stock") {
    const live = await tx`select ls.id, c.name as channel_name from listings ls left join channels c on c.id = ls.channel_id where ls.item_id = ${itemId} and ls.status = 'active'`;
    for (const l of live) {
      const exists = await tx`select 1 from tasks where listing_id = ${l.id} and kind = 'delist' and status = 'open'`;
      if (exists.length) continue;
      await tx`insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
               values ('delist', ${`Take ${item.item_code} down from ${l.channel_name ?? "where it's listed"}`},
                       ${to === "missing" ? "It was marked missing, so it shouldn't stay for sale until it turns up." : `It was marked ${to}, so it can't be sold.`},
                       'urgent', ${itemId}, ${l.id}, now())`;
      delistTasks++;
    }
  }
  return { status: to, delistTasks };
}

/** Put items in a shelf or bin, from a scanned or typed bin code. */
export async function moveToBin(tx: Tx, itemIds: string[], binCode: string, reason = "move"): Promise<{ moved: number; locationId: string; locationCode: string }> {
  await requireFloorWrite(tx);
  const ids = itemIds.filter(isUuid);
  if (!ids.length) throw new UserError("Scan an item first.");
  const loc = await resolveBin(tx, binCode);
  const reserved = await tx`select item_code from items where id in ${tx(ids)} and status = 'reserved_label' limit 1`;
  if (reserved.length) throw new UserError(`${reserved[0].item_code} is a label that hasn't been put on anything yet. Attach it in Get Organized first.`);
  const moved = await moveItems(tx, ids, loc.id, reason);
  return { moved, locationId: loc.id, locationCode: loc.code };
}

/** A scanned or typed bin code -> the bin. Friendly error when it doesn't exist yet. */
export async function resolveBin(tx: Tx, raw: string): Promise<{ id: string; code: string; name: string | null }> {
  const s = (raw ?? "").trim();
  if (!s) throw new UserError("Scan or type a shelf or bin.");
  const c = classifyScan(s);
  if (c.kind !== "location" && c.kind !== "unknown") throw new UserError("That's not a shelf or bin label. Scan the label on the bin.");
  const loc = await findLocation(tx, c.value);
  if (!loc) throw new UserError(`There's no bin called ${c.value.toUpperCase()} yet. Add it under Shelves & Bins, then scan again.`);
  return loc;
}

/** How many shelves and bins exist in all (the pickers show at most `limit` of them and say so when there are more). */
export async function locationsTotal(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from locations where not archived and kind not in ('room','zone')`)[0].n as number;
}
export async function listLocations(tx: Tx, limit = 600) {
  return [...(await tx<{ id: string; code: string; name: string | null; kind: string }[]>`
    select id, code, name, kind from locations where not archived and kind not in ('room','zone') order by code limit ${limit}`)];
}

/** Purchases an item can be tied to. Uses the money-free view, so floor staff can pick one without seeing costs. */
export async function listPurchases(tx: Tx, limit = 60) {
  return [...(await tx<{ id: string; lot_code: string; purchase_date: string | null; supplier_name: string | null; status: string }[]>`
    select id, lot_code, purchase_date::text as purchase_date, supplier_name, status from lot_labels
    where status in ('open','received','processed') order by purchase_date desc nulls last, lot_code desc limit ${limit}`)];
}

export async function saveItemCost(tx: Tx, itemId: string, cents: number | null, status: "verified" | "estimated" | "unknown", userId: string) {
  const ok = (await tx`select app.can_fin_write() as ok`)[0]?.ok;
  if (!ok) throw new UserError("Only the owner can change what an item cost.");
  await setItemCost(tx, itemId, cents, status, userId);
}

export async function addPhoto(tx: Tx, a: { itemId: string; storagePath: string; bytes?: number | null; shotType?: string; userId?: string | null }) {
  const n = (await tx`select count(*)::int as n from photos where item_id = ${a.itemId}`)[0].n as number;
  return (await tx`
    insert into photos (item_id, storage_path, shot_type, is_original, bytes, sort, taken_by)
    values (${a.itemId}, ${a.storagePath}, ${a.shotType ?? "other"}, true, ${a.bytes ?? null}, ${n}, ${a.userId ?? null})
    returning id`)[0].id as string;
}

// ---------- products and variants ----------

export type ProductInput = {
  name: string; brand?: string | null; model?: string | null; upc?: string | null; category?: string | null; subcategory?: string | null;
  description?: string | null; material?: string | null; retailCents?: number | null; suggestedPriceCents?: number | null;
  photoTemplate?: string | null; authenticityNotes?: string | null; sharedPhotosOk?: boolean;
};
function productValues(a: ProductInput) {
  const name = clean(a.name, 200);
  if (!name) throw new UserError("Give the product a name.");
  const photo_template = a.photoTemplate || "apparel";
  if (!PHOTO_TEMPLATE_VALUES.includes(photo_template)) throw new UserError("Pick a photo style from the list.");
  for (const c of [a.retailCents, a.suggestedPriceCents]) if (c != null && (!Number.isSafeInteger(c) || c < 0)) throw new UserError("Prices can't be negative.");
  const upc = clean(a.upc, 20)?.replace(/\s+/g, "") ?? null;
  if (upc && !/^\d{6,14}$/.test(upc)) throw new UserError("A barcode number is 8 to 14 digits. Leave it blank if you're not sure.");
  return {
    name, brand: clean(a.brand, 120), model: clean(a.model, 120), upc, category: clean(a.category, 80), subcategory: clean(a.subcategory, 80),
    description: cleanLong(a.description), material: clean(a.material, 200), retail_cents: a.retailCents ?? null, suggested_price_cents: a.suggestedPriceCents ?? null,
    photo_template, authenticity_notes: cleanLong(a.authenticityNotes, 2000), shared_photos_ok: !!a.sharedPhotosOk,
  };
}

export async function createProduct(tx: Tx, a: ProductInput): Promise<{ id: string; product_code: string; name: string }> {
  await requireInventoryWrite(tx);
  const v = productValues(a);
  return (await tx<{ id: string; product_code: string; name: string }[]>`insert into products ${tx(v)} returning id, product_code, name`)[0];
}
export async function updateProduct(tx: Tx, id: string, a: ProductInput) {
  await requireInventoryWrite(tx);
  const v = productValues(a);
  const r = await tx`update products set ${tx(v)} where id = ${id}`;
  if (!r.count) throw new UserError("That product couldn't be found.");
}
export async function setProductArchived(tx: Tx, id: string, archived: boolean) {
  await requireInventoryWrite(tx);
  const r = await tx`update products set archived = ${archived} where id = ${id}`;
  if (!r.count) throw new UserError("That product couldn't be found.");
}

export type VariantInput = { size?: string | null; color?: string | null; pattern?: string | null; material?: string | null; style?: string | null };
const variantValues = (a: VariantInput) => ({
  size: clean(a.size, 40) ?? "", color: clean(a.color, 60) ?? "", pattern: clean(a.pattern, 60) ?? "", material: clean(a.material, 60) ?? "", style: clean(a.style, 60) ?? "",
});

/** The size/color record for a product, created the first time it's used. Never makes a duplicate. */
export async function findOrCreateVariant(tx: Tx, productId: string, a: VariantInput): Promise<string> {
  const v = variantValues(a);
  const find = () => tx`
    select id from variants where product_id = ${productId} and lower(size) = lower(${v.size}) and lower(color) = lower(${v.color})
      and lower(pattern) = lower(${v.pattern}) and lower(material) = lower(${v.material}) and lower(style) = lower(${v.style}) limit 1`;
  const hit = (await find())[0];
  if (hit) return hit.id as string;
  const made = await tx`insert into variants ${tx({ product_id: productId, ...v })} on conflict do nothing returning id`;
  return (made[0]?.id ?? (await find())[0].id) as string;
}
export async function updateVariant(tx: Tx, variantId: string, a: VariantInput) {
  await requireInventoryWrite(tx);
  const v = variantValues(a);
  const cur = (await tx`select product_id from variants where id = ${variantId}`)[0];
  if (!cur) throw new UserError("That size and color couldn't be found.");
  const clash = await tx`
    select 1 from variants where product_id = ${cur.product_id} and id <> ${variantId} and size = ${v.size} and color = ${v.color}
      and pattern = ${v.pattern} and material = ${v.material} and style = ${v.style}`;
  if (clash.length) throw new UserError("This product already has that exact size and color.");
  await tx`update variants set ${tx(v)} where id = ${variantId}`;
}
export async function deleteVariant(tx: Tx, variantId: string) {
  await requireInventoryWrite(tx);
  const used = (await tx`select count(*)::int as n from items where variant_id = ${variantId}`)[0].n as number;
  if (used) throw new UserError(`${used.toLocaleString()} ${used === 1 ? "item uses" : "items use"} this size and color, so it stays. You can rename it instead.`);
  const r = await tx`delete from variants where id = ${variantId}`;
  if (!r.count) throw new UserError("Only the owner or a partner can remove a size and color.");
}

export type ProductCard = { id: string; product_code: string; name: string; brand: string | null; category: string | null; archived: boolean; photo_template: string; variant_count: number; on_hand: number; total: number; photo_path: string | null };

/**
 * Products, newest first, one page at a time with keyset paging: `before` is the product number of the last row already shown
 * (returned as `nextBefore`), so a page never repeats or skips a product when new ones are added meanwhile.
 * `total` is the count of everything that matches. `offset` is still accepted for older callers.
 */
export async function listProducts(tx: Tx, f: { q?: string | null; archived?: boolean; offset?: number; limit?: number; before?: number | null }): Promise<{ products: ProductCard[]; hasMore: boolean; nextBefore: number | null; total: number }> {
  const limit = Math.min(Math.max(f.limit ?? 40, 1), 100), offset = f.before ? 0 : Math.max(f.offset ?? 0, 0);
  let where: Frag = tx`p.archived = ${!!f.archived}`;
  for (const w of (f.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) {
    const m = w.match(/^PRD-?(\d{1,12})$/i);
    if (m) { where = tx`${where} and p.product_seq = ${Number(m[1])}`; continue; }
    const like = `%${likeEsc(w.toLowerCase())}%`;
    where = tx`${where} and ((coalesce(p.brand,'') || ' ' || p.name || ' ' || coalesce(p.model,'') || ' ' || coalesce(p.category,'')) ilike ${like} or p.upc = ${w})`;
  }
  const total = (await tx`select count(*)::int as n from products p where ${where}`)[0].n as number;
  const before = f.before && Number.isFinite(f.before) ? tx`and p.product_seq < ${Math.floor(f.before)}` : tx``;
  const rows = await tx<(ProductCard & { product_seq: number })[]>`
    select p.id, p.product_code, p.product_seq, p.name, p.brand, p.category, p.archived, p.photo_template,
           (select count(*)::int from variants v where v.product_id = p.id) as variant_count,
           c.on_hand, c.total,
           coalesce((select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.product_id = p.id order by ph.sort, ph.created_at limit 1),
                    (select coalesce(ph.display_path, ph.storage_path) from items i join photos ph on ph.item_id = i.id where i.product_id = p.id order by i.item_seq desc limit 1)) as photo_path
    from products p
    cross join lateral (
      select count(*) filter (where i.status in ('in_stock','processing','listed','reserved','returned'))::int as on_hand, count(*)::int as total
      from items i where i.product_id = p.id) c
    where ${where} ${before}
    order by p.product_seq desc limit ${limit + 1} offset ${offset}`;
  const page = rows.slice(0, limit);
  return { products: page.map((r) => { const card: ProductCard & { product_seq?: number } = { ...r }; delete card.product_seq; return card as ProductCard; }), hasMore: rows.length > limit, nextBefore: rows.length > limit && page.length ? page[page.length - 1].product_seq : null, total };
}

export async function getProduct(tx: Tx, id: string) {
  if (!isUuid(id)) return null;
  const product = (await tx`
    select id, product_code, upc, brand, model, name, category, subcategory, description, material, retail_cents, suggested_price_cents,
           photo_template, authenticity_notes, shared_photos_ok, archived, created_at
    from products where id = ${id}`)[0];
  if (!product) return null;
  const variants = await tx<{ id: string; size: string; color: string; pattern: string; material: string; style: string }[]>`
    select id, size, color, pattern, material, style from variants where product_id = ${id} order by color, size, pattern, style`;
  const counts = await tx<{ variant_id: string | null; status: string; n: number }[]>`
    select variant_id, status, count(*)::int as n from items where product_id = ${id} group by variant_id, status`;
  const byVariant = new Map<string, Record<string, number>>();
  const totals: Record<string, number> = {};
  for (const c of counts) {
    const k = c.variant_id ?? "none";
    byVariant.set(k, { ...(byVariant.get(k) ?? {}), [c.status]: c.n });
    totals[c.status] = (totals[c.status] ?? 0) + c.n;
  }
  return {
    product,
    variants: variants.map((v) => ({ ...v, counts: byVariant.get(v.id) ?? {} })),
    noVariantCounts: byVariant.get("none") ?? {},
    totals,
  };
}

export type ProductPick = { id: string; product_code: string; name: string; brand: string | null; category: string | null; photo_template: string; upc: string | null };
const PICK = (tx: Tx): Frag => tx`p.id, p.product_code, p.name, p.brand, p.category, p.photo_template, p.upc`;

/** Quick product lookup for the add-item screens. With no text, the most recently added products. */
export async function searchProducts(tx: Tx, q: string, limit = 8): Promise<ProductPick[]> {
  let where: Frag = tx`not p.archived`;
  for (const w of (q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) {
    const m = w.match(/^PRD-?(\d{1,12})$/i);
    if (m) { where = tx`${where} and p.product_seq = ${Number(m[1])}`; continue; }
    where = tx`${where} and ((coalesce(p.brand,'') || ' ' || p.name || ' ' || coalesce(p.model,'') || ' ' || coalesce(p.category,'')) ilike ${`%${likeEsc(w.toLowerCase())}%`} or p.upc = ${w})`;
  }
  return [...(await tx<ProductPick[]>`select ${PICK(tx)} from products p where ${where} order by p.updated_at desc limit ${limit}`)];
}
export async function getProductPick(tx: Tx, id: string): Promise<(ProductPick & { variants: { id: string; size: string; color: string }[] }) | null> {
  if (!isUuid(id)) return null;
  const p = (await tx<ProductPick[]>`select ${PICK(tx)} from products p where p.id = ${id}`)[0];
  if (!p) return null;
  const variants = await tx<{ id: string; size: string; color: string }[]>`
    select id, size, color from variants where product_id = ${id} and pattern = '' and material = '' and style = '' order by color, size limit 200`;
  return { ...p, variants: [...variants] };
}
export async function findProductByUpc(tx: Tx, upc: string) {
  const r = (await tx`select id from products where upc = ${upc.trim()} and not archived order by created_at limit 1`)[0];
  return r ? getProductPick(tx, r.id) : null;
}

/** Brands and categories already in use, most used first, for one-tap entry. */
export async function intakeSuggestions(tx: Tx) {
  const brands = await tx<{ v: string }[]>`select brand as v from products where brand is not null and not archived group by brand order by count(*) desc, brand limit 12`;
  const cats = await tx<{ v: string }[]>`select category as v from products where category is not null and not archived group by category order by count(*) desc, category limit 12`;
  const fallback = ["Dress", "Top", "Jeans", "Pants", "Skirt", "Jacket", "Sweater", "Shoes", "Bag", "Accessory"];
  const categories = cats.map((r) => r.v);
  for (const f of fallback) if (categories.length < 10 && !categories.some((c) => c.toLowerCase() === f.toLowerCase())) categories.push(f);
  return { brands: brands.map((r) => r.v), categories };
}

// ---------- intake ----------

type ProductRef = { productId?: string | null; newProduct?: ProductInput | null };
async function resolveProduct(tx: Tx, a: ProductRef): Promise<string> {
  if (a.productId) {
    if (!isUuid(a.productId) || !(await tx`select 1 from products where id = ${a.productId}`).length) throw new UserError("Pick a product, or create a new one.");
    return a.productId;
  }
  if (a.newProduct) return (await createProduct(tx, a.newProduct)).id;
  throw new UserError("Pick a product, or create a new one.");
}
async function checkLot(tx: Tx, lotId: string | null | undefined): Promise<string | null> {
  if (!lotId) return null;
  if (!isUuid(lotId) || !(await tx`select 1 from lot_labels where id = ${lotId}`).length) throw new UserError("That purchase couldn't be found.");
  return lotId;
}
function checkCondition(c: string | null | undefined): string | null {
  if (!c) return null;
  if (!CONDITION_VALUES.includes(c)) throw new UserError("Pick a condition from the list.");
  return c;
}

export type SingleIntake = ProductRef & {
  variantId?: string | null; size?: string | null; color?: string | null;
  condition?: string | null; lotId?: string | null; binCode?: string | null; userId: string;
};
/** Add one physical item: product (existing or new), size and color, condition, optional purchase and bin. */
export async function intakeSingle(tx: Tx, a: SingleIntake): Promise<{ id: string; item_code: string; productId: string; variantId: string | null; locationCode: string | null }> {
  await requireInventoryWrite(tx);
  const productId = await resolveProduct(tx, a);
  let variantId: string | null = null;
  if (a.variantId) {
    if (!isUuid(a.variantId) || !(await tx`select 1 from variants where id = ${a.variantId} and product_id = ${productId}`).length) throw new UserError("That size and color doesn't belong to this product.");
    variantId = a.variantId;
  } else if (clean(a.size) || clean(a.color)) variantId = await findOrCreateVariant(tx, productId, { size: a.size, color: a.color });
  const lotId = await checkLot(tx, a.lotId);
  const loc = a.binCode ? await resolveBin(tx, a.binCode) : null;
  const [item] = await createItems(tx, { count: 1, productId, variantId, lotId, condition: checkCondition(a.condition), locationId: loc?.id ?? null, userId: a.userId });
  // keeps the purchase's received count in step. Floor staff can't change purchases, so for them this quietly does nothing.
  if (lotId) await tx`update purchase_lots set qty_received = (select count(*) from items where lot_id = ${lotId}) where id = ${lotId}`;
  return { id: item.id, item_code: item.item_code, productId, variantId, locationCode: loc?.code ?? null };
}

export type BatchIntake = ProductRef & {
  lotId?: string | null; condition?: string | null; binCode?: string | null; userId: string;
  cells: { size?: string | null; color?: string | null; qty: number }[];
};
export type BatchResult = { count: number; productId: string; ids: string[]; firstCode: string; lastCode: string; contiguous: boolean; codes: string[] };
export const BATCH_MAX = 5000;

/** Add many of the same product at once: one quantity per size and color. Every unit gets its own item number. */
export async function intakeBatch(tx: Tx, a: BatchIntake): Promise<BatchResult> {
  await requireInventoryWrite(tx);
  const cells = (a.cells ?? []).filter((c) => c && c.qty);
  for (const c of cells) if (!Number.isInteger(c.qty) || c.qty < 0) throw new UserError("Quantities need to be whole numbers.");
  const total = cells.reduce((s, c) => s + c.qty, 0);
  if (total < 1) throw new UserError("Enter a quantity for at least one size or color.");
  if (total > BATCH_MAX) throw new UserError(`That's ${total.toLocaleString()} items. Add up to ${BATCH_MAX.toLocaleString()} at a time.`);
  const productId = await resolveProduct(tx, a);
  const lotId = await checkLot(tx, a.lotId);
  const loc = a.binCode ? await resolveBin(tx, a.binCode) : null;

  // same size and color typed twice becomes one line
  const merged = new Map<string, { size: string | null; color: string | null; qty: number }>();
  for (const c of cells) {
    const size = clean(c.size, 40), color = clean(c.color, 60);
    const k = `${(size ?? "").toLowerCase()}|${(color ?? "").toLowerCase()}`;
    merged.set(k, { size, color, qty: (merged.get(k)?.qty ?? 0) + c.qty });
  }
  const lines: { variantId: string | null; qty: number }[] = [];
  for (const c of merged.values()) lines.push({ variantId: c.size || c.color ? await findOrCreateVariant(tx, productId, c) : null, qty: c.qty });

  const made = (await createBatch(tx, { productId, lotId, lines, condition: checkCondition(a.condition), locationId: loc?.id ?? null, userId: a.userId }))
    .sort((x, y) => x.item_seq - y.item_seq);
  const first = made[0], last = made[made.length - 1];
  return {
    count: made.length, productId, ids: made.map((m) => m.id), codes: made.map((m) => m.item_code),
    firstCode: first.item_code, lastCode: last.item_code, contiguous: last.item_seq - first.item_seq + 1 === made.length,
  };
}

// ---------- scanning ----------

export type ScanResult = Awaited<ReturnType<typeof scanLookup>>;

/** What was scanned, plus the few details the scan screen shows. */
export async function scanLookup(tx: Tx, raw: string) {
  const hit = await resolveScan(tx, raw);
  type ScanItem = { display_name: string; brand: string | null; size: string | null; color: string | null; location_code: string | null; photo_path: string | null };
  let item: ScanItem | null = null;
  let bin: { item_count: number; capacity: number | null } | null = null;
  if (hit.kind === "item" && hit.id) {
    item = (await tx<ScanItem[]>`select display_name, brand, size, color, location_code, photo_path from v_items where id = ${hit.id}`)[0] ?? null;
  } else if (hit.kind === "location" && hit.id) {
    const r = (await tx`select (select count(*)::int from items i where i.location_id = l.id and i.status in ${tx(ON_HAND)}) as item_count, l.capacity from locations l where l.id = ${hit.id}`)[0];
    bin = r ? { item_count: r.item_count, capacity: r.capacity } : null;
  }
  return { ...hit, item, bin };
}

// ---------- Get Organized (historical recovery) ----------

export type QuickInfo = { name?: string | null; brand?: string | null; category?: string | null; size?: string | null };
export function composeQuickName(a: QuickInfo): string | null {
  const name = clean(a.name, 160), brand = clean(a.brand, 80), category = clean(a.category, 60), size = clean(a.size, 30);
  const parts: string[] = [];
  const has = (hay: string | null, needle: string) => !!hay && hay.toLowerCase().includes(needle.toLowerCase());
  if (brand && !has(name, brand)) parts.push(brand);
  if (name) parts.push(name);
  if (category && !has(name, category)) parts.push(category);
  if (size) parts.push(`size ${size}`);
  return parts.length ? parts.join(" ").slice(0, 240) : null;
}
const quickAttrs = (a: QuickInfo) => {
  const out: Record<string, string> = {};
  for (const k of ["name", "brand", "category", "size"] as const) { const v = clean(a[k], 160); if (v) out[k] = v; }
  return out;
};

export type RecoveryInput = QuickInfo & { itemCode?: string | null; binCode?: string | null; condition?: string | null; userId: string };

/**
 * The fast loop: stick a label on something, say roughly what it is, put it in a bin.
 * With an item number, activates that preprinted label. Without one, makes a new item number.
 * Cost, receipts and listings are deliberately left for later.
 */
export async function recoverySave(tx: Tx, a: RecoveryInput): Promise<{ id: string; item_code: string; locationCode: string | null; activated: boolean; quickName: string | null }> {
  await requireInventoryWrite(tx);
  const loc = a.binCode ? await resolveBin(tx, a.binCode) : null;
  const quickName = composeQuickName(a), attrs = quickAttrs(a), condition = checkCondition(a.condition);
  if (a.itemCode) {
    const code = normalizeItemCode(a.itemCode);
    if (!code) throw new UserError("That doesn't look like an item label.");
    const item = (await tx`select id, item_code, status from items where item_code = ${code} for update`)[0];
    if (!item) throw new UserError(`${code} isn't in the system yet. Print labels from the Labels screen so each number is reserved first.`);
    if (item.status !== "reserved_label") throw new UserError(`${code} is already on another item. Grab the next label.`);
    await tx`select set_config('app.move_reason', 'recovery', true)`;
    await tx`
      update items set status = 'in_stock', received_at = now(), quick_name = ${quickName}, quick_attrs = ${tx.json(attrs)},
                       condition = ${condition}, location_id = ${loc?.id ?? null}, created_by = coalesce(created_by, ${a.userId})
      where id = ${item.id}`;
    await tx`select set_config('app.move_reason', '', true)`;
    return { id: item.id, item_code: item.item_code, locationCode: loc?.code ?? null, activated: true, quickName };
  }
  await tx`select set_config('app.move_reason', 'recovery', true)`;
  const [made] = await createItems(tx, { count: 1, quickName, condition, locationId: loc?.id ?? null, userId: a.userId });
  await tx`select set_config('app.move_reason', '', true)`;
  if (Object.keys(attrs).length) await tx`update items set quick_attrs = ${tx.json(attrs)} where id = ${made.id}`;
  return { id: made.id, item_code: made.item_code, locationCode: loc?.code ?? null, activated: false, quickName };
}

/** Check a scanned label before the quick-info step, so a used or unknown label is caught right away. */
export async function recoveryCheckLabel(tx: Tx, raw: string): Promise<{ state: "ready" | "in_use" | "unknown" | "not_item"; code: string | null; label?: string }> {
  const code = normalizeItemCode(raw);
  if (!code) return { state: "not_item", code: null };
  const r = (await tx`select status, display_name from v_items where item_code = ${code}`)[0];
  if (!r) return { state: "unknown", code };
  return r.status === "reserved_label" ? { state: "ready", code } : { state: "in_use", code, label: r.display_name };
}

export type RecoveryProgress = {
  inventoried: number; onHand: number; withPhotos: number; withShelf: number; withListings: number; labelsUnused: number;
  binCount: number; capacityTotal: number | null; capacityUsed: number | null;
  verifiedCost: number | null; unmatchedReceipts: number | null;
};

/** Progress for the Get Organized screen. The two money numbers are only read for people cleared for financials. */
export async function recoveryProgress(tx: Tx, opts: { canFin: boolean }): Promise<RecoveryProgress> {
  // counted by app.inv_progress so it stays quick with hundreds of thousands of items; it leaves the money counts null unless the caller has financial access
  const r = (await tx`select app.inv_progress() as p`)[0].p as Record<string, number | null>;
  const n = (k: string) => Number(r[k] ?? 0);
  return {
    inventoried: n("inventoried"), onHand: n("on_hand"), withPhotos: n("with_photos"), withShelf: n("with_shelf"), withListings: n("with_listings"), labelsUnused: n("labels_unused"),
    binCount: n("bins"), capacityTotal: r.capacity_total == null ? null : n("capacity_total"), capacityUsed: r.capacity_total == null ? null : n("capacity_used"),
    verifiedCost: opts.canFin && r.verified_cost != null ? n("verified_cost") : null,
    unmatchedReceipts: opts.canFin && r.unmatched_receipts != null ? n("unmatched_receipts") : null,
  };
}

/** Tie an item that only has a quick name to a real product (and size/color). */
export async function linkItemToProduct(tx: Tx, itemId: string, a: ProductRef & { variantId?: string | null; size?: string | null; color?: string | null }): Promise<{ productId: string; variantId: string | null }> {
  await requireInventoryWrite(tx);
  const productId = await resolveProduct(tx, a);
  let variantId: string | null = null;
  if (a.variantId) {
    if (!isUuid(a.variantId) || !(await tx`select 1 from variants where id = ${a.variantId} and product_id = ${productId}`).length) throw new UserError("That size and color doesn't belong to this product.");
    variantId = a.variantId;
  } else if (clean(a.size) || clean(a.color)) variantId = await findOrCreateVariant(tx, productId, { size: a.size, color: a.color });
  const r = await tx`update items set product_id = ${productId}, variant_id = ${variantId} where id = ${itemId} and status <> 'reserved_label'`;
  if (!r.count) throw new UserError("That item couldn't be updated.");
  return { productId, variantId };
}
