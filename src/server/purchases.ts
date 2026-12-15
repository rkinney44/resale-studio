// Purchases, receipts and cost reconciliation. Plain functions taking a transaction that already runs as the
// signed-in user (row level security applies). No Next.js imports, so tests call these directly.
import { createHash, randomUUID } from "crypto";
import type { Tx } from "@/lib/db";
import { allocate } from "@/lib/money";
import { UserError, allocateLotCosts, setItemCost, withCorrection, type CorrectionOpts } from "@/server/core";
import type { ReceiptExtract } from "@/server/ai";
import { fmtDate } from "@/lib/time";

export type CostBasis = "verified" | "estimated" | "unknown";
export type AllocationMethod = "equal" | "by_retail" | "manual";
export const RECEIPT_KINDS = ["receipt", "invoice", "order_confirmation"] as const;
export type ReceiptKind = (typeof RECEIPT_KINDS)[number];

const REAL_ITEM = ["reserved_label", "removed"]; // statuses that are not a physical item in a purchase

// ---------- small helpers ----------

export function isIsoDate(s: string | null | undefined): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
const clean = (s: string | null | undefined) => { const v = (s ?? "").trim().replace(/\s+/g, " "); return v === "" ? null : v; };
const money = (c: number) => `$${Math.floor(Math.abs(c) / 100).toLocaleString("en-US")}.${String(Math.abs(c) % 100).padStart(2, "0")}`;

export type PurchaseInput = {
  supplierName?: string | null;
  purchaseDate?: string | null;              // YYYY-MM-DD
  costBasis: CostBasis;
  /** what the goods themselves cost. Leave empty and give totalCents to have it worked out. */
  merchandiseCents?: number | null;
  /** the full amount paid. Optional when merchandiseCents is given; when both are given they must agree. */
  totalCents?: number | null;
  shippingCents?: number | null; taxCents?: number | null; discountCents?: number | null;
  qtyPurchased?: number | null;
  paymentMethod?: string | null;
  returnEligible?: boolean; returnDeadline?: string | null;
  notes?: string | null;
};

export type ResolvedAmounts = { merchandiseCents: number | null; shippingCents: number; taxCents: number; discountCents: number; totalCents: number | null };

/**
 * Turn what she typed into exact stored amounts. Unknown cost stays unknown (null), never zero.
 * Rule: merchandise + shipping + tax - discounts = total paid, to the cent.
 */
export function resolveAmounts(a: PurchaseInput): ResolvedAmounts {
  const part = (v: number | null | undefined, label: string) => {
    const n = v ?? 0;
    if (!Number.isSafeInteger(n) || n < 0) throw new UserError(`${label} can't be a negative amount.`);
    return n;
  };
  const shippingCents = part(a.shippingCents, "Shipping"), taxCents = part(a.taxCents, "Tax"), discountCents = part(a.discountCents, "Discounts");
  if (a.costBasis === "unknown") return { merchandiseCents: null, shippingCents, taxCents, discountCents, totalCents: null };
  if (a.costBasis !== "verified" && a.costBasis !== "estimated") throw new UserError("Choose whether this cost is exact, a best guess, or unknown.");
  let merch = a.merchandiseCents ?? null;
  const total = a.totalCents ?? null;
  if (merch === null && total === null) throw new UserError("Enter what you paid. If you don't know, choose \"I don't know what I paid\".");
  if (merch === null) merch = (total as number) - shippingCents - taxCents + discountCents;
  if (!Number.isSafeInteger(merch) || merch < 0) throw new UserError("Shipping and tax add up to more than the total. Check the amounts.");
  const computed = merch + shippingCents + taxCents - discountCents;
  if (computed < 0) throw new UserError("The discount is larger than everything else on this purchase.");
  if (total !== null && total !== computed) {
    throw new UserError(`These amounts don't add up to the total. Items + shipping + tax - discounts comes to ${money(computed)}, but the total says ${money(total)} (off by ${money(Math.abs(total - computed))}).`);
  }
  return { merchandiseCents: merch, shippingCents, taxCents, discountCents, totalCents: computed };
}

function checkCommon(a: PurchaseInput) {
  if (a.purchaseDate && !isIsoDate(a.purchaseDate)) throw new UserError("That purchase date doesn't look right.");
  if (a.returnDeadline && !isIsoDate(a.returnDeadline)) throw new UserError("That return deadline doesn't look right.");
  if (a.qtyPurchased != null && (!Number.isInteger(a.qtyPurchased) || a.qtyPurchased < 0 || a.qtyPurchased > 100000)) throw new UserError("How many items should be a whole number.");
}

// ---------- suppliers ----------

export async function listSuppliers(tx: Tx): Promise<{ id: string; name: string }[]> {
  return tx<{ id: string; name: string }[]>`select id, name from suppliers order by lower(name)`;
}

/** Find a supplier by name (ignoring capitals and extra spaces) or create it. Returns null for a blank name. */
export async function findOrCreateSupplier(tx: Tx, name: string | null | undefined): Promise<string | null> {
  const n = clean(name);
  if (!n) return null;
  if (n.length > 120) throw new UserError("That supplier name is too long.");
  const hit = (await tx`select id from suppliers where lower(name) = lower(${n}) limit 1`)[0];
  if (hit) return hit.id as string;
  return (await tx`insert into suppliers (name) values (${n}) returning id`)[0].id as string;
}

// ---------- purchases ----------

export async function createPurchase(tx: Tx, a: PurchaseInput, userId?: string | null): Promise<{ id: string; lotCode: string; totalCents: number | null }> {
  checkCommon(a);
  const amt = resolveAmounts(a);
  const supplierId = await findOrCreateSupplier(tx, a.supplierName);
  const row = (await tx`
    insert into purchase_lots (supplier_id, purchase_date, merchandise_cents, shipping_cents, tax_cents, discount_cents, qty_purchased,
                               payment_method, cost_basis, return_eligible, return_deadline, notes, created_by)
    values (${supplierId}, ${a.purchaseDate || null}::date, ${amt.merchandiseCents}, ${amt.shippingCents}, ${amt.taxCents}, ${amt.discountCents}, ${a.qtyPurchased ?? null},
            ${clean(a.paymentMethod)}, ${a.costBasis}, ${!!a.returnEligible}, ${a.returnEligible && a.returnDeadline ? a.returnDeadline : null}::date, ${clean(a.notes)}, ${userId ?? null})
    returning id, lot_code, total_landed_cents`)[0];
  return { id: row.id, lotCode: row.lot_code, totalCents: row.total_landed_cents === null ? null : Number(row.total_landed_cents) };
}

