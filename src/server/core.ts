// Core business rules shared by every module. Every function takes a transaction that is already
// running as the signed-in user, so row level security applies. No Next.js imports here: these run in tests too.
import type { Tx } from "@/lib/db";
import { allocate, bp } from "@/lib/money";
import { classifyScan } from "@/lib/codes";

export class UserError extends Error { constructor(message: string) { super(message); this.name = "UserError"; } }

export type ItemRow = { id: string; item_code: string; item_seq: number; status: string };

// ---------- items ----------

/** Create physical item records. Each gets its own permanent ID from a database sequence, so IDs can never repeat. */
export async function createItems(tx: Tx, a: {
  count: number; productId?: string | null; variantId?: string | null; lotId?: string | null; quickName?: string | null;
  condition?: string | null; locationId?: string | null; status?: string; userId?: string | null; received?: boolean;
}): Promise<ItemRow[]> {
  if (!Number.isInteger(a.count) || a.count < 1 || a.count > 5000) throw new UserError("Choose between 1 and 5,000 items at a time.");
  const rows = await tx<ItemRow[]>`
    insert into items (product_id, variant_id, lot_id, quick_name, condition, location_id, status, created_by, received_at)
    select ${a.productId ?? null}, ${a.variantId ?? null}, ${a.lotId ?? null}, ${a.quickName ?? null}, ${a.condition ?? null},
           ${a.locationId ?? null}, ${a.status ?? "in_stock"}, ${a.userId ?? null}, ${a.received === false ? null : new Date()}
    from generate_series(1, ${a.count})
    returning id, item_code, item_seq, status`;
  return [...rows].sort((x, y) => x.item_seq - y.item_seq);
}

/** Reserve a run of IDs for preprinted labels. They become real items when a label is stuck on something and scanned. */
export function reserveLabels(tx: Tx, count: number, userId?: string | null) {
  return createItems(tx, { count, status: "reserved_label", userId, received: false });
}

/** Batch intake: one product, quantities per variant. Returns every item created. */
export async function createBatch(tx: Tx, a: {
  productId: string; lotId?: string | null; lines: { variantId: string | null; qty: number }[]; condition?: string | null; locationId?: string | null; userId?: string | null;
}): Promise<ItemRow[]> {
  const out: ItemRow[] = [];
  for (const line of a.lines) {
    if (line.qty <= 0) continue;
    out.push(...(await createItems(tx, { count: line.qty, productId: a.productId, variantId: line.variantId, lotId: a.lotId, condition: a.condition, locationId: a.locationId, userId: a.userId })));
  }
  if (!out.length) throw new UserError("Enter a quantity for at least one size or color.");
  if (a.lotId) await tx`update purchase_lots set qty_received = (select count(*) from items where lot_id = ${a.lotId}) where id = ${a.lotId}`;
  return out;
}

export async function moveItems(tx: Tx, itemIds: string[], locationId: string | null, reason = "move"): Promise<number> {
  if (!itemIds.length) return 0;
  await tx`select set_config('app.move_reason', ${reason}, true)`;
  const r = await tx`update items set location_id = ${locationId}, status = case when status = 'missing' then 'in_stock' else status end where id in ${tx(itemIds)} and location_id is distinct from ${locationId}`;
  return r.count;
}

export async function findLocation(tx: Tx, code: string) {
  return (await tx<{ id: string; code: string; name: string | null; capacity: number | null }[]>`select id, code, name, capacity from locations where upper(code) = upper(${code}) and not archived`)[0] ?? null;
}

/** Turn any scanned code into "what is this and where do I go". */
export async function resolveScan(tx: Tx, raw: string): Promise<{ kind: string; code: string; href: string | null; label: string; id?: string; status?: string }> {
  const { kind, value } = classifyScan(raw);
  if (kind === "item") {
    const r = (await tx`select id, item_code, status, display_name from v_items where item_code = ${value}`)[0];
    return r ? { kind, code: value, id: r.id, status: r.status, href: `/inventory/${value}`, label: r.status === "reserved_label" ? "New label, ready to attach" : r.display_name }
             : { kind: "unknown", code: value, href: null, label: "That item label isn't in the system yet." };
  }
  if (kind === "location") {
    const r = await findLocation(tx, value);
    return r ? { kind, code: r.code, id: r.id, href: `/locations/${encodeURIComponent(r.code)}`, label: r.name ?? `Bin ${r.code}` }
             : { kind: "unknown", code: value, href: `/locations?new=${encodeURIComponent(value)}`, label: `Bin ${value} doesn't exist yet.` };
  }
  if (kind === "lot") {
    const r = (await tx`select id, lot_code from lot_labels where lot_code = ${value}`)[0];
    return r ? { kind, code: value, id: r.id, href: `/purchases/${r.id}`, label: `Purchase ${value}` } : { kind: "unknown", code: value, href: null, label: "That purchase label isn't in the system." };
  }
  if (kind === "product") {
    const r = (await tx`select id, name from products where product_code = ${value}`)[0];
    return r ? { kind, code: value, id: r.id, href: `/products/${r.id}`, label: r.name } : { kind: "unknown", code: value, href: null, label: "That product isn't in the system." };
  }
  if (kind === "upc") {
    const r = (await tx`select id, name from products where upc = ${value} and not archived order by created_at limit 1`)[0];
    return r ? { kind: "product", code: value, id: r.id, href: `/add?product=${r.id}`, label: r.name } : { kind: "upc", code: value, href: `/add?upc=${value}`, label: "New barcode. Add it as a product." };
  }
  return { kind: "unknown", code: value, href: null, label: "Not sure what that code is." };
}

// ---------- costs ----------

/**
 * Spread a purchase's landed cost (merchandise + shipping + tax - discounts) across its items.
 * The parts always add up to the total exactly. Unknown stays unknown: no item is ever given a made-up zero.
 * Items whose cost was set by hand (method "manual") are left alone and their cost is taken out of the pool first.
 */
export async function allocateLotCosts(tx: Tx, lotId: string, userId?: string | null): Promise<{ items: number; totalCents: number | null; method: string }> {
  const lot = (await tx`select id, total_landed_cents, allocation_method, cost_basis from purchase_lots where id = ${lotId} for update`)[0];
  if (!lot) throw new UserError("Purchase not found.");
  const items = await tx<{ id: string; retail_cents: number | null; method: string | null; cost_cents: number | null }[]>`
    select i.id, p.retail_cents, c.method, c.cost_cents
    from items i join item_costs c on c.item_id = i.id left join products p on p.id = i.product_id
    where i.lot_id = ${lotId} and i.status not in ('reserved_label','removed') order by i.item_seq`;
  const auto = items.filter((i) => i.method !== "manual");
  if (lot.total_landed_cents === null || lot.cost_basis === "unknown") {
    if (auto.length) await tx`update item_costs set cost_cents = null, cost_status = 'unknown', method = null, updated_by = ${userId ?? null}, updated_at = now() where item_id in ${tx(auto.map((i) => i.id))}`;
    return { items: auto.length, totalCents: null, method: lot.allocation_method };
  }
  if (lot.allocation_method === "manual" || !auto.length) return { items: 0, totalCents: lot.total_landed_cents, method: lot.allocation_method };
  const manualTotal = items.filter((i) => i.method === "manual").reduce((s, i) => s + (i.cost_cents ?? 0), 0);
  const pool = lot.total_landed_cents - manualTotal;
  if (pool < 0) throw new UserError("The costs you set by hand add up to more than this purchase's total.");
  let method: string = lot.allocation_method;
  let weights: number[];
  if (method === "by_retail" && auto.every((i) => (i.retail_cents ?? 0) > 0)) weights = auto.map((i) => i.retail_cents as number);
  else { if (method === "by_retail") method = "equal"; weights = auto.map(() => 1); } // can't weight by retail without retail prices: fall back to an even split and say so
  const parts = allocate(pool, weights);
  const ids = auto.map((i) => i.id);
  await tx`
    update item_costs c set cost_cents = v.cents, cost_status = ${lot.cost_basis}, method = ${method}, updated_by = ${userId ?? null}, updated_at = now()
    from (select unnest(${ids}::uuid[]) as item_id, unnest(${parts}::bigint[]) as cents) v where c.item_id = v.item_id`;
  return { items: auto.length, totalCents: lot.total_landed_cents, method };
}

