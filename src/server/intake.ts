// Floor intake: the guided "scan, photograph, confirm, label, bin" save, tracked batches, undo for the item just
// saved, the "resolve missing info" queue, first-run state and backlog progress.
// Every function takes a transaction already running as the signed-in user, so row level security applies.
// Nothing here reads a financial table: purchases are only ever seen through the money-free `lot_labels` view.
// No Next.js imports, so tests call these directly. Item creation itself stays in core.ts and inventory.ts.
import type { Tx } from "@/lib/db";
import { fmtCode } from "@/lib/codes";
import { UserError } from "@/server/core";
import * as inv from "@/server/inventory";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tidy = (s: string | null | undefined, max = 500): string | null => {
  const v = (s ?? "").trim().replace(/\s+/g, " ");
  return v ? v.slice(0, max) : null;
};
/** On hand and still ours to sort out. Sold items are left alone: they are on their way out. */
const WORKABLE = ["in_stock", "processing", "listed", "reserved", "returned"];

// ---------- batches ----------

export type BatchRow = { id: string; batch_code: string; kind: "intake" | "label_roll"; item_count: number; created_at: Date; note: string | null };

/** "BAT-000012", "bat12" -> "BAT-000012". null when it isn't a batch number. */
export function normalizeBatchCode(raw: string | null | undefined): string | null {
  const m = (raw ?? "").trim().replace(/\s+/g, "").match(/^BAT-?(\d{1,12})$/i);
  return m ? fmtCode("ITM", Number(m[1])).replace(/^ITM/, "BAT") : null;
}

/**
 * Record a batch and stamp its items. Call it in the same transaction that created the items, with the ids that
 * came back from core.createBatch or core.reserveLabels. Printing "this batch" then uses the batch, never an item
 * number range, so two people adding at the same moment can never get each other's labels.
 */
export async function recordBatch(tx: Tx, a: { kind: "intake" | "label_roll"; itemIds: string[]; productId?: string | null; lotId?: string | null; userId?: string | null; note?: string | null }): Promise<BatchRow> {
  if (!a.itemIds.length) throw new UserError("There's nothing in that batch.");
  const b = (await tx<BatchRow[]>`
    insert into intake_batches (kind, product_id, lot_id, created_by, item_count, note)
    values (${a.kind}, ${a.productId ?? null}, ${a.lotId ?? null}, ${a.userId ?? null}, ${a.itemIds.length}, ${a.note?.trim().slice(0, 200) || null})
    returning id, batch_code, kind, item_count, created_at, note`)[0];
  const r = await tx`update items set intake_batch_id = ${b.id} where id = any(${a.itemIds}::uuid[]) and intake_batch_id is null`;
  if (r.count !== a.itemIds.length) throw new UserError("Those items couldn't all be tied to the batch. Nothing was saved. Please try again.");
  return b;
}

export type TrackedBatch = inv.BatchResult & { batchId: string; batchCode: string };

/** Add many of the same product at once (inventory.intakeBatch) and record them as one batch, in one transaction. */
export async function intakeBatchTracked(tx: Tx, a: inv.BatchIntake & { note?: string | null }): Promise<TrackedBatch> {
  const lotId = await knownLot(tx, a.lotId);
  // The purchase is attached here rather than inside intakeBatch, so this path never issues a statement against the
  // purchases table itself. app.sync_lot_received keeps the purchase's received count right for helpers too.
  const r = await inv.intakeBatch(tx, { ...a, lotId: null });
  if (lotId) {
    await tx`update items set lot_id = ${lotId} where id = any(${r.ids}::uuid[])`;
    await tx`select app.sync_lot_received(${lotId})`;
  }
  const b = await recordBatch(tx, { kind: "intake", itemIds: r.ids, productId: r.productId, lotId, userId: a.userId, note: a.note });
  return { ...r, batchId: b.id, batchCode: b.batch_code };
}

/** A purchase id that exists, checked through the money-free view. */
async function knownLot(tx: Tx, lotId: string | null | undefined): Promise<string | null> {
  if (!lotId) return null;
  if (!UUID.test(lotId) || !(await tx`select 1 from lot_labels where id = ${lotId}`).length) throw new UserError("That purchase couldn't be found.");
  return lotId;
}

