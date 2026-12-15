// Pick, pack and ship. Everything here works for a fulfillment account with no money access:
// it reads orders and the money-free order_lines view, never the sales table.
// The few steps that do touch sales (shipping cost, canceling, creating an order) say so and need money access.
import type { Tx } from "@/lib/db";
import { allocate } from "@/lib/money";
import { classifyScan } from "@/lib/codes";
import { recordSale, UserError } from "@/server/core";

export const OPEN_STATUSES = ["awaiting_fulfillment", "picked", "packed"] as const;
export const DONE_STATUSES = ["delivered", "returned", "refunded", "canceled"] as const;
export const ORDER_STATUS_LABEL: Record<string, string> = {
  awaiting_fulfillment: "Awaiting", picked: "Picked", packed: "Packed", shipped: "Shipped",
  delivered: "Delivered", returned: "Returned", refunded: "Refunded", canceled: "Canceled",
};
/** Lines that still need to go out the door. Refunded and canceled lines are left out of picking and packing. */
const ACTIVE_LINE = ["completed", "partially_refunded"];

export type OrderLine = {
  sale_id: string; order_id: string; item_id: string; line_status: string;
  pick_scanned_at: Date | null; pack_scanned_at: Date | null;
  item_code: string; display_name: string; brand: string | null; size: string | null; color: string | null;
  location_code: string | null; photo_path: string | null; item_status: string;
};
export type Order = {
  id: string; status: string; external_order_id: string | null; buyer: string | null; channel_id: string | null; channel_name: string | null;
  ordered_at: Date; ship_by: Date | null; packing_notes: string | null; tracking: string | null; carrier: string | null;
  has_label: boolean; shipped_at: Date | null; delivered_at: Date | null; updated_at: Date; lines: OrderLine[];
};

async function linesFor(tx: Tx, orderIds: string[]): Promise<OrderLine[]> {
  if (!orderIds.length) return [];
  return tx<OrderLine[]>`
    select ol.sale_id, ol.order_id, ol.item_id, ol.status as line_status, ol.pick_scanned_at, ol.pack_scanned_at,
           i.item_code, i.display_name, i.brand, i.size, i.color, i.location_code, i.photo_path, i.status as item_status
    from order_lines ol join v_items i on i.id = ol.item_id
    where ol.order_id in ${tx(orderIds)} and ol.status <> 'canceled'
    order by i.location_code nulls last, i.item_code`;
}

export async function listOrders(tx: Tx, statuses: readonly string[], limit = 200): Promise<Order[]> {
  if (!statuses.length) return [];
  const open = statuses.every((s) => (OPEN_STATUSES as readonly string[]).includes(s));
  const orders = await tx<Order[]>`
    select o.id, o.status, o.external_order_id, o.buyer, o.channel_id, c.name as channel_name, o.ordered_at, o.ship_by, o.packing_notes,
           o.tracking, o.carrier, (o.label_document_id is not null) as has_label, o.shipped_at, o.delivered_at, o.updated_at
    from orders o left join channels c on c.id = o.channel_id
    where o.status in ${tx(statuses as string[])}
    order by ${open ? tx`o.ship_by asc nulls last, o.ordered_at asc` : tx`coalesce(o.shipped_at, o.updated_at) desc`}
    limit ${limit}`;
  const lines = await linesFor(tx, orders.map((o) => o.id));
  return orders.map((o) => ({ ...o, lines: lines.filter((l) => l.order_id === o.id) }));
}

export async function getOrder(tx: Tx, id: string): Promise<Order | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const o = (await tx<Order[]>`
    select o.id, o.status, o.external_order_id, o.buyer, o.channel_id, c.name as channel_name, o.ordered_at, o.ship_by, o.packing_notes,
           o.tracking, o.carrier, (o.label_document_id is not null) as has_label, o.shipped_at, o.delivered_at, o.updated_at
    from orders o left join channels c on c.id = o.channel_id where o.id = ${id}`)[0];
  if (!o) return null;
  return { ...o, lines: await linesFor(tx, [id]) };
}