/**
 * Set one item's cost by hand, at any time, including after it sold: the cost on its sale (and on a write-off) follows.
 * Pass a reason to have the change kept as a correction with that reason in the change history.
 */
export async function setItemCost(tx: Tx, itemId: string, cents: number | null, status: "verified" | "estimated" | "unknown", userId?: string | null, opts?: { reason?: string | null }) {
  if (status === "unknown") cents = null;
  if (status !== "unknown" && (cents === null || cents < 0)) throw new UserError("Enter a cost, or mark it unknown.");
  const reason = opts?.reason?.trim();
  if (reason) await beginCorrection(tx, { entity: "item_costs", entityId: itemId, action: "cost", reason, userId });
  await tx`update item_costs set cost_cents = ${cents}, cost_status = ${status}, method = ${status === "unknown" ? null : "manual"}, updated_by = ${userId ?? null}, updated_at = now() where item_id = ${itemId}`;
  if (reason) await endCorrection(tx);
}

// ---------- corrections ----------

export type CorrectionOpts = { reason?: string | null; userId?: string | null };

/** Database errors raised on purpose for the person on screen (code RS001) become friendly messages. */
function friendly(e: unknown): never {
  const x = e as { code?: string; message?: string };
  if (x?.code === "RS001") throw new UserError(String(x.message ?? "That can't be done."));
  throw e;
}

/**
 * Start a correction: stores the reason she typed, and makes every change-history row written until endCorrection
 * carry that reason. Corrections never erase history; the before and after values stay in the change history.
 */
export async function beginCorrection(tx: Tx, c: { entity: string; entityId: string | null; action: string; reason: string | null | undefined; userId?: string | null }): Promise<string> {
  const reason = (c.reason ?? "").trim();
  if (!reason) throw new UserError("Add a short note saying why you're changing this. It's kept with the change history.");
  if (reason.length > 500) throw new UserError("Keep the reason under 500 characters.");
  const id = (await tx`insert into corrections (entity, entity_id, action, reason, created_by) values (${c.entity}, ${c.entityId}, ${c.action}, ${reason}, ${c.userId ?? null}) returning id`)[0].id as string;
  await tx`select set_config('app.correction_id', ${id}, true), set_config('app.change_reason', ${reason}, true)`;
  return id;
}
export async function endCorrection(tx: Tx): Promise<void> {
  await tx`select set_config('app.correction_id', '', true), set_config('app.change_reason', '', true)`;
}
/** Run fn as one correction with a typed reason. */
export async function withCorrection<T>(tx: Tx, c: { entity: string; entityId: string | null; action: string; reason: string | null | undefined; userId?: string | null }, fn: (correctionId: string) => Promise<T>): Promise<T> {
  const id = await beginCorrection(tx, c);
  try { return await fn(id); } finally { await endCorrection(tx).catch(() => {}); }
}

// ---------- the review queue ----------

/**
 * Put something the app could not classify in front of a person. Nothing is dropped and nothing is guessed.
 * Returns the id. With a dedupeKey, raising the same thing twice returns the first one's id and adds nothing.
 */
export async function raiseException(tx: Tx, e: { source: string; kind: string; summary: string; raw?: unknown; amountCents?: number | null; externalRef?: string | null; dedupeKey?: string | null }): Promise<string> {
  const source = (e.source ?? "").trim() || "manual", kind = (e.kind ?? "").trim() || "other";
  const summary = (e.summary ?? "").trim().slice(0, 1000) || "Something needs a look.";
  if (e.amountCents != null && !Number.isSafeInteger(e.amountCents)) throw new UserError("That amount doesn't look right.");
  const key = e.dedupeKey?.trim() || null;
  const made = await tx`
    insert into finance_exceptions (source, kind, summary, raw, amount_cents, external_ref, dedupe_key, created_by)
    values (${source}, ${kind}, ${summary}, ${e.raw === undefined || e.raw === null ? null : tx.json(e.raw as never)}, ${e.amountCents ?? null}, ${e.externalRef?.trim() || null}, ${key},
            nullif(current_setting('app.user_id', true), '')::uuid)
    on conflict (dedupe_key) do nothing returning id`;
  if (made.length) return made[0].id as string;
  return (await tx`select id from finance_exceptions where dedupe_key = ${key}`)[0].id as string;
}

/** Close a review item. A written resolution is required, whether it was fixed ("resolved") or set aside ("dismissed"). */
export async function resolveException(tx: Tx, id: string, r: { resolution: string; status?: "resolved" | "dismissed"; userId?: string | null; linkedEntity?: string | null; linkedId?: string | null; saleId?: string | null }): Promise<void> {
  const resolution = (r.resolution ?? "").trim();
  if (!resolution) throw new UserError("Write a short note on what you decided. It's kept with the record.");
  const hit = await tx`
    update finance_exceptions set status = ${r.status ?? "resolved"}, resolution = ${resolution.slice(0, 1000)}, resolved_by = ${r.userId ?? null}, resolved_at = now(),
           linked_entity = coalesce(${r.linkedEntity ?? null}, linked_entity), linked_id = coalesce(${r.linkedId ?? null}, linked_id), sale_id = coalesce(${r.saleId ?? null}, sale_id)
    where id = ${id} and status = 'open' returning id`;
  if (!hit.length) {
    if (!(await tx`select 1 from finance_exceptions where id = ${id}`).length) throw new UserError("That review item wasn't found.");
    throw new UserError("That one was already taken care of.");
  }
}

// ---------- selling ----------

export type ChannelFees = { fee_percent_bp: number; processing_percent_bp: number; processing_fixed_cents: number; fees_verified: boolean };
/** Estimate marketplace fees from the owner-entered fee settings. Always labeled an estimate until real numbers are imported. */
export function estimateFees(ch: ChannelFees | null | undefined, buyerPaidCents: number) {
  if (!ch) return { marketplace: 0, processing: 0 };
  return { marketplace: bp(buyerPaidCents, ch.fee_percent_bp), processing: bp(buyerPaidCents, ch.processing_percent_bp) + (buyerPaidCents > 0 ? ch.processing_fixed_cents : 0) };
}

export type SaleInput = {
  /** the physical unit that sold. Leave out (and give productId) when the unit will be scanned later at picking. */
  itemId?: string | null;
  /** sale of "one of these" with the unit not chosen yet: never guess which identical unit it was */
  productId?: string | null; variantId?: string | null;
  /** record an unmatched sale even when the count says none are left; it goes to the review queue as "oversold" */
  allowOversell?: boolean;
  /** sell an item that is on hold anyway; the override is written to the change history */
  overrideHold?: boolean;
  /** why the hold was overridden, in her words; kept in the change history with the override */
  overrideReason?: string | null;
  channelId?: string | null; showId?: string | null; soldAt?: Date | string | null;
  grossCents: number; discountCents?: number; shippingChargedCents?: number;
  marketplaceFeeCents?: number | null; processingFeeCents?: number | null; shippingCostCents?: number;
  /** sales tax collected from the buyer on top of the price. Never revenue. null = not known. */
  salesTaxCents?: number | null;
  externalRef?: string | null; userId?: string | null;
  /** attach to an existing order, or describe one to find or create */
  orderId?: string | null;
  order?: { externalOrderId?: string | null; buyer?: string | null; shipBy?: Date | string | null; packingNotes?: string | null } | null;
  /** sales that need no shipping (in person) */
  noOrder?: boolean;
};