// ---------- the guided save ----------

export type FloorSave = {
  /** a preprinted label that was scanned; leave empty to make a new item number */
  labelCode?: string | null;
  /** a product that is already known (or described once): everything shared comes from it */
  productId?: string | null; newProduct?: inv.ProductInput | null; variantId?: string | null; size?: string | null; color?: string | null;
  /** or just a few words, when there is no product yet */
  quick?: inv.QuickInfo | null;
  condition?: string | null; defects?: string | null; lotId?: string | null; binCode?: string | null; userId: string;
};
export type FloorSaved = { id: string; item_code: string; locationCode: string | null; activated: boolean; name: string; productId: string | null };

/**
 * One save for the whole guided screen. A photo, a cost, a listing and even a description are all optional:
 * the only things an item needs are a number and, as soon as it's convenient, a place.
 */
export async function floorSave(tx: Tx, a: FloorSave): Promise<FloorSaved> {
  await inv.requireInventoryWrite(tx);
  const hasProduct = !!(a.productId || a.newProduct);
  const lotId = await knownLot(tx, a.lotId);
  const product = { productId: a.productId ?? null, newProduct: a.newProduct ?? null, variantId: a.variantId ?? null, size: a.size ?? null, color: a.color ?? null };
  let id: string, code: string, locationCode: string | null, activated = false, productId: string | null = null;
  if (a.labelCode) {
    const r = await inv.recoverySave(tx, { ...(hasProduct ? {} : a.quick ?? {}), itemCode: a.labelCode, condition: a.condition, binCode: a.binCode, userId: a.userId });
    id = r.id; code = r.item_code; locationCode = r.locationCode; activated = true;
    if (hasProduct) productId = (await inv.linkItemToProduct(tx, id, product)).productId;
  } else if (hasProduct) {
    const r = await inv.intakeSingle(tx, { ...product, condition: a.condition, binCode: a.binCode, userId: a.userId });
    id = r.id; code = r.item_code; locationCode = r.locationCode; productId = r.productId;
  } else {
    const r = await inv.recoverySave(tx, { ...(a.quick ?? {}), condition: a.condition, binCode: a.binCode, userId: a.userId });
    id = r.id; code = r.item_code; locationCode = r.locationCode;
  }
  const defects = (a.defects ?? "").trim().slice(0, 2000);
  if (defects) await tx`update items set defects = ${defects} where id = ${id}`;
  if (lotId) {
    await tx`update items set lot_id = ${lotId} where id = ${id}`;
    await tx`select app.sync_lot_received(${lotId})`; // keeps the purchase's received count right without this person being able to read the purchase
  }
  const name = (await tx<{ display_name: string }[]>`select display_name from v_items where id = ${id}`)[0]?.display_name ?? "Item";
  return { id, item_code: code, locationCode, activated, name, productId };
}

export type Undone = { mode: "label_released" | "number_retired"; itemCode: string; photoPaths: string[] };

/**
 * Undo the item this person just saved (within 15 minutes, and only while nothing else has happened to it).
 * A preprinted label becomes unused again. A number the app made is retired. The caller deletes the returned photo files.
 */
export async function undoLast(tx: Tx, itemId: string): Promise<Undone> {
  if (!UUID.test(itemId)) throw new UserError("There's nothing to undo.");
  const r = (await tx<{ r: { ok: boolean; reason?: string; mode?: Undone["mode"]; item_code?: string; photo_paths?: string[] } }[]>`select app.undo_intake(${itemId}) as r`)[0].r;
  if (!r.ok) {
    throw new UserError(
      r.reason === "too_late" ? "Undo only works for an item you saved in the last 15 minutes. Open the item to change it instead."
      : r.reason === "in_use" ? "That item already has a listing or a sale, so it can't be undone. Open the item to change it."
      : r.reason === "changed" ? "That item has changed since you saved it, so it can't be undone here. Open the item to change it."
      : "There's nothing to undo.");
  }
  return { mode: r.mode!, itemCode: r.item_code!, photoPaths: r.photo_paths ?? [] };
}