/** Edit a purchase, then re-spread its cost across its items so item costs always follow the purchase. */
export async function updatePurchase(tx: Tx, lotId: string, a: PurchaseInput, userId?: string | null, o: { reason?: string | null } = {}): Promise<{ totalCents: number | null; itemsRecosted: number }> {
  if (o.reason?.trim()) return withCorrection(tx, { entity: "purchase_lots", entityId: lotId, action: "edit", reason: o.reason, userId }, () => updatePurchase(tx, lotId, a, userId));
  checkCommon(a);
  const amt = resolveAmounts(a);
  const supplierId = await findOrCreateSupplier(tx, a.supplierName);
  const row = (await tx`
    update purchase_lots set supplier_id = ${supplierId}, purchase_date = ${a.purchaseDate || null}::date,
      merchandise_cents = ${amt.merchandiseCents}, shipping_cents = ${amt.shippingCents}, tax_cents = ${amt.taxCents}, discount_cents = ${amt.discountCents},
      qty_purchased = ${a.qtyPurchased ?? null}, payment_method = ${clean(a.paymentMethod)}, cost_basis = ${a.costBasis},
      return_eligible = ${!!a.returnEligible}, return_deadline = ${a.returnEligible && a.returnDeadline ? a.returnDeadline : null}::date, notes = ${clean(a.notes)}
    where id = ${lotId} returning total_landed_cents`)[0];
  if (!row) throw new UserError("Purchase not found.");
  const r = await allocateLotCosts(tx, lotId, userId);
  return { totalCents: row.total_landed_cents === null ? null : Number(row.total_landed_cents), itemsRecosted: r.items };
}

/**
 * Delete a purchase that was entered by mistake. Only when it has no items: move or remove its items first, so no
 * item is ever left pointing at nothing. Its receipts go back to the "not matched yet" list and any bank line matched
 * to it is freed. The change history keeps the deleted purchase and the reason.
 */
export async function deletePurchase(tx: Tx, lotId: string, o: CorrectionOpts): Promise<{ receiptsReleased: number }> {
  const lot = (await tx`select id, lot_code from purchase_lots where id = ${lotId} for update`)[0];
  if (!lot) throw new UserError("Purchase not found.");
  const n = (await tx`select count(*)::int as n from items where lot_id = ${lotId} and status <> 'removed'`)[0].n as number;
  if (n > 0) throw new UserError(`This purchase still has ${n} ${n === 1 ? "item" : "items"} in it. Take the items out of it first (or move them to the right purchase), then delete it.`);
  return withCorrection(tx, { entity: "purchase_lots", entityId: lotId, action: "delete", reason: o.reason, userId: o.userId }, async () => {
    await tx`update items set lot_id = null where lot_id = ${lotId}`; // only "removed" label rows can be left
    const docs = await tx`update documents set lot_id = null, extract_status = case when extract_status = 'verified' then 'extracted' else extract_status end, verified_by = null, verified_at = null where lot_id = ${lotId} returning id`;
    await tx`update bank_transactions set matched_kind = null, matched_id = null, match_split = false, match_reason = null where matched_kind = 'purchase_lot' and matched_id = ${lotId}`;
    await tx`delete from purchase_lots where id = ${lotId}`;
    return { receiptsReleased: docs.length };
  });
}

/**
 * Correct one item's cost at any time, including after it sold (the cost on its sale follows). If the item belongs
 * to a purchase, the rest of that purchase's cost is re-spread over its other items so the purchase still adds up.
 */
export async function correctItemCost(tx: Tx, itemId: string, cents: number | null, status: CostBasis, o: CorrectionOpts): Promise<{ lotId: string | null }> {
  const it = (await tx`select id, lot_id from items where id = ${itemId}`)[0];
  if (!it) throw new UserError("Item not found.");
  if (status !== "unknown" && (cents === null || !Number.isSafeInteger(cents) || cents < 0)) throw new UserError("Enter a cost, or mark it unknown.");
  await withCorrection(tx, { entity: "item_costs", entityId: itemId, action: "cost", reason: o.reason, userId: o.userId }, async () => {
    await setItemCost(tx, itemId, cents, status, o.userId);
    if (it.lot_id) await allocateLotCosts(tx, it.lot_id, o.userId);
  });
  return { lotId: (it.lot_id as string | null) ?? null };
}

export type PurchaseRow = {
  id: string; lot_code: string; supplier_name: string | null; purchase_date: string | null;
  total_landed_cents: number | null; cost_basis: CostBasis; qty_purchased: number | null; items_count: number; items_unknown: number;
  return_eligible: boolean; return_deadline: string | null; return_days_left: number | null; receipts: number; status: string;
};