const variantLabel = async (tx: Tx, productId: string, variantId: string | null) => {
  const r = (await tx`select p.name, v.size, v.color from products p left join variants v on v.id = ${variantId} and v.product_id = p.id where p.id = ${productId}`)[0];
  if (!r) return null;
  const v = [r.color, r.size].filter((x) => x && String(x).trim() !== "").join(" / ");
  return `${v ? v + " " : ""}${r.name}`;
};

/**
 * Record a sale. Normally of one physical item: guards against selling the same item twice, snapshots its cost,
 * queues it for fulfillment and raises an urgent task for any listing of it that is still up elsewhere.
 *
 * When several identical units could be the one that sold, pass productId (and variantId) with no itemId. The sale
 * is recorded with its money, no item is touched, and the real unit is matched later by scanning it
 * (bindSaleItem). Until then the sale's cost is unknown and reports say so.
 */
export async function recordSale(tx: Tx, a: SaleInput): Promise<{ saleId: string; orderId: string | null; delistTasks: number; cogsKnown: boolean; needsUnit: boolean }> {
  if (!a.itemId && !a.productId) throw new UserError("Choose the item that sold.");
  if (!(a.grossCents >= 0) || !Number.isSafeInteger(a.grossCents)) throw new UserError("Enter the sale price.");
  const discount = a.discountCents ?? 0, shipCharged = a.shippingChargedCents ?? 0;
  if (discount < 0 || shipCharged < 0 || (a.shippingCostCents ?? 0) < 0) throw new UserError("Amounts can't be negative.");
  if (discount > a.grossCents) throw new UserError("The discount is larger than the price.");
  if (a.salesTaxCents != null && (!Number.isSafeInteger(a.salesTaxCents) || a.salesTaxCents < 0)) throw new UserError("Sales tax can't be a negative amount.");
  const salesTax = a.salesTaxCents === undefined ? 0 : a.salesTaxCents;
  const soldAt = a.soldAt ? new Date(a.soldAt) : new Date();

  type It = { id: string; item_code: string; status: string; product_id: string | null; variant_id: string | null };
  let item: It | null = null;
  let productId: string | null = a.productId ?? null, variantId: string | null = a.variantId ?? null;
  let heldOverride = false, oversold: { label: string; available: number } | null = null;

  if (a.itemId) {
    item = (await tx<It[]>`select id, item_code, status, product_id, variant_id from items where id = ${a.itemId} for update`)[0] ?? null;
    if (!item) throw new UserError("Item not found.");
    if (["sold", "shipped"].includes(item.status) || (await tx`select 1 from sales where item_id = ${a.itemId} and status in ('completed','partially_refunded')`).length)
      throw new UserError(`${item.item_code} is already sold. It can't be sold twice.`);
    if (["reserved_label", "donated", "disposed", "damaged", "removed"].includes(item.status)) throw new UserError(`${item.item_code} isn't available to sell (${item.status.replace("_", " ")}).`);
    if (item.status === "reserved" && !a.overrideHold) {
      // a hold placed by a live show for a sale tapped in that same show is this sale; it needs no override
      const showHold = a.showId ? (await tx`select 1 from show_items where show_id = ${a.showId} and item_id = ${a.itemId} and result = 'sold'`).length > 0 : false;
      if (!showHold) throw new UserError(`${item.item_code} is on hold, so it can't be sold. Release the hold first, or choose to sell it anyway.`);
    } else if (item.status === "reserved") heldOverride = true;
    productId = item.product_id; variantId = item.variant_id;
  } else {
    const label = await variantLabel(tx, productId as string, variantId);
    if (!label) throw new UserError("That product isn't in the system.");
    if (variantId && !(await tx`select 1 from variants where id = ${variantId} and product_id = ${productId}`).length) throw new UserError("That size or color doesn't belong to this product.");
    await tx`select pg_advisory_xact_lock(hashtext(${"unbound:" + productId + ":" + (variantId ?? "")}))`;
    const v = variantId ? tx`and variant_id = ${variantId}` : tx``;
    const n = (await tx`
      select (select count(*) from items where product_id = ${productId} ${v} and status in ('in_stock','processing','listed'))::int as free, -- a returned item isn't available until it has been inspected and put back in stock
             (select count(*) from sales where item_id is null and product_id = ${productId} ${v} and status in ('completed','partially_refunded'))::int as unbound`)[0];
    const available = (n.free as number) - (n.unbound as number);
    if (available <= 0) {
      if (!a.allowOversell) throw new UserError(`There are no ${label} left to sell (the ones on hand are already sold or on hold). Check the count, or record it anyway and it will go to the review list.`);
      oversold = { label, available };
    }
  }

  const channel = a.channelId ? (await tx<(ChannelFees & { id: string })[]>`select id, fee_percent_bp, processing_percent_bp, processing_fixed_cents, fees_verified from channels where id = ${a.channelId}`)[0] : null;
  const explicit = a.marketplaceFeeCents != null || a.processingFeeCents != null;
  const est = estimateFees(channel, a.grossCents - discount + shipCharged);
  const mFee = a.marketplaceFeeCents ?? (explicit ? 0 : est.marketplace);
  const pFee = a.processingFeeCents ?? (explicit ? 0 : est.processing);

  const cost = item ? ((await tx`select cost_cents, cost_status from item_costs where item_id = ${item.id}`)[0] ?? { cost_cents: null, cost_status: "unknown" }) : { cost_cents: null, cost_status: "unknown" };

  let orderId = a.orderId ?? null;
  if (!orderId && !a.noOrder) {
    const ext = a.order?.externalOrderId ?? null;
    if (ext && a.channelId) orderId = (await tx`select id from orders where channel_id = ${a.channelId} and external_order_id = ${ext}`)[0]?.id ?? null;
    if (!orderId) orderId = (await tx`
      insert into orders (channel_id, external_order_id, buyer, ordered_at, ship_by, packing_notes, show_id)
      values (${a.channelId ?? null}, ${ext}, ${a.order?.buyer ?? null}, ${soldAt}, ${a.order?.shipBy ? new Date(a.order.shipBy) : null}, ${a.order?.packingNotes ?? null}, ${a.showId ?? null})
      returning id`)[0].id;
  }

  const sale = (await tx`
    insert into sales (item_id, product_id, variant_id, order_id, channel_id, show_id, sold_at, gross_cents, discount_cents, shipping_charged_cents,
                       marketplace_fee_cents, processing_fee_cents, shipping_cost_cents, fees_estimated, cogs_cents, cogs_status, sales_tax_cents, external_ref, created_by)
    values (${item?.id ?? null}, ${productId}, ${variantId}, ${orderId}, ${a.channelId ?? null}, ${a.showId ?? null}, ${soldAt}, ${a.grossCents}, ${discount}, ${shipCharged},
            ${mFee}, ${pFee}, ${a.shippingCostCents ?? 0}, ${!explicit}, ${cost.cost_cents}, ${cost.cost_status}, ${salesTax}, ${a.externalRef ?? null}, ${a.userId ?? null})
    returning id`)[0];

  if (!item) {
    if (oversold) {
      const exId = await raiseException(tx, { source: "sale", kind: "oversold", amountCents: a.grossCents - discount,
        summary: `A sale of ${oversold.label} was recorded, but the count says none are left to send. Find the unit, fix the count, or refund the buyer.`,
        raw: { sale_id: sale.id, product_id: productId, variant_id: variantId, available_before: oversold.available, order_ref: a.order?.externalOrderId ?? a.externalRef ?? null },
        externalRef: a.order?.externalOrderId ?? a.externalRef ?? null, dedupeKey: `oversold:${sale.id}` });
      await tx`update finance_exceptions set sale_id = ${sale.id} where id = ${exId}`;
    }
    return { saleId: sale.id, orderId, delistTasks: 0, cogsKnown: false, needsUnit: true };
  }

  const holdWhy = a.overrideReason?.trim() ? `Sold while on hold: ${a.overrideReason.trim().slice(0, 300)}` : "Sold while on hold: the hold was overridden on purpose.";
  if (heldOverride) await beginCorrection(tx, { entity: "items", entityId: item.id, action: "override_hold", reason: holdWhy, userId: a.userId });
  await tx`update items set status = ${a.noOrder ? "shipped" : "sold"}, sold_at = ${soldAt} where id = ${item.id}`;
  if (heldOverride) await endCorrection(tx);

  // listings: the one on the selling channel is done; any other live listing must come down now, and listings that
  // cover several identical items need their count lowered. One implementation, shared with bindSaleItem.
  const delistTasks = Number((await tx`select app.sale_takedown(${sale.id}) as n`)[0].n);
  return { saleId: sale.id, orderId, delistTasks, cogsKnown: cost.cost_cents !== null, needsUnit: false };
}