/** What is already known about a product, so adding one more of it asks only for what differs per piece. */
export async function productPrefill(tx: Tx, productId: string): Promise<{ lastCondition: string | null; onHand: number }> {
  if (!UUID.test(productId)) return { lastCondition: null, onHand: 0 };
  const r = (await tx<{ last_condition: string | null; on_hand: number }[]>`
    select (select condition from items where product_id = ${productId} and condition is not null order by item_seq desc limit 1) as last_condition,
           (select count(*)::int from items where product_id = ${productId} and status in ${tx(WORKABLE)}) as on_hand`)[0];
  return { lastCondition: r?.last_condition ?? null, onHand: r?.on_hand ?? 0 };
}

// ---------- resolve missing info ----------

export const MISSING_KINDS = ["bin", "photos", "product", "size"] as const;
export type MissingKind = (typeof MISSING_KINDS)[number];
export const MISSING_LABEL: Record<MissingKind, { title: string; ask: string }> = {
  bin: { title: "No shelf or bin", ask: "Where does it live?" },
  photos: { title: "No photo", ask: "Take one photo" },
  product: { title: "Not matched to a product", ask: "What is it?" },
  size: { title: "No size", ask: "What size is it?" },
};
export function isMissingKind(v: unknown): v is MissingKind { return typeof v === "string" && (MISSING_KINDS as readonly string[]).includes(v); }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Frag = any;
/** One definition of "missing" per kind, used for both the counts and the queue so they always agree. */
function missingWhere(tx: Tx, kind: MissingKind): Frag {
  if (kind === "bin") return tx`i.location_id is null`;
  if (kind === "photos") return tx`not exists (select 1 from photos ph where ph.item_id = i.id)`;
  if (kind === "product") return tx`i.product_id is null`;
  // size only matters for things that come in sizes: clothing and shoes, or anything not matched to a product yet
  return tx`coalesce(nullif(v.size, ''), nullif(i.quick_attrs ->> 'size', '')) is null and (p.id is null or p.photo_template in ('apparel','footwear'))`;
}

export async function missingCounts(tx: Tx): Promise<Record<MissingKind, number>> {
  const out = { bin: 0, photos: 0, product: 0, size: 0 } as Record<MissingKind, number>;
  for (const kind of MISSING_KINDS) {
    out[kind] = (await tx<{ n: number }[]>`
      select count(*)::int as n from items i left join products p on p.id = i.product_id left join variants v on v.id = i.variant_id
      where i.status in ${tx(WORKABLE)} and ${missingWhere(tx, kind)}`)[0].n;
  }
  return out;
}

export type MissingItem = {
  id: string; item_code: string; item_seq: number; display_name: string; brand: string | null; size: string | null; color: string | null;
  location_code: string | null; photo_path: string | null; product_id: string | null; condition: string | null;
  /** sizes this product already comes in, for one-tap choosing */
  sizes: string[];
};

/** The next item missing one kind of information, oldest first. Pass the last item number seen to skip ahead. */
export async function nextMissing(tx: Tx, kind: MissingKind, afterSeq = 0): Promise<MissingItem | null> {
  const row = (await tx<Omit<MissingItem, "sizes">[]>`
    select i.id, i.item_code, i.item_seq, coalesce(p.name, i.quick_name, 'Unidentified item') as display_name,
           coalesce(p.brand, i.quick_attrs ->> 'brand') as brand, coalesce(nullif(v.size, ''), nullif(i.quick_attrs ->> 'size', '')) as size, nullif(v.color, '') as color,
           l.code as location_code, i.product_id, i.condition,
           (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as photo_path
    from items i left join products p on p.id = i.product_id left join variants v on v.id = i.variant_id left join locations l on l.id = i.location_id
    where i.status in ${tx(WORKABLE)} and i.item_seq > ${Math.max(0, Math.floor(afterSeq) || 0)} and ${missingWhere(tx, kind)}
    order by i.item_seq limit 1`)[0];
  if (!row) return null;
  const sizes = row.product_id
    ? (await tx<{ size: string }[]>`select distinct size from variants where product_id = ${row.product_id} and size <> '' order by size limit 24`).map((r) => r.size)
    : [];
  return { ...row, sizes };
}

