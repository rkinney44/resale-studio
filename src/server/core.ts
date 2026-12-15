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

export async function setItemCost(tx: Tx, itemId: string, cents: number | null, status: "verified" | "estimated" | "unknown", userId?: string | null) {
  if (status === "unknown") cents = null;
  if (status !== "unknown" && (cents === null || cents < 0)) throw new UserError("Enter a cost, or mark it unknown.");
  await tx`update item_costs set cost_cents = ${cents}, cost_status = ${status}, method = ${status === "unknown" ? null : "manual"}, updated_by = ${userId ?? null}, updated_at = now() where item_id = ${itemId}`;
}

// ---------- selling ----------

export type ChannelFees = { fee_percent_bp: number; processing_percent_bp: number; processing_fixed_cents: number; fees_verified: boolean };
/** Estimate marketplace fees from the owner-entered fee settings. Always labeled an estimate until real numbers are imported. */
export function estimateFees(ch: ChannelFees | null | undefined, buyerPaidCents: number) {
  if (!ch) return { marketplace: 0, processing: 0 };
  return { marketplace: bp(buyerPaidCents, ch.fee_percent_bp), processing: bp(buyerPaidCents, ch.processing_percent_bp) + (buyerPaidCents > 0 ? ch.processing_fixed_cents : 0) };
}

export type SaleInput = {
  itemId: string; channelId?: string | null; showId?: string | null; soldAt?: Date | string | null;
  grossCents: number; discountCents?: number; shippingChargedCents?: number;
  marketplaceFeeCents?: number | null; processingFeeCents?: number | null; shippingCostCents?: number;
  externalRef?: string | null; userId?: string | null;
  /** attach to an existing order, or describe one to find or create */
  orderId?: string | null;
  order?: { externalOrderId?: string | null; buyer?: string | null; shipBy?: Date | string | null; packingNotes?: string | null } | null;
  /** sales that need no shipping (in person) */
  noOrder?: boolean;
};

/**
 * Record a sale of one physical item. Guards against selling the same item twice, snapshots its cost,
 * queues it for fulfillment and raises an urgent task for any listing of it that is still up elsewhere.
 */