/**
 * Match a sale that is waiting for a unit to the physical item that was scanned. The item must be available
 * (in stock, listed or being processed; on hold only with overrideHold; a returned item not yet checked only with allowUninspectedReturn) and must be the product and
 * size/color that was ordered unless allowMismatch is set, in which case a review item "unit_mismatch" is raised.
 * Sets the sale's item, takes the item's cost onto the sale, marks the item sold and asks for other listings to come down.
 * Works for the people who pick and pack (they need no access to money tables), like app.mark_scanned.
 */
export async function bindSaleItem(tx: Tx, saleId: string, itemId: string, opts?: {
  userId?: string | null; allowMismatch?: boolean; overrideHold?: boolean;
  /** send a returned item that hasn't been checked yet. Off by default: a return is not available until it is inspected. */
  allowUninspectedReturn?: boolean;
}): Promise<{ cogsKnown: boolean; delistTasks: number; mismatch: boolean }> {
  try {
    const r = (await tx`select app.bind_sale_item(${saleId}, ${itemId}, ${!!opts?.allowMismatch}, ${!!opts?.overrideHold}, ${!!opts?.allowUninspectedReturn}) as r`)[0].r as { cogs_known: boolean; delist_tasks: number; mismatch?: boolean };
    return { cogsKnown: !!r.cogs_known, delistTasks: Number(r.delist_tasks ?? 0), mismatch: !!r.mismatch };
  } catch (e) { friendly(e); }
}

/** Take the unit back off a sale before it ships (the wrong one was scanned). The sale stays and waits for a unit again. */
export async function unbindSaleItem(tx: Tx, saleId: string): Promise<{ itemId: string | null }> {
  try { return { itemId: ((await tx`select app.unbind_sale_item(${saleId}) as id`)[0].id as string | null) ?? null }; }
  catch (e) { friendly(e); }
}

const saleStatusFor = (refunded: number, paid: number) => (refunded <= 0 ? "completed" : refunded >= paid ? "refunded" : "partially_refunded");

export type SalePatch = {
  grossCents?: number; discountCents?: number; shippingChargedCents?: number;
  marketplaceFeeCents?: number; processingFeeCents?: number; shippingCostCents?: number;
  /** null = not known */
  salesTaxCents?: number | null;
  channelId?: string | null; soldAt?: Date | string;
  buyer?: string | null; externalOrderId?: string | null; externalRef?: string | null;
};

/**
 * Correct a recorded sale. Every change is kept in the change history with the reason she typed.
 * Typing a fee makes the fees "actual" (no longer an estimate). While fees are still an estimate and the price or
 * marketplace changes, the estimate is worked out again. Refunds already given can never exceed what the buyer paid.
 */
export async function updateSale(tx: Tx, saleId: string, patch: SalePatch, o: CorrectionOpts): Promise<{ changed: string[]; status: string }> {
  const s = (await tx`select * from sales where id = ${saleId} for update`)[0];
  if (!s) throw new UserError("Sale not found.");
  if (s.status === "canceled") throw new UserError("That sale was canceled. Record it again instead.");
  const num = (v: number | undefined, cur: unknown, label: string) => {
    if (v === undefined) return Number(cur);
    if (!Number.isSafeInteger(v) || v < 0) throw new UserError(`${label} can't be blank or negative.`);
    return v;
  };
  const gross = num(patch.grossCents, s.gross_cents, "The price"), discount = num(patch.discountCents, s.discount_cents, "The discount");
  const shipCharged = num(patch.shippingChargedCents, s.shipping_charged_cents, "Shipping charged"), shipCost = num(patch.shippingCostCents, s.shipping_cost_cents, "Shipping you paid");
  if (discount > gross) throw new UserError("The discount is larger than the price.");
  const paid = gross - discount + shipCharged;
  const r = (await tx`select coalesce(sum(amount_cents),0)::bigint as amt, coalesce(sum(sales_tax_refund_cents),0)::bigint as tax, coalesce(bool_or(restocked), false) as restocked from refunds where sale_id = ${saleId}`)[0];
  const refunded = Number(r.amt), taxRefunded = Number(r.tax);
  if (refunded > paid) throw new UserError("Refunds already recorded on this sale add up to more than the buyer would have paid. Fix or reverse the refund first.");
  if (r.restocked && refunded !== paid) throw new UserError("This sale was refunded in full and the item went back in stock, so the amounts the buyer paid can't change. Reverse the refund first.");
  let tax: number | null = s.sales_tax_cents === null ? null : Number(s.sales_tax_cents);
  if (patch.salesTaxCents !== undefined) {
    if (patch.salesTaxCents !== null && (!Number.isSafeInteger(patch.salesTaxCents) || patch.salesTaxCents < 0)) throw new UserError("Sales tax can't be a negative amount.");
    tax = patch.salesTaxCents;
  }
  if (tax !== null && taxRefunded > tax) throw new UserError("More sales tax has been refunded on this sale than that. Fix the refund first.");

  const channelId = patch.channelId === undefined ? (s.channel_id as string | null) : patch.channelId || null;
  if (channelId && channelId !== s.channel_id && !(await tx`select 1 from channels where id = ${channelId}`).length) throw new UserError("Choose where it sold.");
  const feesTyped = patch.marketplaceFeeCents !== undefined || patch.processingFeeCents !== undefined;
  let mFee = num(patch.marketplaceFeeCents, s.marketplace_fee_cents, "The marketplace fee"), pFee = num(patch.processingFeeCents, s.processing_fee_cents, "The payment fee");
  let feesEstimated = feesTyped ? false : (s.fees_estimated as boolean);
  if (!feesTyped && s.fees_estimated && (paid !== Number(s.gross_cents) - Number(s.discount_cents) + Number(s.shipping_charged_cents) || channelId !== s.channel_id)) {
    const ch = channelId ? (await tx<ChannelFees[]>`select fee_percent_bp, processing_percent_bp, processing_fixed_cents, fees_verified from channels where id = ${channelId}`)[0] : null;
    const est = estimateFees(ch, paid); mFee = est.marketplace; pFee = est.processing; feesEstimated = true;
  }
  let soldAt = s.sold_at as Date;
  if (patch.soldAt !== undefined) { soldAt = new Date(patch.soldAt); if (Number.isNaN(soldAt.getTime())) throw new UserError("That sale date doesn't look right."); }
  const externalRef = patch.externalRef === undefined ? (s.external_ref as string | null) : patch.externalRef?.trim() || null;
  const status = saleStatusFor(refunded, paid === 0 && refunded === 0 ? 1 : paid);

  const changed: string[] = [];
  const diff = (label: string, a: unknown, b: unknown) => { if (String(a ?? "") !== String(b ?? "")) changed.push(label); };
  diff("price", s.gross_cents, gross); diff("discount", s.discount_cents, discount); diff("shipping charged", s.shipping_charged_cents, shipCharged);
  diff("marketplace fee", s.marketplace_fee_cents, mFee); diff("payment fee", s.processing_fee_cents, pFee); diff("shipping you paid", s.shipping_cost_cents, shipCost);
  diff("sales tax", s.sales_tax_cents, tax); diff("where sold", s.channel_id, channelId); diff("sale date", new Date(s.sold_at).toISOString(), soldAt.toISOString()); diff("reference", s.external_ref, externalRef);
  if (feesTyped && s.fees_estimated) changed.push("fees are now actual");

  const order = s.order_id ? (await tx`select id, buyer, external_order_id, channel_id, (select count(*)::int from sales x where x.order_id = o.id and x.status <> 'canceled') as lines from orders o where o.id = ${s.order_id} for update`)[0] : null;
  const buyer = patch.buyer === undefined ? undefined : patch.buyer?.trim() || null;
  const extOrder = patch.externalOrderId === undefined ? undefined : patch.externalOrderId?.trim() || null;
  if (order) { if (buyer !== undefined) diff("buyer", order.buyer, buyer); if (extOrder !== undefined) diff("order number", order.external_order_id, extOrder); }
  else if ((buyer !== undefined && buyer !== null) || (extOrder !== undefined && extOrder !== null)) throw new UserError("This sale has no order (it was sold in person), so there's nowhere to keep a buyer or order number. Use the reference instead.");
  if (!changed.length) return { changed, status: s.status as string };

  await withCorrection(tx, { entity: "sales", entityId: saleId, action: "edit", reason: o.reason, userId: o.userId }, async () => {
    await tx`update sales set gross_cents = ${gross}, discount_cents = ${discount}, shipping_charged_cents = ${shipCharged}, marketplace_fee_cents = ${mFee}, processing_fee_cents = ${pFee},
               shipping_cost_cents = ${shipCost}, fees_estimated = ${feesEstimated}, sales_tax_cents = ${tax}, channel_id = ${channelId}, sold_at = ${soldAt}, external_ref = ${externalRef}, status = ${status}
             where id = ${saleId}`;
    if (s.item_id && soldAt.getTime() !== new Date(s.sold_at).getTime()) await tx`update items set sold_at = ${soldAt} where id = ${s.item_id} and status in ('sold','shipped')`;
    if (order) {
      const newChannel = order.lines === 1 ? channelId : (order.channel_id as string | null);
      const newExt = extOrder === undefined ? (order.external_order_id as string | null) : extOrder;
      if (newExt && newChannel && (await tx`select 1 from orders where channel_id = ${newChannel} and external_order_id = ${newExt} and id <> ${order.id}`).length)
        throw new UserError(`Order ${newExt} is already in the system for that marketplace.`);
      if (buyer !== undefined || extOrder !== undefined || newChannel !== order.channel_id)
        await tx`update orders set buyer = ${buyer === undefined ? order.buyer : buyer}, external_order_id = ${newExt}, channel_id = ${newChannel} where id = ${order.id}`;
    }
  });
  return { changed, status };
}