/** Give an item its size. With a product it picks (or makes) that size and keeps the color; without one it goes into the quick details. */
export async function setItemSize(tx: Tx, itemId: string, rawSize: string): Promise<void> {
  await inv.requireInventoryWrite(tx);
  const size = tidy(rawSize, 30);
  if (!size) throw new UserError("Tap or type a size.");
  const item = (await tx<{ id: string; status: string; product_id: string | null; quick_attrs: Record<string, string>; color: string | null }[]>`
    select i.id, i.status, i.product_id, i.quick_attrs, v.color from items i left join variants v on v.id = i.variant_id where i.id = ${itemId} for update of i`)[0];
  if (!item || item.status === "reserved_label") throw new UserError("That item couldn't be found.");
  if (item.product_id) { await inv.linkItemToProduct(tx, item.id, { productId: item.product_id, size, color: item.color }); return; }
  const attrs = { ...(item.quick_attrs ?? {}), size };
  await tx`update items set quick_attrs = ${tx.json(attrs)}, quick_name = ${inv.composeQuickName(attrs)} where id = ${item.id}`;
}

// ---------- first run and backlog ----------

/** Row level security is the real gate; this gives a readable message instead of a database error. */
async function requireAdmin(tx: Tx, message: string) {
  if (!(await tx`select app.is_admin() as ok`)[0]?.ok) throw new UserError(message);
}

type WelcomeFlags = { dismissed?: boolean; bin_labels_done?: boolean; labels_skipped?: boolean; helper_skipped?: boolean };
export const WELCOME_FLAGS = ["dismissed", "bin_labels_done", "labels_skipped", "helper_skipped"] as const;
export type WelcomeFlag = (typeof WELCOME_FLAGS)[number];

export type WelcomeState = {
  /** 1 shelves and bins, 2 bin labels, 3 a roll of numbered labels, 4 a helper, 5 the scan loop, 6 everything is under way */
  step: number;
  done: { shelves: boolean; binLabels: boolean; itemLabels: boolean; helper: boolean; scanning: boolean };
  locations: number; labelsWaiting: number; helpers: number; hasItems: boolean; isOwner: boolean; dismissed: boolean;
};

/** Where the studio is in getting started. Reads counts only; works for every role (a helper simply sees fewer people). */
export async function welcomeState(tx: Tx): Promise<WelcomeState> {
  const r = (await tx<{ locations: number; has_items: boolean; labels_waiting: number; rolls: number; bin_prints: number; helpers: number; flags: WelcomeFlags | null; is_owner: boolean }[]>`
    select (select count(*)::int from locations where not archived) as locations,
           exists (select 1 from items where status not in ('reserved_label','removed')) as has_items,
           (select count(*)::int from items where status = 'reserved_label') as labels_waiting,
           (select count(*)::int from intake_batches where kind = 'label_roll') as rolls,
           (select count(*)::int from label_prints where kind = 'location') as bin_prints,
           (select count(*)::int from profiles where role = 'inventory_assistant' and active) as helpers,
           (select value from settings where key = 'recovery.welcome') as flags,
           app.is_owner() as is_owner`)[0];
  const f = r.flags ?? {};
  const done = {
    shelves: r.locations > 0,
    binLabels: r.bin_prints > 0 || !!f.bin_labels_done,
    itemLabels: r.rolls > 0 || r.labels_waiting > 0 || !!f.labels_skipped,
    helper: r.helpers > 0 || !!f.helper_skipped,
    scanning: r.has_items,
  };
  const order = [done.shelves, done.binLabels, done.itemLabels, done.helper, done.scanning];
  const first = order.findIndex((d) => !d);
  return { step: first === -1 ? 6 : first + 1, done, locations: r.locations, labelsWaiting: r.labels_waiting, helpers: r.helpers, hasItems: r.has_items, isOwner: r.is_owner, dismissed: !!f.dismissed };
}