export async function recordSale(tx: Tx, a: SaleInput): Promise<{ saleId: string; orderId: string | null; delistTasks: number; cogsKnown: boolean }> {
  const item = (await tx`select id, item_code, status from items where id = ${a.itemId} for update`)[0];
  if (!item) throw new UserError("Item not found.");
  if (["sold", "shipped"].includes(item.status) || (await tx`select 1 from sales where item_id = ${a.itemId} and status in ('completed','partially_refunded')`).length)
    throw new UserError(`${item.item_code} is already sold. It can't be sold twice.`);
  if (["reserved_label", "donated", "disposed", "removed"].includes(item.status)) throw new UserError(`${item.item_code} isn't available to sell (${item.status.replace("_", " ")}).`);
  if (!(a.grossCents >= 0)) throw new UserError("Enter the sale price.");
  const discount = a.discountCents ?? 0, shipCharged = a.shippingChargedCents ?? 0;
  if (discount > a.grossCents) throw new UserError("The discount is larger than the price.");

  const channel = a.channelId ? (await tx<(ChannelFees & { id: string })[]>`select id, fee_percent_bp, processing_percent_bp, processing_fixed_cents, fees_verified from channels where id = ${a.channelId}`)[0] : null;
  const explicit = a.marketplaceFeeCents != null || a.processingFeeCents != null;
  const est = estimateFees(channel, a.grossCents - discount + shipCharged);
  const mFee = a.marketplaceFeeCents ?? (explicit ? 0 : est.marketplace);
  const pFee = a.processingFeeCents ?? (explicit ? 0 : est.processing);

  const cost = (await tx`select cost_cents, cost_status from item_costs where item_id = ${a.itemId}`)[0] ?? { cost_cents: null, cost_status: "unknown" };

  let orderId = a.orderId ?? null;
  if (!orderId && !a.noOrder) {
    const ext = a.order?.externalOrderId ?? null;
    if (ext && a.channelId) orderId = (await tx`select id from orders where channel_id = ${a.channelId} and external_order_id = ${ext}`)[0]?.id ?? null;
    if (!orderId) orderId = (await tx`
      insert into orders (channel_id, external_order_id, buyer, ordered_at, ship_by, packing_notes, show_id)
      values (${a.channelId ?? null}, ${ext}, ${a.order?.buyer ?? null}, ${a.soldAt ? new Date(a.soldAt) : new Date()}, ${a.order?.shipBy ? new Date(a.order.shipBy) : null}, ${a.order?.packingNotes ?? null}, ${a.showId ?? null})
      returning id`)[0].id;
  }

  const sale = (await tx`
    insert into sales (item_id, order_id, channel_id, show_id, sold_at, gross_cents, discount_cents, shipping_charged_cents,
                       marketplace_fee_cents, processing_fee_cents, shipping_cost_cents, fees_estimated, cogs_cents, cogs_status, external_ref, created_by)
    values (${a.itemId}, ${orderId}, ${a.channelId ?? null}, ${a.showId ?? null}, ${a.soldAt ? new Date(a.soldAt) : new Date()}, ${a.grossCents}, ${discount}, ${shipCharged},
            ${mFee}, ${pFee}, ${a.shippingCostCents ?? 0}, ${!explicit}, ${cost.cost_cents}, ${cost.cost_status}, ${a.externalRef ?? null}, ${a.userId ?? null})
    returning id`)[0];

  await tx`update items set status = ${a.noOrder ? "shipped" : "sold"}, sold_at = ${a.soldAt ? new Date(a.soldAt) : new Date()} where id = ${a.itemId}`;

  // listings: the one on the selling channel is done; any other live listing must come down now
  if (a.channelId) await tx`update listings set status = 'sold' where item_id = ${a.itemId} and channel_id = ${a.channelId} and status in ('active','ready','draft')`;
  const others = await tx`
    update listings l set status = 'delist_needed' where l.item_id = ${a.itemId} and l.status = 'active' and l.channel_id is distinct from ${a.channelId ?? null}
    returning l.id, (select name from channels c where c.id = l.channel_id) as channel_name`;
  for (const o of others) {
    await tx`insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
             values ('delist', ${`Take ${item.item_code} down from ${o.channel_name ?? "the other marketplace"}`}, 'It just sold somewhere else. Remove this listing so it can''t sell twice.', 'urgent', ${a.itemId}, ${o.id}, now())`;
    await tx`insert into notifications (kind, title, body, link, dedupe_key)
             values ('sold_elsewhere', ${`${item.item_code} sold. Remove it from ${o.channel_name ?? "the other marketplace"}`}, 'It is still listed there.', ${`/inventory/${item.item_code}`}, ${`delist:${o.id}`})
             on conflict (dedupe_key) do nothing`;
  }
  await tx`update listings set status = 'ended' where item_id = ${a.itemId} and status in ('draft','ready') and channel_id is distinct from ${a.channelId ?? null}`;

  // listings that cover several identical items: the count shown on other marketplaces is now one too high
  const multi = await tx`
    select l.id, l.channel_id, (select name from channels c where c.id = l.channel_id) as channel_name,
           (select count(*)::int from listing_items x join items i on i.id = x.item_id where x.listing_id = l.id and i.status in ('in_stock','listed','processing','reserved','returned')) as remaining
    from listing_items li join listings l on l.id = li.listing_id where li.item_id = ${a.itemId} and l.status = 'active'`;
  let quantityTasks = 0;
  for (const m of multi) {
    const same = a.channelId && m.channel_id === a.channelId; // the marketplace it sold on lowers its own count
    if (m.remaining === 0) {
      await tx`update listings set status = ${same ? "sold" : "delist_needed"} where id = ${m.id}`;
      if (same) continue;
    } else if (same) continue;
    quantityTasks++;
    const title = m.remaining === 0 ? `Take the ${m.channel_name ?? "other"} listing down: the last one sold` : `Lower the quantity on ${m.channel_name ?? "the other marketplace"} to ${m.remaining}`;
    await tx`insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
             values (${m.remaining === 0 ? "delist" : "update_quantity"}, ${title}, ${`${item.item_code} just sold somewhere else. This app doesn't change the marketplace for you.`}, 'urgent', ${a.itemId}, ${m.id}, now())`;
    await tx`insert into notifications (kind, title, body, link, dedupe_key) values ('sold_elsewhere', ${title}, ${`${item.item_code} sold.`}, ${`/listings/${m.id}`}, ${`qty:${m.id}:${sale.id}`}) on conflict (dedupe_key) do nothing`;
  }
  return { saleId: sale.id, orderId, delistTasks: others.length + quantityTasks, cogsKnown: cost.cost_cents !== null };
}

export type RefundInput = { saleId: string; amountCents: number; feeRefundCents?: number; returnShippingCents?: number; itemReturned?: boolean; restock?: boolean; reason?: string | null; refundedAt?: Date | string | null; externalRef?: string | null; userId?: string | null };