export type RefundInput = { saleId: string; amountCents: number; feeRefundCents?: number; returnShippingCents?: number; itemReturned?: boolean; restock?: boolean; reason?: string | null; refundedAt?: Date | string | null; externalRef?: string | null; userId?: string | null;
  /** sales tax handed back to the buyer with this refund (lowers "sales tax collected") */ salesTaxRefundCents?: number };

/** Record a refund, with or without the item coming back. A returned item can go back on the shelf and be sold again. */
export async function recordRefund(tx: Tx, a: RefundInput): Promise<{ refundId: string; saleStatus: string; itemStatus: string }> {
  const sale = (await tx`select s.*, i.status as item_status from sales s left join items i on i.id = s.item_id where s.id = ${a.saleId} for update of s`)[0];
  if (!sale) throw new UserError("Sale not found.");
  if (sale.status === "canceled") throw new UserError("That sale was canceled.");
  const paid = sale.gross_cents - sale.discount_cents + sale.shipping_charged_cents;
  const pr = (await tx`select coalesce(sum(amount_cents),0)::bigint as n, coalesce(sum(sales_tax_refund_cents),0)::bigint as tax from refunds where sale_id = ${a.saleId}`)[0];
  const prior = Number(pr.n);
  if (!Number.isSafeInteger(a.amountCents) || a.amountCents < 0 || prior + a.amountCents > paid) throw new UserError("That refund is more than the buyer paid.");
  if ((a.feeRefundCents ?? 0) < 0 || (a.returnShippingCents ?? 0) < 0 || (a.salesTaxRefundCents ?? 0) < 0) throw new UserError("Amounts can't be negative.");
  if (sale.sales_tax_cents !== null && Number(pr.tax) + (a.salesTaxRefundCents ?? 0) > Number(sale.sales_tax_cents)) throw new UserError("That is more sales tax than was collected on this sale.");
  if (!sale.item_id && a.itemReturned) throw new UserError("This sale hasn't been matched to a physical item yet, so nothing can come back. Match the item first, or refund without a return.");
  const restock = !!a.itemReturned && !!a.restock;
  const full = prior + a.amountCents >= paid;
  if (restock && !full) throw new UserError("To put the item back in stock, refund the buyer in full. For a partial refund where the buyer keeps the item, leave 'item returned' off.");
  const refund = (await tx`
    insert into refunds (sale_id, refunded_at, amount_cents, fee_refund_cents, return_shipping_cents, sales_tax_refund_cents, item_returned, restocked, reason, external_ref, created_by)
    values (${a.saleId}, ${a.refundedAt ? new Date(a.refundedAt) : new Date()}, ${a.amountCents}, ${a.feeRefundCents ?? 0}, ${a.returnShippingCents ?? 0}, ${a.salesTaxRefundCents ?? 0}, ${!!a.itemReturned}, ${restock}, ${a.reason ?? null}, ${a.externalRef ?? null}, ${a.userId ?? null})
    returning id`)[0];
  const saleStatus = full ? "refunded" : "partially_refunded";
  await tx`update sales set status = ${saleStatus} where id = ${a.saleId}`;
  const itemStatus = !sale.item_id ? "not_matched" : restock ? "in_stock" : a.itemReturned ? "returned" : sale.item_status;
  if (sale.item_id && itemStatus !== sale.item_status) await tx`update items set status = ${itemStatus}, sold_at = ${restock ? null : sale.sold_at} where id = ${sale.item_id}`;
  if (sale.order_id && full) {
    const open = (await tx`select 1 from sales where order_id = ${sale.order_id} and status in ('completed','partially_refunded')`).length;
    if (!open) await tx`update orders set status = ${a.itemReturned ? "returned" : "refunded"} where id = ${sale.order_id}`;
  }
  return { refundId: refund.id, saleStatus, itemStatus };
}

async function lockRefund(tx: Tx, refundId: string) {
  const f = (await tx`select * from refunds where id = ${refundId} for update`)[0];
  if (!f) throw new UserError("Refund not found.");
  const sale = (await tx`select * from sales where id = ${f.sale_id} for update`)[0];
  return { f, sale };
}
/** After refunds change, put the order back to the step it had really reached. */
async function reopenOrder(tx: Tx, orderId: string | null) {
  if (!orderId) return;
  await tx`update orders set status = case when delivered_at is not null then 'delivered' when shipped_at is not null then 'shipped' else 'awaiting_fulfillment' end
           where id = ${orderId} and status in ('returned','refunded')`;
}