export async function orderCounts(tx: Tx): Promise<Record<string, number>> {
  const rows = await tx<{ status: string; n: number }[]>`select status, count(*)::int as n from orders group by status`;
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

export const activeLines = (o: Pick<Order, "lines">) => o.lines.filter((l) => ACTIVE_LINE.includes(l.line_status));

// ---------- picking ----------

export type PickLine = OrderLine & { external_order_id: string | null; channel_name: string | null; ship_by: Date | null; buyer: string | null };

/** Everything to pull for orders that are waiting, in walking order by shelf/bin. Items with no shelf come back separately. */
export async function getPickList(tx: Tx): Promise<{ shelved: PickLine[]; unshelved: PickLine[]; all: PickLine[] }> {
  const all = await tx<PickLine[]>`
    select ol.sale_id, ol.order_id, ol.item_id, ol.status as line_status, ol.pick_scanned_at, ol.pack_scanned_at,
           i.item_code, i.display_name, i.brand, i.size, i.color, i.location_code, i.photo_path, i.status as item_status,
           o.external_order_id, c.name as channel_name, o.ship_by, o.buyer
    from order_lines ol join orders o on o.id = ol.order_id join v_items i on i.id = ol.item_id left join channels c on c.id = o.channel_id
    where o.status = 'awaiting_fulfillment' and ol.status in ${tx(ACTIVE_LINE)}
    order by i.location_code collate "C" nulls last, i.item_code`;
  return { shelved: all.filter((l) => l.location_code), unshelved: all.filter((l) => !l.location_code), all };
}

export type ScanOutcome =
  | { result: "ok"; itemCode: string; name: string; orderId: string; orderComplete: boolean; done: number; total: number }
  | { result: "already"; itemCode: string; name: string; message: string }
  | { result: "wrong"; scanned: string; scannedName: string | null; message: string; expected: { itemCode: string; name: string; location: string | null }[] }
  | { result: "not_item"; scanned: string; message: string };

async function describeItem(tx: Tx, code: string): Promise<string | null> {
  return (await tx`select display_name from v_items where item_code = ${code}`)[0]?.display_name ?? null;
}

/** Check an item off the picking list by scanning it. An item that isn't on the list comes back as "wrong" with what to grab next. */
export async function scanPick(tx: Tx, raw: string): Promise<ScanOutcome> {
  const { kind, value } = classifyScan(raw);
  if (kind !== "item") return { result: "not_item", scanned: raw.trim(), message: "That isn't an item label. Scan the label on the item itself." };
  const { all } = await getPickList(tx);
  const line = all.find((l) => l.item_code === value);
  if (!line) {
    const next = all.filter((l) => !l.pick_scanned_at).slice(0, 1);
    const picked = (await tx`
      select 1 from order_lines ol join orders o on o.id = ol.order_id join items i on i.id = ol.item_id
      where i.item_code = ${value} and o.status in ('picked','packed') and ol.status in ${tx(ACTIVE_LINE)}`).length > 0;
    if (picked) return { result: "already", itemCode: value, name: (await describeItem(tx, value)) ?? value, message: `${value} was already picked.` };
    return {
      result: "wrong", scanned: value, scannedName: await describeItem(tx, value),
      message: `${value} isn't on the picking list. Put it back where it was.`,
      expected: next.map((l) => ({ itemCode: l.item_code, name: l.display_name, location: l.location_code })),
    };
  }
  if (line.pick_scanned_at) return { result: "already", itemCode: value, name: line.display_name, message: `${value} was already picked.` };
  await tx`select app.mark_scanned(${line.sale_id}, 'pick')`;
  const moved = await tx`
    update orders set status = 'picked' where id = ${line.order_id} and status = 'awaiting_fulfillment'
      and not exists (select 1 from order_lines ol where ol.order_id = ${line.order_id} and ol.status in ${tx(ACTIVE_LINE)} and ol.pick_scanned_at is null)
    returning id`;
  const total = all.length, done = all.filter((l) => l.pick_scanned_at).length + 1;
  return { result: "ok", itemCode: value, name: line.display_name, orderId: line.order_id, orderComplete: moved.length > 0, done, total };
}

// ---------- packing ----------

/** Scan an item into the box for one order. Anything that doesn't belong to this order is refused and nothing advances. */
export async function scanPack(tx: Tx, orderId: string, raw: string): Promise<ScanOutcome> {
  const order = await getOrder(tx, orderId);
  if (!order) throw new UserError("Order not found.");
  if (!["awaiting_fulfillment", "picked"].includes(order.status)) throw new UserError(`This order is already ${ORDER_STATUS_LABEL[order.status].toLowerCase()}.`);
  const lines = activeLines(order);
  const waiting = lines.filter((l) => !l.pack_scanned_at).map((l) => ({ itemCode: l.item_code, name: l.display_name, location: l.location_code }));
  const { kind, value } = classifyScan(raw);
  if (kind !== "item") return { result: "not_item", scanned: raw.trim(), message: "That isn't an item label. Scan the label on the item itself." };
  const line = lines.find((l) => l.item_code === value);
  if (!line) return {
    result: "wrong", scanned: value, scannedName: await describeItem(tx, value),
    message: `Stop. ${value} does not belong in this order. Don't pack it.`, expected: waiting,
  };
  if (line.pack_scanned_at) return { result: "already", itemCode: value, name: line.display_name, message: `${value} is already scanned for this order.` };
  await tx`select app.mark_scanned(${line.sale_id}, 'pack')`;
  const done = lines.filter((l) => l.pack_scanned_at).length + 1;
  return { result: "ok", itemCode: value, name: line.display_name, orderId, orderComplete: done === lines.length, done, total: lines.length };
}

/** "Packed" only goes through once every physical item in the order has been scanned. */
export async function markPacked(tx: Tx, orderId: string): Promise<void> {
  const order = await getOrder(tx, orderId);
  if (!order) throw new UserError("Order not found.");
  if (!["awaiting_fulfillment", "picked"].includes(order.status)) throw new UserError(`This order is already ${ORDER_STATUS_LABEL[order.status].toLowerCase()}.`);
  const lines = activeLines(order);
  if (!lines.length) throw new UserError("There is nothing left to pack in this order.");
  const missing = lines.filter((l) => !l.pack_scanned_at);
  if (missing.length) throw new UserError(`Scan ${missing.length === 1 ? missing[0].item_code : `${missing.length} more items`} before marking this packed.`);
  const r = await tx`update orders set status = 'packed' where id = ${orderId} and status in ('awaiting_fulfillment','picked') returning id`;
  if (!r.length) throw new UserError("Your account can't update orders. Ask the owner if you need access.");
}

/**
 * Mark a packed order shipped. Items move from sold to shipped.
 * shippingCostCents is only passed for people with money access; it is split across the order's sales so the parts add up exactly.
 */
export async function markShipped(tx: Tx, orderId: string, a: { carrier?: string | null; tracking?: string | null; shippingCostCents?: number | null }): Promise<void> {
  const order = await getOrder(tx, orderId);
  if (!order) throw new UserError("Order not found.");
  if (order.status !== "packed") throw new UserError(order.status === "shipped" ? "This order is already marked shipped." : "Pack this order first: scan each item, then tap Packed.");
  const lines = activeLines(order);
  const r = await tx`
    update orders set status = 'shipped', shipped_at = now(), carrier = ${a.carrier?.trim() || null}, tracking = ${a.tracking?.trim() || null}
    where id = ${orderId} and status = 'packed' returning id`;
  if (!r.length) throw new UserError("Your account can't update orders. Ask the owner if you need access.");
  if (lines.length) await tx`update items set status = 'shipped' where id in ${tx(lines.map((l) => l.item_id))} and status = 'sold'`;
  if (a.shippingCostCents != null) await setShippingCost(tx, orderId, a.shippingCostCents);
}

/** What the seller paid to ship this order, split across its sales. Needs money access (it writes to sales). */
export async function setShippingCost(tx: Tx, orderId: string, cents: number): Promise<void> {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new UserError("Enter what the shipping cost, like 5.25.");
  const ids = (await tx<{ sale_id: string }[]>`
    select ol.sale_id from order_lines ol join items i on i.id = ol.item_id
    where ol.order_id = ${orderId} and ol.status <> 'canceled' order by i.item_seq`).map((x) => x.sale_id);
  if (!ids.length) throw new UserError("This order has no sales to put the shipping cost on.");
  const parts = allocate(cents, ids.map(() => 1));
  const r = await tx`
    update sales s set shipping_cost_cents = v.cents
    from (select unnest(${ids}::uuid[]) as id, unnest(${parts}::bigint[]) as cents) v where s.id = v.id returning s.id`;
  if (r.length !== ids.length) throw new UserError("The shipping cost wasn't saved. Recording costs needs an owner or partner with money access.");
}

export async function markDelivered(tx: Tx, orderId: string): Promise<void> {
  const r = await tx`update orders set status = 'delivered', delivered_at = now() where id = ${orderId} and status = 'shipped' returning id`;
  if (!r.length) throw new UserError("Only a shipped order can be marked delivered.");
}

/**
 * Cancel an order that hasn't shipped: its sales are canceled (they leave the money reports), the items go back to being available.
 * Owner or partner with money access only. Any other listing that was flagged for take-down is restored, since the item didn't sell after all.
 */
export async function cancelOrder(tx: Tx, orderId: string): Promise<{ items: number }> {
  if (!(await tx`select app.can_fin_write() as ok`)[0].ok) throw new UserError("Canceling an order changes sales records, so it needs an owner or partner with money access.");
  const order = (await tx`select id, status from orders where id = ${orderId} for update`)[0];
  if (!order) throw new UserError("Order not found.");
  if (!(OPEN_STATUSES as readonly string[]).includes(order.status)) throw new UserError("This order has already shipped or closed. Use a refund or return on the sale instead.");
  const sales = await tx<{ id: string; item_id: string; status: string }[]>`select id, item_id, status from sales where order_id = ${orderId} and status <> 'canceled'`;
  if (sales.some((s) => s.status !== "completed")) throw new UserError("Part of this order already has a refund on it. Finish it from the sale's page instead of canceling.");
  if (sales.length) {
    const saleIds = sales.map((s) => s.id), itemIds = sales.map((s) => s.item_id);
    await tx`update sales set status = 'canceled' where id in ${tx(saleIds)}`;
    // the listing on the place it sold has closed there; she can relist from the listing queue
    await tx`update listings set status = 'ended' where item_id in ${tx(itemIds)} and status = 'sold'`;
    const restored = await tx`update listings set status = 'active' where item_id in ${tx(itemIds)} and status = 'delist_needed' returning id`;
    if (restored.length) await tx`update tasks set status = 'dismissed', done_at = now() where kind = 'delist' and status = 'open' and listing_id in ${tx(restored.map((x) => x.id))}`;
    await tx`
      update items i set sold_at = null,
        status = case when exists (select 1 from listings l where l.item_id = i.id and l.status = 'active') then 'listed' else 'in_stock' end
      where i.id in ${tx(itemIds)} and i.status = 'sold'`;
  }
  await tx`update orders set status = 'canceled' where id = ${orderId}`;
  return { items: sales.length };
}

// ---------- shipping labels (made on the marketplace, uploaded here) ----------

/** Attach an uploaded label file to an order. The file lives with financial documents, so only people with money access can add it. */
export async function attachLabel(tx: Tx, orderId: string, a: { storagePath: string; filename?: string | null; mime: string; sha256?: string | null; userId?: string | null }): Promise<string> {
  if (!(await tx`select app.can_fin_write() as ok`)[0].ok) throw new UserError("Adding a shipping label needs an owner or partner with money access.");
  if (!(await tx`select 1 from orders where id = ${orderId}`).length) throw new UserError("Order not found.");
  const doc = (await tx`
    insert into documents (kind, storage_path, filename, mime, sha256, extract_status, uploaded_by)
    values ('shipping_label', ${a.storagePath}, ${a.filename ?? null}, ${a.mime}, ${a.sha256 ?? null}, 'verified', ${a.userId ?? null}) returning id`)[0];
  await tx`update orders set label_document_id = ${doc.id} where id = ${orderId}`;
  return doc.id;
}

/**
 * Look up the label file for an order. Call this with a privileged transaction from the print route only, after checking the
 * person is an active team member who handles orders. It only ever returns a document of kind shipping_label.
 */
export async function labelFileForOrder(serviceTx: Tx, orderId: string): Promise<{ storage_path: string; mime: string | null; filename: string | null } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return null;
  return (await serviceTx<{ storage_path: string; mime: string | null; filename: string | null }[]>`
    select d.storage_path, d.mime, d.filename from orders o join documents d on d.id = o.label_document_id
    where o.id = ${orderId} and d.kind = 'shipping_label'`)[0] ?? null;
}