/** Record a refund, with or without the item coming back. A returned item can go back on the shelf and be sold again. */
export async function recordRefund(tx: Tx, a: RefundInput): Promise<{ refundId: string; saleStatus: string; itemStatus: string }> {
  const sale = (await tx`select s.*, i.status as item_status from sales s join items i on i.id = s.item_id where s.id = ${a.saleId} for update of s`)[0];
  if (!sale) throw new UserError("Sale not found.");
  if (sale.status === "canceled") throw new UserError("That sale was canceled.");
  const paid = sale.gross_cents - sale.discount_cents + sale.shipping_charged_cents;
  const prior = Number((await tx`select coalesce(sum(amount_cents),0)::bigint as n from refunds where sale_id = ${a.saleId}`)[0].n);
  if (a.amountCents < 0 || prior + a.amountCents > paid) throw new UserError("That refund is more than the buyer paid.");
  const restock = !!a.itemReturned && !!a.restock;
  const full = prior + a.amountCents >= paid;
  if (restock && !full) throw new UserError("To put the item back in stock, refund the buyer in full. For a partial refund where the buyer keeps the item, leave 'item returned' off.");
  const refund = (await tx`
    insert into refunds (sale_id, refunded_at, amount_cents, fee_refund_cents, return_shipping_cents, item_returned, restocked, reason, external_ref, created_by)
    values (${a.saleId}, ${a.refundedAt ? new Date(a.refundedAt) : new Date()}, ${a.amountCents}, ${a.feeRefundCents ?? 0}, ${a.returnShippingCents ?? 0}, ${!!a.itemReturned}, ${restock}, ${a.reason ?? null}, ${a.externalRef ?? null}, ${a.userId ?? null})
    returning id`)[0];
  const saleStatus = full ? "refunded" : "partially_refunded";
  await tx`update sales set status = ${saleStatus} where id = ${a.saleId}`;
  const itemStatus = restock ? "in_stock" : a.itemReturned ? "returned" : sale.item_status;
  if (itemStatus !== sale.item_status) await tx`update items set status = ${itemStatus}, sold_at = ${restock ? null : sale.sold_at} where id = ${sale.item_id}`;
  if (sale.order_id && full) {
    const open = (await tx`select 1 from sales where order_id = ${sale.order_id} and status in ('completed','partially_refunded')`).length;
    if (!open) await tx`update orders set status = ${a.itemReturned ? "returned" : "refunded"} where id = ${sale.order_id}`;
  }
  return { refundId: refund.id, saleStatus, itemStatus };
}

/**
 * Undo a sale that should never have been recorded (a mis-tap, a canceled order before shipping).
 * The item goes back on the shelf, the order is canceled if nothing else is on it, and listings that this
 * sale closed or flagged for take-down are put back the way they were. Use a refund instead once money has moved.
 */
export async function cancelSale(tx: Tx, saleId: string): Promise<{ itemId: string; orderCanceled: boolean }> {
  const sale = (await tx`select id, item_id, order_id, channel_id, status from sales where id = ${saleId} for update`)[0];
  if (!sale) throw new UserError("Sale not found.");
  if (sale.status === "canceled") return { itemId: sale.item_id, orderCanceled: false };
  if ((await tx`select 1 from refunds where sale_id = ${saleId} limit 1`).length) throw new UserError("This sale already has a refund on it, so it can't be undone. It stays in the records as refunded.");
  await tx`update sales set status = 'canceled' where id = ${saleId}`;
  let orderCanceled = false;
  if (sale.order_id && !(await tx`select 1 from sales where order_id = ${sale.order_id} and status in ('completed','partially_refunded') limit 1`).length) {
    await tx`update orders set status = 'canceled' where id = ${sale.order_id}`;
    orderCanceled = true;
  }
  if (sale.channel_id) await tx`update listings set status = 'ready' where item_id = ${sale.item_id} and channel_id = ${sale.channel_id} and status = 'sold'`;
  // take-down requests this sale raised are no longer needed, as long as she hasn't already removed the listing
  const open = await tx`update tasks set status = 'dismissed', done_at = now() where kind = 'delist' and item_id = ${sale.item_id} and status = 'open' returning listing_id`;
  const ids = open.map((o) => o.listing_id).filter(Boolean);
  if (ids.length) await tx`update listings set status = 'active' where id in ${tx(ids)} and status = 'delist_needed'`;
  await tx`update items i set sold_at = null,
             status = case when exists (select 1 from listings l where l.item_id = i.id and l.status = 'active') then 'listed' else 'in_stock' end
           where i.id = ${sale.item_id} and i.status in ('sold','shipped','reserved')`;
  return { itemId: sale.item_id, orderCanceled };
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