/**
 * Take back a refund that should not have been recorded. The sale goes back to what it was; if the refund put the
 * item back in stock, the item goes back to sold. Refused, with a plain reason, when that item has since been sold again.
 * The refund row is removed from the books; the change history keeps it, with the reason.
 */
export async function reverseRefund(tx: Tx, refundId: string, o: CorrectionOpts): Promise<{ saleId: string; saleStatus: string; itemStatus: string | null }> {
  const { f, sale } = await lockRefund(tx, refundId);
  const item = sale.item_id ? (await tx`select id, item_code, status from items where id = ${sale.item_id} for update`)[0] : null;
  if (item && (f.restocked || f.item_returned)) {
    const again = (await tx`select 1 from sales where item_id = ${item.id} and id <> ${sale.id} and status in ('completed','partially_refunded')`).length;
    if (again || (f.restocked && ["sold", "shipped"].includes(item.status)))
      throw new UserError(`This refund put ${item.item_code} back in stock, and it has since been sold again. The refund can't be reversed while that later sale stands.`);
    if (["donated", "disposed", "damaged", "removed"].includes(item.status))
      throw new UserError(`${item.item_code} has since been marked ${String(item.status).replace("_", " ")}. Undo that first, then reverse the refund.`);
  }
  const paid = Number(sale.gross_cents) - Number(sale.discount_cents) + Number(sale.shipping_charged_cents);
  let itemStatus: string | null = item?.status ?? null;
  const saleStatus = await withCorrection(tx, { entity: "refunds", entityId: refundId, action: "reverse", reason: o.reason, userId: o.userId }, async () => {
    // a bank line that was matched to this refund goes back to waiting instead of pointing at nothing
    await tx`update bank_transactions set matched_kind = null, matched_id = null, match_split = false, match_reason = null where matched_kind = 'refund' and matched_id = ${refundId}`;
    await tx`delete from refunds where id = ${refundId}`;
    const left = Number((await tx`select coalesce(sum(amount_cents),0)::bigint as n from refunds where sale_id = ${sale.id}`)[0].n);
    const st = saleStatusFor(left, paid === 0 && left === 0 ? 1 : paid);
    await tx`update sales set status = ${st} where id = ${sale.id}`;
    const stillBack = (await tx`select coalesce(bool_or(restocked), false) as restocked, coalesce(bool_or(item_returned), false) as returned from refunds where sale_id = ${sale.id}`)[0];
    if (item && (f.restocked || f.item_returned) && !stillBack.restocked && !stillBack.returned && ["in_stock", "listed", "processing", "returned", "reserved", "missing"].includes(item.status)) {
      const shipped = !sale.order_id || (await tx`select 1 from orders where id = ${sale.order_id} and (shipped_at is not null or status in ('shipped','delivered','returned','refunded'))`).length > 0;
      itemStatus = shipped ? "shipped" : "sold";
      await tx`update items set status = ${itemStatus}, sold_at = ${sale.sold_at} where id = ${item.id}`;
      await tx`select app.sale_takedown(${sale.id})`; // if it was listed again after coming back, those listings must come down
    }
    if (st !== "refunded") await reopenOrder(tx, sale.order_id);
    return st;
  });
  return { saleId: sale.id as string, saleStatus, itemStatus };
}

/** Correct the amounts or date on a refund. A refund that put the item back in stock must stay a full refund. */
export async function updateRefund(tx: Tx, refundId: string, patch: { amountCents?: number; feeRefundCents?: number; returnShippingCents?: number; salesTaxRefundCents?: number; refundedAt?: Date | string; note?: string | null }, o: CorrectionOpts): Promise<{ saleStatus: string }> {
  const { f, sale } = await lockRefund(tx, refundId);
  const num = (v: number | undefined, cur: unknown) => { if (v === undefined) return Number(cur); if (!Number.isSafeInteger(v) || v < 0) throw new UserError("Amounts can't be blank or negative."); return v; };
  const amount = num(patch.amountCents, f.amount_cents), feeBack = num(patch.feeRefundCents, f.fee_refund_cents), retShip = num(patch.returnShippingCents, f.return_shipping_cents), taxBack = num(patch.salesTaxRefundCents, f.sales_tax_refund_cents);
  const paid = Number(sale.gross_cents) - Number(sale.discount_cents) + Number(sale.shipping_charged_cents);
  const others = (await tx`select coalesce(sum(amount_cents),0)::bigint as n, coalesce(sum(sales_tax_refund_cents),0)::bigint as tax from refunds where sale_id = ${sale.id} and id <> ${refundId}`)[0];
  const total = Number(others.n) + amount;
  if (total > paid) throw new UserError("That refund is more than the buyer paid.");
  if (f.restocked && total < paid) throw new UserError("This refund put the item back in stock, so it has to stay a full refund. Reverse it instead if it was a mistake.");
  if (sale.sales_tax_cents !== null && Number(others.tax) + taxBack > Number(sale.sales_tax_cents)) throw new UserError("That is more sales tax than was collected on this sale.");
  let at = f.refunded_at as Date;
  if (patch.refundedAt !== undefined) { at = new Date(patch.refundedAt); if (Number.isNaN(at.getTime())) throw new UserError("That refund date doesn't look right."); }
  const saleStatus = saleStatusFor(total, paid === 0 && total === 0 ? 1 : paid);
  await withCorrection(tx, { entity: "refunds", entityId: refundId, action: "edit", reason: o.reason, userId: o.userId }, async () => {
    await tx`update refunds set amount_cents = ${amount}, fee_refund_cents = ${feeBack}, return_shipping_cents = ${retShip}, sales_tax_refund_cents = ${taxBack}, refunded_at = ${at},
               reason = ${patch.note === undefined ? f.reason : patch.note?.trim() || null} where id = ${refundId}`;
    if (saleStatus !== sale.status) await tx`update sales set status = ${saleStatus} where id = ${sale.id}`;
    if (saleStatus !== "refunded") await reopenOrder(tx, sale.order_id);
  });
  return { saleStatus };
}

/**
 * Undo a sale that should never have been recorded (a mis-tap, a canceled order before shipping).
 * The item goes back on the shelf, the order is canceled if nothing else is on it, and listings that this
 * sale closed or flagged for take-down are put back the way they were. Use a refund instead once money has moved.
 * A sale that was still waiting for its unit has no item to put back; itemId is null for those.
 */