export type PurchaseFilter = { q?: string | null; /** "unknown" = cost unknown, "estimated", "no_receipt", "returnable" */ show?: string | null };
function purchaseWhere(tx: Tx, o: PurchaseFilter) {
  const q = clean(o.q);
  return tx`where true
    ${q ? tx`and (s.name ilike ${"%" + q + "%"} or l.lot_code ilike ${"%" + q + "%"} or l.notes ilike ${"%" + q + "%"})` : tx``}
    ${o.show === "unknown" ? tx`and l.cost_basis = 'unknown'` : o.show === "estimated" ? tx`and l.cost_basis = 'estimated'`
      : o.show === "no_receipt" ? tx`and not exists (select 1 from documents d where d.lot_id = l.id and d.duplicate_of is null)`
      : o.show === "returnable" ? tx`and l.return_eligible and l.return_deadline >= (now() at time zone coalesce((select value ->> 'timezone' from settings where key = 'business'), 'America/Chicago'))::date` : tx``}`;
}
/** One page of purchases, newest first, with the count of everything that matches. Search and filters run in the database. */
export async function listPurchasesPage(tx: Tx, o: PurchaseFilter & { page?: number | string | null; pageSize?: number | null } = {}): Promise<{ rows: PurchaseRow[]; total: number; page: number; pageSize: number; pages: number }> {
  const pageSize = Math.min(Math.max(Math.trunc(Number(o.pageSize ?? 50)) || 50, 1), 200); let page = Math.max(Math.trunc(Number(o.page ?? 1)) || 1, 1);
  const total = (await tx`select count(*)::int as n from purchase_lots l left join suppliers s on s.id = l.supplier_id ${purchaseWhere(tx, o)}`)[0].n as number;
  page = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
  const rows = await purchaseRows(tx, purchaseWhere(tx, o), pageSize, (page - 1) * pageSize);
  return { rows, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}
/** Purchases, newest first. Kept for callers that pass a limit; screens use listPurchasesPage. */
export async function listPurchases(tx: Tx, o: { q?: string | null; limit?: number } = {}): Promise<PurchaseRow[]> {
  return purchaseRows(tx, purchaseWhere(tx, o), Math.min(o.limit ?? 200, 1000), 0);
}
async function purchaseRows(tx: Tx, where: ReturnType<typeof purchaseWhere>, limit: number, offset: number): Promise<PurchaseRow[]> {
  const rows = await tx<PurchaseRow[]>`
    select l.id, l.lot_code, s.name as supplier_name, l.purchase_date::text as purchase_date, l.total_landed_cents, l.cost_basis, l.qty_purchased,
      l.return_eligible, l.return_deadline::text as return_deadline, (l.return_deadline - (now() at time zone coalesce((select value ->> 'timezone' from settings where key = 'business'), 'America/Chicago'))::date)::int as return_days_left, l.status,
      (select count(*)::int from items i where i.lot_id = l.id and i.status not in ${tx(REAL_ITEM)}) as items_count,
      (select count(*)::int from items i join item_costs c on c.item_id = i.id where i.lot_id = l.id and i.status not in ${tx(REAL_ITEM)} and c.cost_status = 'unknown') as items_unknown,
      (select count(*)::int from documents d where d.lot_id = l.id and d.duplicate_of is null) as receipts
    from purchase_lots l left join suppliers s on s.id = l.supplier_id
    ${where}
    order by l.purchase_date desc nulls last, l.lot_seq desc limit ${limit} offset ${offset}`;
  return [...rows];
}

export type PurchaseItem = {
  id: string; item_code: string; display_name: string; status: string; size: string | null; color: string | null; photo_path: string | null;
  retail_cents: number | null; cost_cents: number | null; cost_status: CostBasis; method: string | null;
};
export type PurchaseDoc = { id: string; kind: string; filename: string | null; mime: string | null; storage_path: string; extract_status: string; extracted: Record<string, unknown> | null; created_at: Date };

export async function getPurchase(tx: Tx, lotId: string) {
  const lot = (await tx`
    select l.id, l.lot_code, l.supplier_id, s.name as supplier_name, l.purchase_date::text as purchase_date,
           l.merchandise_cents, l.shipping_cents, l.tax_cents, l.discount_cents, l.total_landed_cents, l.qty_purchased, l.qty_received,
           l.payment_method, l.allocation_method, l.cost_basis, l.return_eligible, l.return_deadline::text as return_deadline,
           (l.return_deadline - (now() at time zone coalesce((select value ->> 'timezone' from settings where key = 'business'), 'America/Chicago'))::date)::int as return_days_left, l.status, l.notes
    from purchase_lots l left join suppliers s on s.id = l.supplier_id where l.id = ${lotId}`)[0];
  if (!lot) return null;
  const items = await tx<PurchaseItem[]>`
    select i.id, i.item_code, i.display_name, i.status, i.size, i.color, i.photo_path, p.retail_cents, c.cost_cents, c.cost_status, c.method
    from v_items i join item_costs c on c.item_id = i.id left join products p on p.id = i.product_id
    where i.lot_id = ${lotId} and i.status not in ${tx(REAL_ITEM)} order by i.item_seq`;
  const documents = await tx<PurchaseDoc[]>`
    select id, kind, filename, mime, storage_path, extract_status, extracted, created_at from documents
    where lot_id = ${lotId} and duplicate_of is null order by created_at`;
  return { lot, items, documents, check: costCheck(lot.total_landed_cents === null ? null : Number(lot.total_landed_cents), items) };
}

/** Does the cost on the items add up to the purchase total, to the cent? */
export function costCheck(totalCents: number | null, items: { cost_cents: number | null }[]) {
  const known = items.filter((i) => i.cost_cents !== null);
  const allocatedCents = known.reduce((s, i) => s + Number(i.cost_cents), 0);
  const unknownItems = items.length - known.length;
  const differenceCents = totalCents === null ? null : totalCents - allocatedCents;
  return { totalCents, allocatedCents, unknownItems, items: items.length, differenceCents, exact: totalCents !== null && items.length > 0 && unknownItems === 0 && differenceCents === 0 };
}

async function refreshReceived(tx: Tx, lotId: string) {
  await tx`update purchase_lots set qty_received = (select count(*) from items where lot_id = ${lotId} and status not in ${tx(REAL_ITEM)}) where id = ${lotId}`;
}

// ---------- cost allocation ----------

export type AllocationPreview = {
  requested: AllocationMethod; method: AllocationMethod; fellBack: boolean;
  totalCents: number | null; manualCents: number; poolCents: number | null;
  rows: { itemId: string; item_code: string; display_name: string; retailCents: number | null; currentCents: number | null; newCents: number | null; byHand: boolean }[];
  sumCents: number | null; exact: boolean; problem: string | null;
};

/**
 * Show what each item would cost under a method, without saving anything. Mirrors core.allocateLotCosts exactly
 * (same allocate() helper, same order, same treatment of costs set by hand), so the preview is what the button will do.
 */
export async function previewAllocation(tx: Tx, lotId: string, method?: AllocationMethod | null): Promise<AllocationPreview> {
  const lot = (await tx`select total_landed_cents, allocation_method, cost_basis from purchase_lots where id = ${lotId}`)[0];
  if (!lot) throw new UserError("Purchase not found.");
  const requested = (method ?? lot.allocation_method) as AllocationMethod;
  if (!["equal", "by_retail", "manual"].includes(requested)) throw new UserError("Choose how to split the cost.");
  const items = await tx`
    select i.id, i.item_code, i.display_name, p.retail_cents, c.method, c.cost_cents
    from v_items i join item_costs c on c.item_id = i.id left join products p on p.id = i.product_id
    where i.lot_id = ${lotId} and i.status not in ${tx(REAL_ITEM)} order by i.item_seq`;
  const total = lot.total_landed_cents === null ? null : Number(lot.total_landed_cents);
  const row = (i: (typeof items)[number], newCents: number | null) => ({
    itemId: i.id as string, item_code: i.item_code as string, display_name: i.display_name as string,
    retailCents: i.retail_cents === null ? null : Number(i.retail_cents), currentCents: i.cost_cents === null ? null : Number(i.cost_cents), newCents, byHand: i.method === "manual",
  });
  const manualCents = items.filter((i) => i.method === "manual").reduce((s, i) => s + Number(i.cost_cents ?? 0), 0);
  const auto = items.filter((i) => i.method !== "manual");
  if (total === null || lot.cost_basis === "unknown") {
    return { requested, method: requested, fellBack: false, totalCents: null, manualCents, poolCents: null,
      rows: items.map((i) => row(i, i.method === "manual" ? Number(i.cost_cents) : null)), sumCents: null, exact: false, problem: null };
  }
  const finish = (m: AllocationMethod, fellBack: boolean, rows: AllocationPreview["rows"], problem: string | null): AllocationPreview => {
    const all = rows.every((r) => r.newCents !== null);
    const sum = rows.reduce((s, r) => s + (r.newCents ?? 0), 0);
    return { requested, method: m, fellBack, totalCents: total, manualCents, poolCents: total - manualCents, rows, sumCents: sum, exact: rows.length > 0 && all && sum === total, problem };
  };
  if (requested === "manual" || !auto.length) return finish(requested, false, items.map((i) => row(i, i.cost_cents === null ? null : Number(i.cost_cents))), null);
  const pool = total - manualCents;
  if (pool < 0) return finish(requested, false, items.map((i) => row(i, i.method === "manual" ? Number(i.cost_cents) : null)), "The costs you set by hand add up to more than this purchase's total.");
  let m: AllocationMethod = requested, fellBack = false;
  let weights: number[];
  if (m === "by_retail" && auto.every((i) => Number(i.retail_cents ?? 0) > 0)) weights = auto.map((i) => Number(i.retail_cents));
  else { if (m === "by_retail") { m = "equal"; fellBack = true; } weights = auto.map(() => 1); }
  const parts = allocate(pool, weights);
  const byId = new Map(auto.map((i, k) => [i.id as string, parts[k]]));
  return finish(m, fellBack, items.map((i) => row(i, i.method === "manual" ? Number(i.cost_cents) : (byId.get(i.id) as number))), null);
}

async function linkCostSource(tx: Tx, lotId: string) {
  const doc = (await tx`select id from documents where lot_id = ${lotId} and duplicate_of is null order by created_at limit 1`)[0];
  if (!doc) return;
  const ids = (await tx`select c.item_id from item_costs c join items i on i.id = c.item_id where i.lot_id = ${lotId} and c.source_document_id is null and c.cost_status <> 'unknown'`).map((r) => r.item_id as string);
  // the trigger that keeps sold items' cost in step only fires on cost changes, so this bookkeeping link changes no numbers
  if (ids.length) await tx`update item_costs set source_document_id = ${doc.id} where item_id in ${tx(ids)}`;
}

/** Save the chosen split method on the purchase and run the shared allocation. Returns the after-the-fact check. */
export async function applyAllocation(tx: Tx, lotId: string, method: AllocationMethod, userId?: string | null) {
  if (!["equal", "by_retail", "manual"].includes(method)) throw new UserError("Choose how to split the cost.");
  const hit = await tx`update purchase_lots set allocation_method = ${method} where id = ${lotId} returning id`;
  if (!hit.length) throw new UserError("Purchase not found.");
  const r = await allocateLotCosts(tx, lotId, userId);
  await linkCostSource(tx, lotId);
  const items = await tx<{ cost_cents: number | null }[]>`select c.cost_cents from item_costs c join items i on i.id = c.item_id where i.lot_id = ${lotId} and i.status not in ${tx(REAL_ITEM)}`;
  return { ...r, requested: method, fellBack: method === "by_retail" && r.method === "equal", check: costCheck(r.totalCents, items) };
}

async function itemInLot(tx: Tx, lotId: string, itemId: string) {
  const it = (await tx`select id, item_code from items where id = ${itemId} and lot_id = ${lotId}`)[0];
  if (!it) throw new UserError("That item isn't part of this purchase.");
  return it;
}

/** Set one item's cost by hand, then re-spread what is left of the purchase across the other items. */
export async function overrideItemCost(tx: Tx, lotId: string, itemId: string, cents: number | null, status: CostBasis, userId?: string | null) {
  await itemInLot(tx, lotId, itemId);
  if (status !== "unknown" && (cents === null || !Number.isSafeInteger(cents) || cents < 0)) throw new UserError("Enter a cost, or mark it unknown.");
  await setItemCost(tx, itemId, cents, status, userId);
  return allocateLotCosts(tx, lotId, userId);
}

/** Undo a by-hand cost so the item goes back to sharing the purchase's cost like the others. */
export async function clearItemOverride(tx: Tx, lotId: string, itemId: string, userId?: string | null) {
  await itemInLot(tx, lotId, itemId);
  await setItemCost(tx, itemId, null, "unknown", userId);
  return allocateLotCosts(tx, lotId, userId);
}

// ---------- attaching existing items to a purchase ----------

/** Read "ITM-000012, 15, 20-30, ITM-40..ITM-45" into item numbers. */
export function parseItemCodes(input: string): { seqs: number[]; invalid: string[] } {
  const text = (input ?? "").toUpperCase().replace(/[–—…]/g, "-").replace(/\s+(TO|THROUGH|THRU)\s+/g, "..").replace(/\s*\.\.+\s*/g, "..").replace(/\s+-\s+/g, "-");
  const seqs = new Set<number>(); const invalid: string[] = [];
  for (const tok of text.split(/[\s,;]+/).filter(Boolean)) {
    let m: RegExpMatchArray | null;
    if ((m = tok.match(/^(?:ITM-?)?(\d{1,12})(?:\.\.|-)(?:ITM-?)?(\d{1,12})$/))) {
      const a = Number(m[1]), b = Number(m[2]);
      const lo = Math.min(a, b), hi = Math.max(a, b);
      if (hi - lo >= 5000) throw new UserError("That range is more than 5,000 items. Do it in smaller pieces.");
      for (let n = lo; n <= hi; n++) seqs.add(n);
    } else if ((m = tok.match(/^(?:ITM-?)?(\d{1,12})$/))) seqs.add(Number(m[1]));
    else invalid.push(tok);
  }
  if (seqs.size > 5000) throw new UserError("That's more than 5,000 items at once. Do it in smaller pieces.");
  return { seqs: [...seqs].sort((a, b) => a - b), invalid };
}

export type AttachResult = { attached: number; alreadyHere: number; inOtherPurchase: { item_code: string; lot_code: string }[]; notFound: string[]; notReady: string[]; costKnown: boolean };

/** Put existing items into a purchase by id and re-spread the purchase cost. Items in another purchase are left alone unless move is set. */
export async function attachItemIds(tx: Tx, lotId: string, itemIds: string[], userId?: string | null, o: { move?: boolean } = {}): Promise<AttachResult> {
  const lot = (await tx`select id, total_landed_cents, cost_basis from purchase_lots where id = ${lotId} for update`)[0];
  if (!lot) throw new UserError("Purchase not found.");
  const out: AttachResult = { attached: 0, alreadyHere: 0, inOtherPurchase: [], notFound: [], notReady: [], costKnown: lot.total_landed_cents !== null && lot.cost_basis !== "unknown" };
  if (!itemIds.length) return out;
  const rows = await tx`
    select i.id, i.item_code, i.status, i.lot_id, l.lot_code from items i left join purchase_lots l on l.id = i.lot_id where i.id in ${tx(itemIds)} order by i.item_seq`;
  const take: string[] = []; const oldLots = new Set<string>();
  for (const r of rows) {
    if (REAL_ITEM.includes(r.status)) out.notReady.push(r.item_code);
    else if (r.lot_id === lotId) out.alreadyHere++;
    else if (r.lot_id && !o.move) out.inOtherPurchase.push({ item_code: r.item_code, lot_code: r.lot_code });
    else { take.push(r.id); if (r.lot_id) oldLots.add(r.lot_id); }
  }
  if (take.length) {
    await tx`update items set lot_id = ${lotId} where id in ${tx(take)}`;
    out.attached = take.length;
    for (const old of oldLots) { await refreshReceived(tx, old); await allocateLotCosts(tx, old, userId); }
  }
  await refreshReceived(tx, lotId);
  await allocateLotCosts(tx, lotId, userId);
  await linkCostSource(tx, lotId);
  return out;
}

/** Same, from scanned or typed item numbers and ranges. */
export async function attachItems(tx: Tx, lotId: string, input: string, userId?: string | null, o: { move?: boolean } = {}): Promise<AttachResult> {
  const { seqs, invalid } = parseItemCodes(input);
  if (!seqs.length && !invalid.length) throw new UserError("Scan or type at least one item number.");
  const found = seqs.length ? await tx`select id, item_seq from items where item_seq in ${tx(seqs)}` : [];
  const have = new Set(found.map((f) => Number(f.item_seq)));
  const r = await attachItemIds(tx, lotId, found.map((f) => f.id as string), userId, o);
  r.notFound = [...invalid, ...seqs.filter((s) => !have.has(s)).map((s) => `ITM-${s < 1_000_000 ? String(s).padStart(6, "0") : s}`)];
  return r;
}

/** Take an item out of a purchase. Its share of the cost goes back to the remaining items; a cost set by hand stays with the item. */
export async function detachItem(tx: Tx, lotId: string, itemId: string, userId?: string | null) {
  await itemInLot(tx, lotId, itemId);
  await tx`update items set lot_id = null where id = ${itemId}`;
  const c = (await tx`select method from item_costs where item_id = ${itemId}`)[0];
  if (c?.method !== "manual") await setItemCost(tx, itemId, null, "unknown", userId);
  await refreshReceived(tx, lotId);
  await allocateLotCosts(tx, lotId, userId);
}

// ---------- receipts and other purchase documents ----------

export function sha256Hex(bytes: Uint8Array | Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

const EXT: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heic" };
/** Storage path for a new receipt file: documents/<yyyy>/<uuid>.<ext>. Returns null for a file type we don't keep. */
export function receiptPath(mime: string, filename: string | null | undefined, now = new Date()): { path: string; mime: string } | null {
  let m = (mime || "").toLowerCase();
  const fromName = (filename ?? "").split(".").pop()?.toLowerCase() ?? "";
  if (!EXT[m]) m = ({ pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", heif: "image/heic" } as Record<string, string>)[fromName] ?? "";
  if (!EXT[m]) return null;
  return { path: `documents/${now.getFullYear()}/${randomUUID()}.${EXT[m]}`, mime: m };
}

export type DocOriginal = { id: string; lot_id: string | null; lot_code: string | null; filename: string | null; storage_path: string; created_at: Date };
/** The first upload of a file with exactly these bytes, if there is one. */
export async function findOriginal(tx: Tx, sha256: string): Promise<DocOriginal | null> {
  return (await tx<DocOriginal[]>`
    select d.id, d.lot_id, l.lot_code, d.filename, d.storage_path, d.created_at from documents d left join purchase_lots l on l.id = d.lot_id
    where d.sha256 = ${sha256} and d.duplicate_of is null order by d.created_at limit 1`)[0] ?? null;
}

export type RegisterResult = { status: "created"; id: string } | { status: "duplicate"; id: string; original: DocOriginal };

/**
 * Record an uploaded receipt. If a file with identical bytes was uploaded before, nothing new becomes a purchase:
 * the attempt is recorded pointing at the original (duplicate_of) and the caller is told where the original is.
 */
export async function registerDocument(tx: Tx, a: { kind?: string; storagePath: string; filename?: string | null; mime?: string | null; sha256: string; aiConfigured: boolean; userId?: string | null }): Promise<RegisterResult> {
  const kind = (RECEIPT_KINDS as readonly string[]).includes(a.kind ?? "") ? (a.kind as string) : "receipt";
  const original = await findOriginal(tx, a.sha256);
  if (original) {
    const dup = (await tx`
      insert into documents (kind, storage_path, filename, mime, sha256, extract_status, duplicate_of, uploaded_by)
      values (${kind}, ${original.storage_path}, ${a.filename ?? null}, ${a.mime ?? null}, ${a.sha256}, 'failed', ${original.id}, ${a.userId ?? null}) returning id`)[0];
    return { status: "duplicate", id: dup.id, original };
  }
  const doc = (await tx`
    insert into documents (kind, storage_path, filename, mime, sha256, extract_status, uploaded_by)
    values (${kind}, ${a.storagePath}, ${a.filename ?? null}, ${a.mime ?? null}, ${a.sha256}, ${a.aiConfigured ? "pending" : "not_configured"}, ${a.userId ?? null}) returning id`)[0];
  return { status: "created", id: doc.id };
}

export type AiOutcome = { ok: true; data: ReceiptExtract; model: string } | { ok: false; reason: "not_configured" | "failed"; message: string };

/** Store what the AI read from a receipt as a suggestion. It is never used as fact until a person verifies it. */
export async function saveExtraction(tx: Tx, docId: string, r: AiOutcome): Promise<string> {
  const doc = (await tx`select id, extract_status, lot_id, duplicate_of from documents where id = ${docId} for update`)[0];
  if (!doc) throw new UserError("Receipt not found.");
  if (doc.extract_status === "verified" || doc.duplicate_of) return doc.extract_status;
  if (!r.ok) {
    const status = r.reason === "not_configured" ? "not_configured" : "failed";
    await tx`update documents set extract_status = ${status} where id = ${docId}`;
    return status;
  }
  await tx`update documents set extract_status = 'extracted', extracted = ${tx.json({ ai: r.data, model: r.model } as never)} where id = ${docId}`;
  await tx`insert into ai_suggestions (kind, model, suggestion) values ('receipt', ${r.model}, ${tx.json({ document_id: docId, ...r.data } as never)})`;
  return "extracted";
}

export type DocumentRow = {
  id: string; kind: string; storage_path: string; filename: string | null; mime: string | null; sha256: string | null; lot_id: string | null; lot_code: string | null;
  extract_status: string; extracted: { ai?: ReceiptExtract; model?: string; verified?: Record<string, unknown> } | null;
  verified_by: string | null; verified_at: Date | null; duplicate_of: string | null; created_at: Date;
};
export async function getDocument(tx: Tx, id: string): Promise<DocumentRow | null> {
  return (await tx<DocumentRow[]>`
    select d.id, d.kind, d.storage_path, d.filename, d.mime, d.sha256, d.lot_id, l.lot_code, d.extract_status, d.extracted, d.verified_by, d.verified_at, d.duplicate_of, d.created_at
    from documents d left join purchase_lots l on l.id = d.lot_id where d.id = ${id}`)[0] ?? null;
}

/** Receipts that have been uploaded but are not attached to any purchase (or expense) yet. */
export async function listUnmatchedDocuments(tx: Tx) {
  return tx<{ id: string; kind: string; filename: string | null; mime: string | null; storage_path: string; extract_status: string; created_at: Date }[]>`
    select d.id, d.kind, d.filename, d.mime, d.storage_path, d.extract_status, d.created_at from documents d
    where d.lot_id is null and d.duplicate_of is null and d.kind in ${tx([...RECEIPT_KINDS])}
      and not exists (select 1 from expenses e where e.document_id = d.id)
    order by d.created_at desc`;
}
/** One page of receipts that aren't attached to a purchase yet, with the full count. */
export async function listUnmatchedDocumentsPage(tx: Tx, o: { page?: number | string | null; pageSize?: number | null } = {}) {
  const pageSize = Math.min(Math.max(Math.trunc(Number(o.pageSize ?? 30)) || 30, 1), 200); let page = Math.max(Math.trunc(Number(o.page ?? 1)) || 1, 1);
  const cond = tx`d.lot_id is null and d.duplicate_of is null and d.kind in ${tx([...RECEIPT_KINDS])} and not exists (select 1 from expenses e where e.document_id = d.id)`;
  const total = (await tx`select count(*)::int as n from documents d where ${cond}`)[0].n as number;
  page = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
  const rows = await tx<{ id: string; kind: string; filename: string | null; mime: string | null; storage_path: string; extract_status: string; created_at: Date }[]>`
    select d.id, d.kind, d.filename, d.mime, d.storage_path, d.extract_status, d.created_at from documents d where ${cond}
    order by d.created_at desc, d.id limit ${pageSize} offset ${(page - 1) * pageSize}`;
  return { rows: [...rows], total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}

export type ProbableDuplicate = { id: string; lot_code: string; supplier_name: string; purchase_date: string; total_landed_cents: number };
/** Purchases that look like the same real-world purchase: same supplier, same date and same total. A warning, not a verdict. */
export async function probableDuplicates(tx: Tx, a: { supplierName?: string | null; purchaseDate?: string | null; totalCents?: number | null; excludeLotId?: string | null }): Promise<ProbableDuplicate[]> {
  const name = clean(a.supplierName);
  if (!name || !a.purchaseDate || !isIsoDate(a.purchaseDate) || a.totalCents == null) return [];
  return tx<ProbableDuplicate[]>`
    select l.id, l.lot_code, s.name as supplier_name, l.purchase_date::text as purchase_date, l.total_landed_cents
    from purchase_lots l join suppliers s on s.id = l.supplier_id
    where lower(s.name) = lower(${name}) and l.purchase_date = ${a.purchaseDate}::date and l.total_landed_cents = ${a.totalCents}
      ${a.excludeLotId ? tx`and l.id <> ${a.excludeLotId}` : tx``}
    order by l.lot_seq`;
}

export type ReceiptLine = { description: string; quantity: number | null; unitPriceCents: number | null };
export type VerifyInput = {
  purchase: PurchaseInput; lines?: ReceiptLine[]; kind?: string;
  /** what she decided when warned about a probable duplicate: make a new purchase anyway, or attach this receipt to the existing one */
  decision?: "new" | { attachTo: string } | null;
};
export type VerifyResult =
  | { status: "created"; lotId: string; lotCode: string; totalCents: number | null }
  | { status: "attached"; lotId: string }
  | { status: "probable_duplicate"; matches: ProbableDuplicate[] };

async function lockOpenDocument(tx: Tx, docId: string) {
  const doc = (await tx`select id, lot_id, extract_status, extracted, duplicate_of from documents where id = ${docId} for update`)[0];
  if (!doc) throw new UserError("Receipt not found.");
  if (doc.duplicate_of) throw new UserError("This is a copy of a receipt you already uploaded, so it can't become a second purchase.");
  if (doc.lot_id) throw new UserError("This receipt is already attached to a purchase.");
  return doc;
}

/**
 * The only way a receipt becomes a purchase: a person has looked at the numbers and confirmed them.
 * AI output is never turned into a purchase on its own.
 */
export async function verifyReceipt(tx: Tx, docId: string, a: VerifyInput, userId: string): Promise<VerifyResult> {
  if (!userId) throw new UserError("Sign in to verify a receipt.");
  const doc = await lockOpenDocument(tx, docId);
  if (a.decision && typeof a.decision === "object") {
    await attachDocumentToPurchase(tx, docId, a.decision.attachTo, userId);
    return { status: "attached", lotId: a.decision.attachTo };
  }
  checkCommon(a.purchase);
  const amt = resolveAmounts(a.purchase);
  if (a.decision !== "new") {
    const matches = await probableDuplicates(tx, { supplierName: a.purchase.supplierName, purchaseDate: a.purchase.purchaseDate, totalCents: amt.totalCents });
    if (matches.length) return { status: "probable_duplicate", matches };
  }
  const lines = (a.lines ?? []).filter((l) => clean(l.description) || l.quantity != null || l.unitPriceCents != null)
    .map((l) => ({ description: clean(l.description) ?? "", quantity: l.quantity ?? null, unit_price_cents: l.unitPriceCents ?? null }));
  for (const l of lines) {
    if (l.quantity !== null && (!Number.isInteger(l.quantity) || l.quantity < 0)) throw new UserError("Line quantities should be whole numbers.");
    if (l.unit_price_cents !== null && (!Number.isSafeInteger(l.unit_price_cents) || l.unit_price_cents < 0)) throw new UserError("Line prices can't be negative.");
  }
  const lineQty = lines.reduce((s, l) => s + (l.quantity ?? 0), 0);
  const purchase: PurchaseInput = { ...a.purchase, qtyPurchased: a.purchase.qtyPurchased ?? (lineQty > 0 ? lineQty : null) };
  const made = await createPurchase(tx, purchase, userId);
  const verified = {
    supplier: clean(a.purchase.supplierName), purchase_date: a.purchase.purchaseDate || null, cost_basis: a.purchase.costBasis,
    merchandise_cents: amt.merchandiseCents, shipping_cents: amt.shippingCents, tax_cents: amt.taxCents, discount_cents: amt.discountCents, total_cents: amt.totalCents,
    payment_method: clean(a.purchase.paymentMethod), lines,
  };
  const extracted = { ...((doc.extracted as Record<string, unknown> | null) ?? {}), verified };
  const kind = (RECEIPT_KINDS as readonly string[]).includes(a.kind ?? "") ? tx`, kind = ${a.kind as string}` : tx``;
  await tx`update documents set lot_id = ${made.id}, extract_status = 'verified', verified_by = ${userId}, verified_at = now(), extracted = ${tx.json(extracted as never)} ${kind} where id = ${docId}`;
  // close out the AI suggestion: accepted as-is, or accepted with her corrections
  const ai = (doc.extracted as { ai?: ReceiptExtract } | null)?.ai;
  if (ai) {
    const same = (clean(ai.supplier?.value as string | null)?.toLowerCase() ?? null) === (verified.supplier?.toLowerCase() ?? null)
      && (ai.purchase_date?.value ?? null) === verified.purchase_date && (ai.total_cents?.value ?? null) === verified.total_cents
      && (ai.shipping_cents?.value ?? 0) === verified.shipping_cents && (ai.tax_cents?.value ?? 0) === verified.tax_cents && (ai.discount_cents?.value ?? 0) === verified.discount_cents;
    await tx`update ai_suggestions set status = ${same ? "accepted" : "partially_accepted"}, reviewed_by = ${userId}, reviewed_at = now()
             where kind = 'receipt' and status = 'pending' and suggestion ->> 'document_id' = ${docId}`;
  }
  return { status: "created", lotId: made.id, lotCode: made.lotCode, totalCents: made.totalCents };
}

/** Attach a receipt to a purchase that already exists. She is confirming by hand that this paper belongs to that purchase. */
export async function attachDocumentToPurchase(tx: Tx, docId: string, lotId: string, userId: string) {
  await lockOpenDocument(tx, docId);
  if (!(await tx`select 1 from purchase_lots where id = ${lotId}`).length) throw new UserError("Purchase not found.");
  await tx`update documents set lot_id = ${lotId}, extract_status = 'verified', verified_by = ${userId}, verified_at = now() where id = ${docId}`;
  await tx`update ai_suggestions set status = 'rejected', reviewed_by = ${userId}, reviewed_at = now() where kind = 'receipt' and status = 'pending' and suggestion ->> 'document_id' = ${docId}`;
  await linkCostSource(tx, lotId);
}

/** Remove a receipt that was uploaded by mistake and never attached to anything. The stored file itself is kept. */
export async function discardDocument(tx: Tx, docId: string) {
  const doc = (await tx`select id, lot_id from documents where id = ${docId} for update`)[0];
  if (!doc) throw new UserError("Receipt not found.");
  if (doc.lot_id) throw new UserError("This receipt is attached to a purchase, so it stays with it.");
  await tx`update ai_suggestions set status = 'rejected', reviewed_at = now() where kind = 'receipt' and status = 'pending' and suggestion ->> 'document_id' = ${docId}`;
  await tx`delete from documents where duplicate_of = ${docId}`;
  await tx`delete from documents where id = ${docId}`;
}

// ---------- cost reconciliation queue ----------

export type CostProgress = { verified: number; estimated: number; unknown: number; total: number; setAside: number };
export async function costProgress(tx: Tx): Promise<CostProgress> {
  const r = (await tx`
    select count(*) filter (where c.cost_status = 'verified')::int as verified, count(*) filter (where c.cost_status = 'estimated')::int as estimated,
           count(*) filter (where c.cost_status = 'unknown')::int as unknown, count(*)::int as total,
           count(*) filter (where c.cost_status = 'unknown' and exists (select 1 from cost_review_skips k where k.item_id = i.id))::int as set_aside
    from items i join item_costs c on c.item_id = i.id where i.status not in ${tx(REAL_ITEM)}`)[0];
  return { verified: r.verified, estimated: r.estimated, unknown: r.unknown, total: r.total, setAside: r.set_aside };
}

export type CostGroupBy = "purchase" | "product" | "name";
export type CostGroup = { key: string; label: string; sub: string | null; count: number; sold: number; itemIds: string[]; sampleCodes: string[]; photo_path: string | null; lotId: string | null };

const QUEUE_KEY = (tx: Tx, groupBy: CostGroupBy) => groupBy === "purchase" ? tx`'lot:' || coalesce(i.lot_id::text, 'none')`
  : groupBy === "product" ? tx`'product:' || coalesce(i.product_id::text, 'none')` : tx`'name:' || lower(coalesce(i.display_name, 'Unidentified item'))`;
const QUEUE_FROM = (tx: Tx) => tx`
    from v_items i join item_costs c on c.item_id = i.id
    left join purchase_lots l on l.id = i.lot_id left join suppliers s on s.id = l.supplier_id
    where c.cost_status = 'unknown' and i.status not in ${tx(REAL_ITEM)}
      and not exists (select 1 from cost_review_skips k where k.item_id = i.id)`;

export type CostGroupSummary = Omit<CostGroup, "itemIds">;
/**
 * One page of the cost queue. Grouping, counting and sorting all happen in the database, so every item with an
 * unknown cost is in some group however many there are. total = groups, items = items across all groups.
 */
export async function costQueuePage(tx: Tx, groupBy: CostGroupBy = "purchase", o: { page?: number | string | null; pageSize?: number | null } = {}): Promise<{ rows: CostGroupSummary[]; total: number; items: number; page: number; pageSize: number; pages: number }> {
  const pageSize = Math.min(Math.max(Math.trunc(Number(o.pageSize ?? 25)) || 25, 1), 100); let page = Math.max(Math.trunc(Number(o.page ?? 1)) || 1, 1);
  const c = (await tx`select count(distinct ${QUEUE_KEY(tx, groupBy)})::int as groups, count(*)::int as items ${QUEUE_FROM(tx)}`)[0];
  page = Math.min(page, Math.max(1, Math.ceil((c.groups as number) / pageSize)));
  const rows = await tx`
    select ${QUEUE_KEY(tx, groupBy)} as key, count(*)::int as n, count(*) filter (where i.status in ('sold','shipped'))::int as sold,
           (array_agg(i.item_code order by i.item_seq))[1:3] as sample, (array_agg(i.photo_path order by i.item_seq) filter (where i.photo_path is not null))[1] as photo_path,
           max(i.lot_id::text) as lot_id, max(l.lot_code) as lot_code, max(s.name) as supplier_name, max(l.purchase_date)::text as purchase_date,
           max(i.product_id::text) as product_id, max(i.brand) as brand, max(i.display_name) as display_name
    ${QUEUE_FROM(tx)} group by 1
    order by (count(*) filter (where i.status in ('sold','shipped')) > 0) desc, count(*) desc, 1 limit ${pageSize} offset ${(page - 1) * pageSize}`;
  const out = rows.map((r): CostGroupSummary => {
    let label: string, sub: string | null = null;
    if (groupBy === "purchase") { label = r.lot_id ? `${r.supplier_name ?? "Purchase"} ${r.purchase_date ? `on ${fmtDate(r.purchase_date)}` : ""}`.trim() : "Not linked to a purchase yet"; sub = r.lot_id ? (r.lot_code as string) : null; }
    else if (groupBy === "product") label = r.product_id ? [r.brand, r.display_name].filter(Boolean).join(" ") : "Not matched to a product yet";
    else label = String(r.display_name ?? "Unidentified item");
    return { key: r.key as string, label, sub, count: r.n as number, sold: r.sold as number, sampleCodes: (r.sample as string[]) ?? [], photo_path: (r.photo_path as string | null) ?? null, lotId: groupBy === "purchase" ? ((r.lot_id as string | null) ?? null) : null };
  });
  return { rows: out, total: c.groups as number, items: c.items as number, page, pageSize, pages: Math.max(1, Math.ceil((c.groups as number) / pageSize)) };
}

/** Items with no known cost, grouped so one decision can settle many items at once. Items she set aside are left out. Every group, with its item ids; screens use costQueuePage. */
export async function costQueue(tx: Tx, groupBy: CostGroupBy = "purchase"): Promise<CostGroup[]> {
  const rows = await tx`
    select i.id, i.item_code, i.status, i.lot_id, l.lot_code, s.name as supplier_name, l.purchase_date::text as purchase_date,
           i.product_id, i.display_name, i.brand, i.photo_path
    ${QUEUE_FROM(tx)}
    order by i.item_seq`;
  const groups = new Map<string, CostGroup>();
  for (const r of rows) {
    let key: string, label: string, sub: string | null = null;
    if (groupBy === "purchase") {
      key = r.lot_id ? `lot:${r.lot_id}` : "lot:none";
      label = r.lot_id ? `${r.supplier_name ?? "Purchase"} ${r.purchase_date ? `on ${r.purchase_date}` : ""}`.trim() : "Not linked to a purchase yet";
      sub = r.lot_id ? r.lot_code : null;
    } else if (groupBy === "product") {
      key = r.product_id ? `product:${r.product_id}` : "product:none";
      label = r.product_id ? [r.brand, r.display_name].filter(Boolean).join(" ") : "Not matched to a product yet";
    } else {
      const name = String(r.display_name ?? "Unidentified item");
      key = `name:${name.toLowerCase()}`; label = name;
    }
    let g = groups.get(key);
    if (!g) { g = { key, label, sub, count: 0, sold: 0, itemIds: [], sampleCodes: [], photo_path: null, lotId: groupBy === "purchase" ? (r.lot_id ?? null) : null }; groups.set(key, g); }
    g.count++; g.itemIds.push(r.id);
    if (["sold", "shipped"].includes(r.status)) g.sold++;
    if (g.sampleCodes.length < 3) g.sampleCodes.push(r.item_code);
    if (!g.photo_path && r.photo_path) g.photo_path = r.photo_path;
  }
  // sold items first (their profit is waiting on this), then the biggest groups
  return [...groups.values()].sort((a, b) => (b.sold > 0 ? 1 : 0) - (a.sold > 0 ? 1 : 0) || b.count - a.count || a.label.localeCompare(b.label));
}

async function groupIds(tx: Tx, groupBy: CostGroupBy, key: string): Promise<string[]> {
  const ids = (await tx`select i.id ${QUEUE_FROM(tx)} and ${QUEUE_KEY(tx, groupBy)} = ${key} order by i.item_seq`).map((r) => r.id as string);
  if (!ids.length) throw new UserError("That group has already been taken care of.");
  return ids;
}

/**
 * Give every item in a queue group a cost. mode "each" applies the amount to each item; mode "total" splits one amount
 * across the group so the parts add up to it exactly. Status says whether she knows it (verified) or is estimating.
 */
export async function setGroupCost(tx: Tx, groupBy: CostGroupBy, key: string, a: { cents: number; mode: "each" | "total"; status: "verified" | "estimated" }, userId?: string | null) {
  if (!Number.isSafeInteger(a.cents) || a.cents < 0) throw new UserError("Enter a cost.");
  if (a.status !== "verified" && a.status !== "estimated") throw new UserError("Choose whether this is exact or a best guess.");
  const ids = await groupIds(tx, groupBy, key);
  const parts = a.mode === "total" ? allocate(a.cents, ids.map(() => 1)) : ids.map(() => a.cents);
  for (let k = 0; k < ids.length; k++) await setItemCost(tx, ids[k], parts[k], a.status, userId);
  return { items: ids.length, totalCents: parts.reduce((s, p) => s + p, 0) };
}

/** Link every item in a queue group to a purchase; the purchase's cost is then spread across its items. */
export async function assignGroupToPurchase(tx: Tx, groupBy: CostGroupBy, key: string, lotId: string, userId?: string | null) {
  return attachItemIds(tx, lotId, await groupIds(tx, groupBy, key), userId);
}

/** "Still unknown": set a group aside so it stops coming up. The cost stays unknown, it is not turned into zero. */
export async function skipGroup(tx: Tx, groupBy: CostGroupBy, key: string, userId?: string | null) {
  const ids = await groupIds(tx, groupBy, key);
  await tx`insert into cost_review_skips (item_id, skipped_by) select unnest(${ids}::uuid[]), ${userId ?? null} on conflict do nothing`;
  return { items: ids.length };
}
export async function bringBackSkipped(tx: Tx) {
  return (await tx`delete from cost_review_skips`).count;
}

/** Purchases she could link unknown-cost items to: the newest 300, or the newest 300 that match what she typed. */
export async function purchaseOptions(tx: Tx, q?: string | null) {
  const like = clean(q) ? `%${clean(q)}%` : null;
  return tx<{ id: string; lot_code: string; label: string; cost_basis: CostBasis }[]>`
    select l.id, l.lot_code, l.cost_basis,
      concat_ws(' · ', coalesce(s.name, 'No supplier'), l.purchase_date::text, l.lot_code) as label
    from purchase_lots l left join suppliers s on s.id = l.supplier_id
    ${like ? tx`where (s.name ilike ${like} or l.lot_code ilike ${like})` : tx``}
    order by l.purchase_date desc nulls last, l.lot_seq desc limit 300`;
}
export async function purchaseCount(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from purchase_lots`)[0].n as number;
}