/**
 * For the Home page: `isFirstRun` is true only for the owner of a studio with no items and no shelves or bins yet
 * (and who hasn't tapped "not now"). Home should send her to /welcome when it is. `step` says where setup stands
 * (1 to 5, or 6 when the scan loop has started), which Home can use for a "carry on setting up" card.
 */
export async function firstRunState(tx: Tx): Promise<{ isFirstRun: boolean; step: number }> {
  const s = await welcomeState(tx);
  return { isFirstRun: s.isOwner && !s.hasItems && s.locations === 0 && !s.dismissed, step: s.step };
}

/** Remember a choice made on the welcome screen (skip a step, or "not now"). Owner or partner only; the database enforces it. */
export async function setWelcomeFlag(tx: Tx, flag: WelcomeFlag, on = true): Promise<void> {
  if (!(WELCOME_FLAGS as readonly string[]).includes(flag)) throw new UserError("That isn't a setup step.");
  await requireAdmin(tx, "Only the owner or a partner can change setup.");
  const r = await tx`
    insert into settings (key, value) values ('recovery.welcome', ${tx.json({ [flag]: on })})
    on conflict (key) do update set value = settings.value || excluded.value, updated_at = now() returning key`;
  if (!r.length) throw new UserError("Only the owner or a partner can change setup.");
}

/** Her own estimate of how many pieces she owns in total. Null until she enters one: the app never makes this number up. */
export async function getRecoveryEstimate(tx: Tx): Promise<number | null> {
  const v = (await tx<{ value: unknown }[]>`select value from settings where key = 'recovery.estimated_total'`)[0]?.value;
  const n = typeof v === "number" ? v : typeof v === "object" && v !== null ? Number((v as { total?: unknown }).total) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}
export async function setRecoveryEstimate(tx: Tx, total: number | null): Promise<void> {
  await requireAdmin(tx, "Only the owner or a partner can change the estimate.");
  if (total === null) { await tx`delete from settings where key = 'recovery.estimated_total'`; return; }
  if (!Number.isInteger(total) || total < 1 || total > 1_000_000) throw new UserError("Type a whole number of pieces, like 3000. A rough guess is fine.");
  const r = await tx`
    insert into settings (key, value) values ('recovery.estimated_total', ${tx.json(total)})
    on conflict (key) do update set value = excluded.value, updated_at = now() returning key`;
  if (!r.length) throw new UserError("Only the owner or a partner can change the estimate.");
}

export type Backlog = {
  /** items inventoried on each of the last N days of the business's calendar, oldest first */
  days: { day: string; count: number }[];
  today: number; thisWeek: number;
  inventoried: number;
  /** her estimate of the total, and what is left of it. Both null when she hasn't entered one. */
  estimate: number | null; left: number | null;
};

/**
 * Backlog progress: how many items were inventoried per day (by the business's own calendar, app.today() / app.tz()),
 * and "about N left" only when she has entered an estimate of the total. An item counts on the day it was labeled
 * and scanned in, not the day its blank label was printed.
 */
export async function backlog(tx: Tx, days = 14): Promise<Backlog> {
  const n = Math.min(Math.max(Math.floor(days) || 14, 1), 90);
  const rows = await tx<{ day: string; count: number }[]>`
    with d as (select generate_series(app.today() - ${n - 1}::int, app.today(), interval '1 day')::date as day),
    c as (
      select (coalesce(received_at, created_at) at time zone app.tz())::date as day, count(*)::int as n
      from items
      where status not in ('reserved_label','removed')
        and coalesce(received_at, created_at) >= ((app.today() - ${n - 1}::int)::timestamp at time zone app.tz())
      group by 1)
    select d.day::text as day, coalesce(c.n, 0)::int as count from d left join c on c.day = d.day order by d.day`;
  const inventoried = Number(((await tx`select app.inv_progress() as p`)[0].p as Record<string, number>).inventoried ?? 0);
  const estimate = await getRecoveryEstimate(tx);
  const list = [...rows];
  return {
    days: list, today: list[list.length - 1]?.count ?? 0, thisWeek: list.slice(-7).reduce((s, x) => s + x.count, 0),
    inventoried, estimate, left: estimate === null ? null : Math.max(0, estimate - inventoried),
  };
}