export async function cancelSale(tx: Tx, saleId: string, o?: CorrectionOpts & {
  /**
   * Listings that cover several identical items are put back too (reopen one this sale closed, show the item as listed,
   * clear or raise "change the quantity" to-dos). On by default for every caller; pass false only to skip it.
   */
  restoreQuantityListings?: boolean;
}): Promise<{ itemId: string | null; orderCanceled: boolean }> {
  const sale = (await tx`select id, item_id, order_id, channel_id, status from sales where id = ${saleId} for update`)[0];
  if (!sale) throw new UserError("Sale not found.");
  if (sale.status === "canceled") return { itemId: sale.item_id, orderCanceled: false };
  if ((await tx`select 1 from refunds where sale_id = ${saleId} limit 1`).length) throw new UserError("This sale already has a refund on it, so it can't be undone. It stays in the records as refunded.");
  if (o?.reason?.trim()) await beginCorrection(tx, { entity: "sales", entityId: saleId, action: "cancel", reason: o.reason, userId: o.userId });
  await tx`update sales set status = 'canceled' where id = ${saleId}`;
  let orderCanceled = false;
  if (sale.order_id && !(await tx`select 1 from sales where order_id = ${sale.order_id} and status in ('completed','partially_refunded') limit 1`).length) {
    await tx`update orders set status = 'canceled' where id = ${sale.order_id}`;
    orderCanceled = true;
  }
  if (sale.item_id) {
    if (sale.channel_id) await tx`update listings set status = 'ready' where item_id = ${sale.item_id} and channel_id = ${sale.channel_id} and status = 'sold'`;
    // take-down requests this sale raised are no longer needed, as long as she hasn't already removed the listing
    const open = await tx`update tasks set status = 'dismissed', done_at = now() where kind = 'delist' and item_id = ${sale.item_id} and status = 'open' returning listing_id`;
    const ids = open.map((x) => x.listing_id).filter(Boolean);
    if (ids.length) await tx`update listings set status = 'active' where id in ${tx(ids)} and status = 'delist_needed'`;
    await tx`update items i set sold_at = null,
               status = case when exists (select 1 from listings l where l.item_id = i.id and l.status = 'active') then 'listed' else 'in_stock' end
             where i.id = ${sale.item_id} and i.status in ('sold','shipped','reserved')`;
    if (o?.restoreQuantityListings !== false) await restoreQuantityListings(tx, sale.item_id, sale.channel_id);
  }
  await tx`update finance_exceptions set status = 'resolved', resolution = 'The sale was undone.', resolved_at = now() where sale_id = ${saleId} and status = 'open' and kind in ('oversold','unit_mismatch')`;
  if (o?.reason?.trim()) await endCorrection(tx);
  return { itemId: sale.item_id, orderCanceled };
}

/**
 * Listings that cover several identical items, after a sale of one of them is undone. Safe to run more than once.
 *  - a quantity listing this sale closed (as sold, or flagged for take-down) is live again, and its take-down to-do is withdrawn;
 *  - the item shows as listed again while a live quantity listing includes it;
 *  - "lower the quantity" to-dos this sale raised are cleared, and if she had already lowered a count (or it sold on that
 *    same marketplace, which may or may not put its own count back), a to-do says what the count should be now.
 * Kept here so every way of undoing a sale gets them.
 */
async function restoreQuantityListings(tx: Tx, itemId: string, channelId: string | null): Promise<void> {
  const item = (await tx`select item_code from items where id = ${itemId}`)[0];
  if (!item) return;
  const multi = await tx`
    select l.id, l.status, l.channel_id, c.name as channel_name from listing_items li join listings l on l.id = li.listing_id left join channels c on c.id = l.channel_id
    where li.item_id = ${itemId} and l.status in ('active','sold','delist_needed')`;
  if (!multi.length) return;
  for (const m of multi) {
    if (m.status === "active") continue;
    await tx`update listings set status = 'active' where id = ${m.id} and status in ('sold','delist_needed')`;
    await tx`update tasks set status = 'dismissed', done_at = now() where listing_id = ${m.id} and kind = 'delist' and status = 'open'`;
  }
  await tx`update items set status = 'listed' where id = ${itemId} and status = 'in_stock'`;
  for (const m of multi) {
    const where = (m.channel_name as string | null) ?? "the marketplace";
    const open = await tx`update tasks set status = 'dismissed', done_at = now() where listing_id = ${m.id} and item_id = ${itemId} and kind = 'update_quantity' and status = 'open' returning id`;
    const left = (await tx`select count(*)::int as n from listing_items x join items xi on xi.id = x.item_id where x.listing_id = ${m.id} and xi.status in ('in_stock','listed','processing')`)[0].n as number;
    const same = !!channelId && m.channel_id === channelId;
    const lowered = !open.length && (await tx`select 1 from tasks where listing_id = ${m.id} and item_id = ${itemId} and kind in ('update_quantity','delist') and status = 'done' limit 1`).length > 0;
    if (!same && !lowered) continue;
    // the count named below is the current one, so any older "change the quantity" to-do for this listing is out of date
    await tx`update tasks set status = 'dismissed', done_at = now() where listing_id = ${m.id} and kind = 'update_quantity' and status = 'open'`;
    await tx`insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
             values ('update_quantity', ${same ? `Check the quantity on ${where}: it should be ${left}` : `Raise the quantity on ${where} to ${left}`},
                     ${`The sale of ${item.item_code} was undone, so it is available again. ${same ? `${where} may or may not have put its count back by itself.` : "You lowered the count there when it sold."}`},
                     'normal', ${itemId}, ${m.id}, now())`;
  }
}

// ---------- write-offs ----------

export type WriteOffKind = "donated" | "disposed" | "damaged" | "lost";
const WRITE_OFF_STATUS: Record<WriteOffKind, string> = { donated: "donated", disposed: "disposed", damaged: "damaged", lost: "missing" };

/**
 * Take an item out of inventory for good: donated, thrown away, damaged beyond sale, or lost. The item's cost at
 * that moment is recorded as "inventory written off" (unknown stays unknown) and it stops counting as inventory.
 * Items already marked donated, disposed, damaged or missing can be confirmed the same way.
 */