// ---------- "take these down now" ----------

export type DelistTask = {
  id: string; title: string; created_at: Date; item_code: string | null; display_name: string | null; photo_path: string | null;
  channel_name: string | null; external_id: string | null; external_url: string | null;
};
export async function listDelistTasks(tx: Tx): Promise<DelistTask[]> {
  return tx<DelistTask[]>`
    select t.id, t.title, t.created_at, i.item_code, i.display_name, i.photo_path, c.name as channel_name, l.external_id, l.external_url
    from tasks t left join v_items i on i.id = t.item_id left join listings l on l.id = t.listing_id left join channels c on c.id = l.channel_id
    where t.kind = 'delist' and t.status = 'open' order by t.created_at`;
}
/** "Done, I removed it": closes the task and marks that listing ended. */
export async function completeDelist(tx: Tx, taskId: string): Promise<void> {
  const ok = (await tx`select app.complete_delist(${taskId}) as ok`)[0].ok;
  if (!ok) throw new UserError("That one was already taken care of.");
}

// ---------- holds ----------

export type HeldItem = { id: string; item_code: string; display_name: string; location_code: string | null; photo_path: string | null; updated_at: Date };
export async function listHeld(tx: Tx): Promise<HeldItem[]> {
  return tx<HeldItem[]>`select id, item_code, display_name, location_code, photo_path, updated_at from v_items where status = 'reserved' order by updated_at desc`;
}
/** Put an item on hold so it isn't promised to anyone else. */
export async function holdItem(tx: Tx, raw: string): Promise<{ itemCode: string; name: string }> {
  const { kind, value } = classifyScan(raw);
  if (kind !== "item") throw new UserError("That isn't an item label. Scan the label on the item itself.");
  const item = (await tx`select id, item_code, status, display_name from v_items where item_code = ${value}`)[0];
  if (!item) throw new UserError(`${value} isn't in the system.`);
  if (item.status === "reserved") throw new UserError(`${value} is already on hold.`);
  if (!["in_stock", "listed", "processing"].includes(item.status)) throw new UserError(`${value} can't be put on hold because it is ${String(item.status).replace(/_/g, " ")}.`);
  const r = await tx`update items set status = 'reserved' where id = ${item.id} and status in ('in_stock','listed','processing') returning id`;
  if (!r.length) throw new UserError("Your account can't put items on hold. Ask the owner if you need access.");
  return { itemCode: item.item_code, name: item.display_name };
}
/** Release a hold. The item goes back to listed if it still has a live listing, otherwise back in stock. */
export async function releaseItem(tx: Tx, itemId: string): Promise<void> {
  const r = await tx`
    update items i set status = case when exists (select 1 from listings l where l.item_id = i.id and l.status = 'active') then 'listed' else 'in_stock' end
    where i.id = ${itemId} and i.status = 'reserved' returning i.id`;
  if (!r.length) throw new UserError("That item isn't on hold any more.");
}