export async function writeOffItem(tx: Tx, itemId: string, kind: WriteOffKind, o: { note?: string | null; date?: string | null; userId?: string | null } = {}): Promise<{ writeOffId: string; costCents: number | null; costStatus: string; delistTasks: number }> {
  if (!WRITE_OFF_STATUS[kind]) throw new UserError("Choose what happened to the item.");
  const item = (await tx`select id, item_code, status from items where id = ${itemId} for update`)[0];
  if (!item) throw new UserError("Item not found.");
  if (["sold", "shipped"].includes(item.status)) throw new UserError(`${item.item_code} is sold, so it can't be written off. Use a refund or return on the sale instead.`);
  if (["reserved_label", "removed"].includes(item.status)) throw new UserError(`${item.item_code} isn't a physical item in inventory.`);
  if (item.status === "reserved") throw new UserError(`${item.item_code} is on hold. Release the hold first.`);
  if ((await tx`select 1 from write_offs where item_id = ${itemId} and undone_at is null`).length) throw new UserError(`${item.item_code} is already written off.`);
  if (o.date && !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new UserError("That date doesn't look right.");
  const cost = (await tx`select cost_cents, cost_status from item_costs where item_id = ${itemId}`)[0] ?? { cost_cents: null, cost_status: "unknown" };
  const note = o.note?.trim() || null;
  const prior = ["donated", "disposed", "damaged", "missing"].includes(item.status) ? null : (item.status as string);
  const w = (await tx`
    insert into write_offs (item_id, kind, happened_on, cost_cents, cost_status, note, prior_status, created_by)
    values (${itemId}, ${kind}, coalesce(${o.date ?? null}::date, (now() at time zone ${await businessTz(tx)})::date), ${cost.cost_cents}, ${cost.cost_status}, ${note}, ${prior}, ${o.userId ?? null})
    returning id`)[0];
  let delistTasks = 0;
  const reason = `Written off (${kind})${note ? ": " + note : ""}`.slice(0, 500);
  await withCorrection(tx, { entity: "items", entityId: itemId, action: "write_off", reason, userId: o.userId }, async () => {
    if (item.status !== WRITE_OFF_STATUS[kind]) await tx`update items set status = ${WRITE_OFF_STATUS[kind]} where id = ${itemId}`;
    const live = await tx`update listings l set status = 'delist_needed' where l.item_id = ${itemId} and l.status = 'active'
                          returning l.id, (select name from channels c where c.id = l.channel_id) as channel_name`;
    for (const l of live) {
      delistTasks++;
      await tx`insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
               values ('delist', ${`Take ${item.item_code} down from ${l.channel_name ?? "the marketplace"}`}, 'This item is no longer in inventory. Remove the listing so it can''t sell.', 'urgent', ${itemId}, ${l.id}, now())`;
    }
    await tx`update listings set status = 'ended' where item_id = ${itemId} and status in ('draft','ready')`;
  });
  return { writeOffId: w.id as string, costCents: cost.cost_cents === null ? null : Number(cost.cost_cents), costStatus: cost.cost_status as string, delistTasks };
}

/** Undo a write-off made by mistake. The item goes back to what it was before (in stock if that isn't known). */
export async function undoWriteOff(tx: Tx, writeOffId: string, o: CorrectionOpts = {}): Promise<{ itemId: string; itemStatus: string }> {
  const w = (await tx`select * from write_offs where id = ${writeOffId} for update`)[0];
  if (!w) throw new UserError("That write-off wasn't found.");
  if (w.undone_at) throw new UserError("That write-off was already undone.");
  const item = (await tx`select id, item_code, status from items where id = ${w.item_id} for update`)[0];
  const back = ["in_stock", "processing", "listed", "returned"].includes(w.prior_status) ? (w.prior_status === "listed" ? "in_stock" : (w.prior_status as string)) : "in_stock";
  const reason = o.reason?.trim() || "Write-off undone.";
  await withCorrection(tx, { entity: "write_offs", entityId: writeOffId, action: "undo", reason, userId: o.userId }, async () => {
    await tx`update write_offs set undone_at = now(), undone_by = ${o.userId ?? null}, undone_note = ${reason} where id = ${writeOffId}`;
    if (["donated", "disposed", "damaged", "missing"].includes(item.status)) await tx`update items set status = ${back} where id = ${item.id}`;
  });
  const now = (await tx`select status from items where id = ${item.id}`)[0].status as string;
  return { itemId: item.id as string, itemStatus: now };
}

async function businessTz(tx: Tx): Promise<string> {
  return ((await tx`select coalesce((select value ->> 'timezone' from settings where key = 'business'), 'America/Chicago') as z`)[0].z as string) || "America/Chicago";
}

// ---------- adjustments that are not a sale or a refund ----------

export type AdjustmentKind = "tip" | "shipping_adjustment" | "carrier_adjustment" | "fee_adjustment" | "other";
export const ADJUSTMENT_KINDS: { key: AdjustmentKind; label: string; help: string }[] = [
  { key: "tip", label: "Tip from a buyer", help: "Adds to revenue." },
  { key: "shipping_adjustment", label: "Shipping adjustment", help: "Changes what shipping cost you." },
  { key: "carrier_adjustment", label: "Carrier adjustment", help: "The carrier charged more or gave money back after weighing the package. Changes what shipping cost you." },
  { key: "fee_adjustment", label: "Fee adjustment", help: "A fee charged or credited after the sale. Changes fees." },
  { key: "other", label: "Something else", help: "Shown on its own line." },
];

/**
 * Record a money movement from a marketplace that is not a sale or a refund. amountCents is signed from her side:
 * positive is money to her (a tip, a fee credit, a shipping credit), negative is money taken (an extra carrier charge).
 * Tips add to revenue; shipping and carrier adjustments change seller-paid shipping; fee adjustments change fees.
 * The same externalRef for the same marketplace is recorded once; a repeat returns the first one.
 */
export async function recordAdjustment(tx: Tx, a: { saleId?: string | null; orderRef?: string | null; channelId?: string | null; kind: AdjustmentKind; amountCents: number; happenedAt?: Date | string | null; externalRef?: string | null; note?: string | null; userId?: string | null; exceptionId?: string | null }): Promise<{ id: string; duplicate: boolean; saleId: string | null }> {
  if (!ADJUSTMENT_KINDS.some((k) => k.key === a.kind)) throw new UserError("Choose what kind of adjustment this is.");
  if (!Number.isSafeInteger(a.amountCents) || a.amountCents === 0) throw new UserError("Enter the amount. Use a minus sign for money that was taken from you.");
  if (a.kind === "tip" && a.amountCents < 0) throw new UserError("A tip is money coming to you, so it can't be negative.");
  const when = a.happenedAt ? new Date(a.happenedAt) : new Date();
  if (Number.isNaN(when.getTime())) throw new UserError("That date doesn't look right.");
  let saleId = a.saleId || null, channelId = a.channelId || null;
  const orderRef = a.orderRef?.trim() || null, ref = a.externalRef?.trim() || null;
  if (saleId) {
    const s = (await tx`select id, channel_id from sales where id = ${saleId}`)[0];
    if (!s) throw new UserError("Sale not found.");
    channelId = channelId ?? (s.channel_id as string | null);
  } else if (orderRef) {
    // tie it to the sale only when the order number points at exactly one sale; never guess between several
    const hits = await tx`select s.id, s.channel_id from sales s join orders o on o.id = s.order_id
                          where o.external_order_id = ${orderRef} and s.status <> 'canceled' ${channelId ? tx`and o.channel_id = ${channelId}` : tx``} limit 2`;
    if (hits.length === 1) { saleId = hits[0].id as string; channelId = channelId ?? (hits[0].channel_id as string | null); }
  }
  if (ref) {
    const dup = (await tx`select id, sale_id from sale_adjustments where external_ref = ${ref} and channel_id is not distinct from ${channelId}`)[0];
    if (dup) return { id: dup.id as string, duplicate: true, saleId: dup.sale_id as string | null };
  }
  const id = (await tx`
    insert into sale_adjustments (sale_id, order_ref, channel_id, kind, amount_cents, happened_at, external_ref, note, exception_id, created_by)
    values (${saleId}, ${orderRef}, ${channelId}, ${a.kind}, ${a.amountCents}, ${when}, ${ref}, ${a.note?.trim() || null}, ${a.exceptionId ?? null}, ${a.userId ?? null}) returning id`)[0].id as string;
  return { id, duplicate: false, saleId };
}

/** Remove an adjustment recorded by mistake. The change history keeps it, with the reason. */
export async function deleteAdjustment(tx: Tx, id: string, o: CorrectionOpts): Promise<void> {
  await withCorrection(tx, { entity: "sale_adjustments", entityId: id, action: "delete", reason: o.reason, userId: o.userId }, async () => {
    if (!(await tx`delete from sale_adjustments where id = ${id} returning id`).length) throw new UserError("That adjustment wasn't found.");
  });
}

// ---------- imports ----------

/**
 * Idempotent import step. Runs fn only if this (kind, key) has never been imported; otherwise reports a duplicate.
 * A key should identify the real-world thing, such as an order number or a bank transaction id.
 */
export async function importOnce(tx: Tx, kind: string, key: string, batchId: string, fn: () => Promise<{ entity: string; id: string } | void>): Promise<"imported" | "duplicate"> {
  const claimed = await tx`insert into import_keys (kind, key, batch_id) values (${kind}, ${key}, ${batchId}) on conflict do nothing returning 1`;
  if (!claimed.length) return "duplicate";
  const made = await fn();
  if (made) await tx`update import_keys set entity = ${made.entity}, entity_id = ${made.id} where kind = ${kind} and key = ${key}`;
  return "imported";
}

export async function startImport(tx: Tx, a: { kind: string; filename?: string | null; sha256?: string | null; mapping?: unknown; userId?: string | null }): Promise<string> {
  return (await tx`insert into import_batches (kind, filename, sha256, mapping, created_by) values (${a.kind}, ${a.filename ?? null}, ${a.sha256 ?? null}, ${a.mapping ? tx.json(a.mapping as never) : null}, ${a.userId ?? null}) returning id`)[0].id;
}
export async function finishImport(tx: Tx, batchId: string, c: { total: number; imported: number; duplicates: number; failed: number; errors?: unknown[] }) {
  await tx`update import_batches set rows_total = ${c.total}, rows_imported = ${c.imported}, rows_skipped_duplicate = ${c.duplicates}, rows_failed = ${c.failed}, errors = ${tx.json((c.errors ?? []) as never)} where id = ${batchId}`;
}