// ---------- creating an order by hand ----------

export type SellableItem = { id: string; item_code: string; display_name: string; photo_path: string | null; location_code: string | null; status: string; listed_price_cents: number | null };
/** Look up a scanned item for a new order and say plainly if it can't be sold. */
export async function findSellableItem(tx: Tx, raw: string): Promise<SellableItem> {
  const { kind, value } = classifyScan(raw);
  if (kind !== "item") throw new UserError("That isn't an item label. Scan the label on the item itself.");
  const item = (await tx<SellableItem[]>`
    select i.id, i.item_code, i.display_name, i.photo_path, i.location_code, i.status,
           (select l.price_cents from listings l where l.item_id = i.id and l.status in ('active','ready') and l.price_cents is not null order by l.updated_at desc limit 1) as listed_price_cents
    from v_items i where i.item_code = ${value}`)[0];
  if (!item) throw new UserError(`${value} isn't in the system.`);
  if (["sold", "shipped"].includes(item.status)) throw new UserError(`${value} is already sold. It can't be sold twice.`);
  if (["reserved_label", "donated", "disposed", "removed"].includes(item.status)) throw new UserError(`${value} isn't available to sell (${item.status.replace(/_/g, " ")}).`);
  return item;
}

export type ManualOrderInput = {
  channelId: string | null; externalOrderId?: string | null; buyer?: string | null; shipBy?: Date | string | null; packingNotes?: string | null;
  shippingChargedCents?: number | null; lines: { itemId: string; grossCents: number }[]; userId?: string | null;
};
/** One order, one sale per item. Every sale goes through core.recordSale, which blocks double selling and raises take-down tasks. */
export async function createManualOrder(tx: Tx, a: ManualOrderInput): Promise<{ orderId: string; sales: number; delistTasks: number }> {
  if (!a.lines.length) throw new UserError("Scan at least one item for this order.");
  if (new Set(a.lines.map((l) => l.itemId)).size !== a.lines.length) throw new UserError("The same item is in this order twice.");
  if (a.lines.some((l) => !Number.isSafeInteger(l.grossCents) || l.grossCents < 0)) throw new UserError("Enter a price for every item.");
  const ext = a.externalOrderId?.trim() || null;
  if (ext && a.channelId && (await tx`select 1 from orders where channel_id = ${a.channelId} and external_order_id = ${ext}`).length)
    throw new UserError(`Order ${ext} is already in the system for that marketplace.`);
  const ship = a.shippingChargedCents ?? 0;
  if (ship < 0) throw new UserError("Shipping the buyer paid can't be negative.");
  const shipParts = allocate(ship, a.lines.map((l) => l.grossCents));
  let orderId: string | null = null, delistTasks = 0;
  for (let n = 0; n < a.lines.length; n++) {
    const line = a.lines[n];
    const r = await recordSale(tx, {
      itemId: line.itemId, channelId: a.channelId, grossCents: line.grossCents, shippingChargedCents: shipParts[n], userId: a.userId,
      orderId, order: orderId ? null : { externalOrderId: ext, buyer: a.buyer?.trim() || null, shipBy: a.shipBy || null, packingNotes: a.packingNotes?.trim() || null },
    });
    orderId = r.orderId; delistTasks += r.delistTasks;
  }
  return { orderId: orderId!, sales: a.lines.length, delistTasks };
}
