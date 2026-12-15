// Pick, pack and ship. Everything here works for a fulfillment account with no money access:
// it reads orders and the money-free order_lines view, never the sales table.
// The few steps that do touch sales (shipping cost, canceling, creating an order) say so and need money access.
import type { Tx } from "@/lib/db";
import { allocate } from "@/lib/money";
import { classifyScan } from "@/lib/codes";
import { fmtDate } from "@/lib/time";
import { cancelSale, recordSale, UserError, type SaleInput } from "@/server/core";
import { dismissHoldTasks, raiseHoldTasks, settleHoldTasks } from "@/server/listings";
import { binOrder } from "@/server/locations";

export const OPEN_STATUSES = ["awaiting_fulfillment", "picked", "packed"] as const;
export const DONE_STATUSES = ["delivered", "returned", "refunded", "canceled"] as const;
export const ORDER_STATUS_LABEL: Record<string, string> = {
  awaiting_fulfillment: "Awaiting", picked: "Picked", packed: "Packed", shipped: "Shipped",
  delivered: "Delivered", returned: "Returned", refunded: "Refunded", canceled: "Canceled",
};
/** Lines that still need to go out the door. Refunded and canceled lines are left out of picking and packing. */
const ACTIVE_LINE = ["completed", "partially_refunded"];

export type OrderLine = {
  sale_id: string; order_id: string; line_status: string;
  pick_scanned_at: Date | null; pack_scanned_at: Date | null;
  /**
   * True for a sale of "one of these" where the exact physical item hasn't been chosen yet. Such a line has no item,
   * item number or shelf until a unit is matched to it at picking (core.bindSaleItem; that screen is a separate piece of work).
   * It is always shown, and the order can't be marked packed while one is open.
   */
  needs_unit: boolean;
  item_id: string | null; item_code: string | null; display_name: string; brand: string | null; size: string | null; color: string | null;
  location_code: string | null; photo_path: string | null; item_status: string | null;
};
/** Shared columns for an order line. Left join: a line with no unit chosen yet must still appear. Works with either shape of order_lines. */
const lineCols = (tx: Tx) => tx`
  ol.sale_id, ol.order_id, ol.item_id, ol.status as line_status, ol.pick_scanned_at, ol.pack_scanned_at, (ol.item_id is null) as needs_unit,
  i.item_code, coalesce(i.display_name, to_jsonb(ol) ->> 'display_name', 'Item not chosen yet') as display_name, i.brand, i.size, i.color,
  i.location_code, i.photo_path, i.status as item_status`;
export type Order = {
  id: string; status: string; external_order_id: string | null; buyer: string | null; channel_id: string | null; channel_name: string | null;
  ordered_at: Date; ship_by: Date | null;
  /** the ship-by day in the business time zone, as YYYY-MM-DD (for the date box) */
  ship_by_date: string | null; packing_notes: string | null; tracking: string | null; carrier: string | null;
  has_label: boolean; shipped_at: Date | null; delivered_at: Date | null; updated_at: Date; lines: OrderLine[];
};

async function linesFor(tx: Tx, orderIds: string[]): Promise<OrderLine[]> {
  if (!orderIds.length) return [];
  return tx<OrderLine[]>`
    select ${lineCols(tx)}
    from order_lines ol left join v_items i on i.id = ol.item_id
    where ol.order_id in ${tx(orderIds)} and ol.status <> 'canceled'
    order by (i.location_code is null), ${binOrder(tx, "i.location_code")}, i.item_code`;
}

export async function listOrders(tx: Tx, statuses: readonly string[], limit = 200): Promise<Order[]> {
  if (!statuses.length) return [];
  const open = statuses.every((s) => (OPEN_STATUSES as readonly string[]).includes(s));
  const orders = await tx<Order[]>`
    select o.id, o.status, o.external_order_id, o.buyer, o.channel_id, c.name as channel_name, o.ordered_at, o.ship_by, (o.ship_by at time zone app.tz())::date::text as ship_by_date, o.packing_notes,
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
    select o.id, o.status, o.external_order_id, o.buyer, o.channel_id, c.name as channel_name, o.ordered_at, o.ship_by, (o.ship_by at time zone app.tz())::date::text as ship_by_date, o.packing_notes,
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

/**
 * Everything to pull for orders that are waiting, in walking order by shelf/bin. Items with no shelf come back separately.
 * Bin codes sort the way a person reads them (A-2 before A-10): locations.binOrder, the one shelf-order rule.
 */
export async function getPickList(tx: Tx): Promise<{ shelved: PickLine[]; unshelved: PickLine[]; needsUnit: PickLine[]; all: PickLine[] }> {
  const all = await tx<PickLine[]>`
    select ${lineCols(tx)}, o.external_order_id, c.name as channel_name, o.ship_by, o.buyer
    from order_lines ol join orders o on o.id = ol.order_id left join v_items i on i.id = ol.item_id left join channels c on c.id = o.channel_id
    where o.status = 'awaiting_fulfillment' and ol.status in ${tx(ACTIVE_LINE)}
    order by (i.location_code is null), ${binOrder(tx, "i.location_code")}, i.item_code`;
  // lines with no unit chosen yet have nothing to walk to; they are listed apart and can't be checked off by scanning here
  return { shelved: all.filter((l) => l.location_code), unshelved: all.filter((l) => !l.location_code && !l.needs_unit), needsUnit: all.filter((l) => l.needs_unit), all };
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
    const next = all.filter((l) => !l.pick_scanned_at && l.item_code).slice(0, 1);
    const open = all.filter((l) => l.needs_unit).length;
    const picked = (await tx`
      select 1 from order_lines ol join orders o on o.id = ol.order_id join items i on i.id = ol.item_id
      where i.item_code = ${value} and o.status in ('picked','packed') and ol.status in ${tx(ACTIVE_LINE)}`).length > 0;
    if (picked) return { result: "already", itemCode: value, name: (await describeItem(tx, value)) ?? value, message: `${value} was already picked.` };
    return {
      result: "wrong", scanned: value, scannedName: await describeItem(tx, value),
      message: `${value} isn't on the picking list. Put it back where it was.${open ? ` (${open === 1 ? "One order line is" : `${open} order lines are`} waiting for "any one of these" to be chosen; that can't be done by scanning on this screen yet.)` : ""}`,
      expected: next.map((l) => ({ itemCode: l.item_code!, name: l.display_name, location: l.location_code })),
    };
  }
  if (line.pick_scanned_at) return { result: "already", itemCode: value, name: line.display_name, message: `${value} was already picked.` };
  await tx`select app.mark_scanned(${line.sale_id}, 'pick')`;
  // counted over lines that have an item; a line still waiting for its unit keeps the order on Awaiting (checked below)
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
  const waiting = lines.filter((l) => !l.pack_scanned_at).map((l) => ({ itemCode: l.item_code ?? "Any one", name: l.display_name, location: l.location_code }));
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
  const unchosen = lines.filter((l) => l.needs_unit);
  if (unchosen.length) throw new UserError(`${unchosen.length === 1 ? `One line (${unchosen[0].display_name}) doesn't` : `${unchosen.length} lines don't`} have a specific item chosen yet, so this order can't be packed.`);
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
  const itemIds = lines.map((l) => l.item_id).filter((x): x is string => !!x);
  if (itemIds.length) await tx`update items set status = 'shipped' where id in ${tx(itemIds)} and status = 'sold'`;
  if (a.shippingCostCents != null) await setShippingCost(tx, orderId, a.shippingCostCents);
}

/** What the seller paid to ship this order, split across its sales. Needs money access (it writes to sales). */
export async function setShippingCost(tx: Tx, orderId: string, cents: number): Promise<void> {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new UserError("Enter what the shipping cost, like 5.25.");
  const ids = (await tx<{ sale_id: string }[]>`
    select ol.sale_id from order_lines ol left join items i on i.id = ol.item_id
    where ol.order_id = ${orderId} and ol.status <> 'canceled' order by i.item_seq nulls last, ol.sale_id`).map((x) => x.sale_id);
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
 * Owner or partner with money access only. Every sale is undone through core.cancelSale, so listings and take-down
 * to-dos are put back the same way as any other undo, then this module's listing follow-up runs for each item.
 */
export async function cancelOrder(tx: Tx, orderId: string): Promise<{ items: number }> {
  if (!(await tx`select app.can_fin_write() as ok`)[0].ok) throw new UserError("Canceling an order changes sales records, so it needs an owner or partner with money access.");
  const order = (await tx`select id, status from orders where id = ${orderId} for update`)[0];
  if (!order) throw new UserError("Order not found.");
  if (!(OPEN_STATUSES as readonly string[]).includes(order.status)) throw new UserError("This order has already shipped or closed. Use a refund or return on the sale instead.");
  const sales = await tx<{ id: string; item_id: string | null; channel_id: string | null; status: string }[]>`select id, item_id, channel_id, status from sales where order_id = ${orderId} and status <> 'canceled'`;
  if (sales.some((s) => s.status !== "completed")) throw new UserError("Part of this order already has a refund on it. Finish it from the sale's page instead of canceling.");
  for (const s of sales) {
    await cancelSale(tx, s.id);
  }
  await tx`update orders set status = 'canceled' where id = ${orderId} and status <> 'canceled'`;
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

export type Hold = { id: string | null; reason: string; until: string | null; placed_by_name: string | null; placed_at: Date | null };
export type HeldItem = {
  id: string; item_code: string; display_name: string; location_code: string | null; photo_path: string | null; updated_at: Date;
  reason: string; until: string | null; placed_at: Date | null; placed_by_name: string | null; listed_on: string | null;
};
const NO_REASON = "Set aside (no reason recorded)";
const HOLD_ROLES_MSG = "Your account can't put items on hold. Ask the owner if you need access.";

/** Whoever placed a hold, by name when the viewer may see names (the owner, a partner, or the person themself). */
const placedBy = (tx: Tx) => tx`(select coalesce(nullif(p.display_name, ''), p.email) from profiles p where p.user_id = h.placed_by)`;

export async function listHeld(tx: Tx, limit = 200): Promise<HeldItem[]> {
  return tx<HeldItem[]>`
    select i.id, i.item_code, i.display_name, i.location_code, i.photo_path, i.updated_at,
           coalesce(h.reason, ${NO_REASON}) as reason, h.until::text as until, h.placed_at, ${placedBy(tx)} as placed_by_name,
           (select string_agg(distinct c.name, ', ') from listings l join channels c on c.id = l.channel_id
             where l.status = 'active' and (l.item_id = i.id or exists (select 1 from listing_items li where li.listing_id = l.id and li.item_id = i.id))) as listed_on
    from v_items i left join item_holds h on h.item_id = i.id and h.released_at is null
    where i.status = 'reserved' order by h.until nulls last, i.updated_at desc limit ${limit}`;
}

/** The hold on an item right now, or null. An item counts as held while its status says so; the hold row carries the why. */
export async function activeHold(tx: Tx, itemId: string): Promise<Hold | null> {
  const r = (await tx<(Hold & { status: string })[]>`
    select i.status, h.id, coalesce(h.reason, ${NO_REASON}) as reason, h.until::text as until, h.placed_at, ${placedBy(tx)} as placed_by_name
    from items i left join item_holds h on h.item_id = i.id and h.released_at is null where i.id = ${itemId}`)[0];
  if (!r || r.status !== "reserved") return null;
  return { id: r.id, reason: r.reason, until: r.until, placed_by_name: r.placed_by_name, placed_at: r.placed_at };
}
/** Active holds for many items at once, keyed by item id. For showing the hold wherever an item appears. */
export async function holdsFor(tx: Tx, itemIds: string[]): Promise<Record<string, Hold>> {
  if (!itemIds.length) return {};
  const rows = await tx<(Hold & { item_id: string })[]>`
    select i.id as item_id, h.id, coalesce(h.reason, ${NO_REASON}) as reason, h.until::text as until, h.placed_at, ${placedBy(tx)} as placed_by_name
    from items i left join item_holds h on h.item_id = i.id and h.released_at is null where i.id in ${tx(itemIds)} and i.status = 'reserved'`;
  return Object.fromEntries(rows.map(({ item_id, ...h }) => [item_id, h]));
}
export const describeHold = (h: Pick<Hold, "reason" | "until">) => `${h.reason}${h.until ? `, until ${fmtDate(h.until)}` : ""}`;

export type HoldEvent = { id: string; reason: string; until: string | null; placed_at: Date; placed_by_name: string | null; released_at: Date | null; release_reason: string | null };
/** Every hold this item has had, newest first. */
export async function holdHistory(tx: Tx, itemId: string): Promise<HoldEvent[]> {
  return tx<HoldEvent[]>`
    select h.id, h.reason, h.until::text as until, h.placed_at, ${placedBy(tx)} as placed_by_name, h.released_at, h.release_reason
    from item_holds h where h.item_id = ${itemId} order by h.placed_at desc limit 50`;
}

/** Holds that have ended, newest first: who it was for, when it ended and why (released, expired, or sold anyway and the reason given). */
export async function recentlyLifted(tx: Tx, limit = 20): Promise<(HoldEvent & { item_code: string; display_name: string })[]> {
  return tx<(HoldEvent & { item_code: string; display_name: string })[]>`
    select h.id, h.reason, h.until::text as until, h.placed_at, ${placedBy(tx)} as placed_by_name, h.released_at, h.release_reason, i.item_code, i.display_name
    from item_holds h join v_items i on i.id = h.item_id where h.released_at is not null order by h.released_at desc limit ${limit}`;
}

/**
 * Put an item on hold so it isn't promised to anyone else. A reason is required; "until" (YYYY-MM-DD) is optional and the
 * hold lifts by itself after that day. If the item is listed somewhere, a to-do is raised to pause or remove each listing,
 * because nothing in this app changes a marketplace for her.
 */
export async function holdItem(tx: Tx, raw: string, a: { reason: string; until?: string | null; userId?: string | null }): Promise<{ itemCode: string; name: string; listingTasks: number }> {
  const { kind, value } = classifyScan(raw);
  if (kind !== "item") throw new UserError("That isn't an item label. Scan the label on the item itself.");
  const reason = (a?.reason ?? "").trim();
  if (reason.length < 2) throw new UserError("Say why this is on hold, like who it's for. A few words is enough.");
  if (reason.length > 200) throw new UserError("Keep the reason short, under 200 characters.");
  const until = (a.until ?? "").trim() || null;
  if (until) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new UserError("Pick the last day of the hold, or leave it blank.");
    if ((await tx`select (${until}::date < app.today()) as past`)[0].past) throw new UserError("The hold's last day is in the past.");
  }
  const item = (await tx`select id, item_code, status, display_name from v_items where item_code = ${value}`)[0];
  if (!item) throw new UserError(`${value} isn't in the system.`);
  if (item.status === "reserved") throw new UserError(`${value} is already on hold.`);
  if (!["in_stock", "listed", "processing"].includes(item.status)) throw new UserError(`${value} can't be put on hold because it is ${String(item.status).replace(/_/g, " ")}.`);
  if (!(await tx`select app.has_role('owner','partner','inventory_assistant','fulfillment_assistant') as ok`)[0].ok) throw new UserError(HOLD_ROLES_MSG);
  const r = await tx`update items set status = 'reserved' where id = ${item.id} and status in ('in_stock','listed','processing') returning id`;
  if (!r.length) throw new UserError(HOLD_ROLES_MSG);
  await tx`insert into item_holds (item_id, reason, until, placed_by) values (${item.id}, ${reason}, ${until}, ${a.userId ?? null})`;
  const listingTasks = await raiseHoldTasks(tx, { id: item.id, item_code: item.item_code });
  return { itemCode: item.item_code, name: item.display_name, listingTasks };
}

/** Lift a hold. Works with or without a signed-in user, so the nightly job can use it. */
async function liftHold(tx: Tx, itemId: string, why: string): Promise<boolean> {
  const item = (await tx`
    update items i set status = case when exists (select 1 from listings l where l.status = 'active' and (l.item_id = i.id
        or exists (select 1 from listing_items li where li.listing_id = l.id and li.item_id = i.id))) then 'listed' else 'in_stock' end
    where i.id = ${itemId} and i.status = 'reserved' returning i.id, i.item_code`)[0];
  const hold = (await tx`
    update item_holds set released_at = now(), released_by = app.uid(), release_reason = ${why}
    where item_id = ${itemId} and released_at is null returning placed_at`)[0];
  if (item) await settleHoldTasks(tx, { id: item.id, item_code: item.item_code }, hold?.placed_at ?? null);
  return !!item;
}
/** Release a hold. The item goes back to listed if it still has a live listing, otherwise back in stock. */
export async function releaseItem(tx: Tx, itemId: string): Promise<void> {
  if (!(await liftHold(tx, itemId, "released"))) throw new UserError("That item isn't on hold any more.");
}
/**
 * For the scheduled daily job: lifts every hold whose last day has passed (in the business time zone).
 * Takes any transaction, including the privileged one the job runs with. Returns how many were lifted.
 */
export async function releaseExpiredHolds(tx: Tx): Promise<number> {
  const due = await tx<{ item_id: string }[]>`select item_id from item_holds where released_at is null and until is not null and until < app.today()`;
  for (const d of due) await liftHold(tx, d.item_id, "expired");
  return due.length;
}

/**
 * The gate every sale in this module passes through. A held item is refused with a clear message unless the person chose
 * "Sell it anyway" and typed why; then the hold is closed with that reason on record and its pause to-dos are cleared.
 * Returns what to pass on to core.recordSale.
 */
async function holdGate(tx: Tx, item: { id: string; item_code: string }, overrideReason: string | null | undefined): Promise<{ overrideHold?: true; reason?: string }> {
  const hold = await activeHold(tx, item.id);
  if (!hold) return {};
  const why = (overrideReason ?? "").trim();
  if (why.length < 2) throw new UserError(`${item.item_code} is on hold (${describeHold(hold)}). Release the hold first, or choose "Sell it anyway" and say why.`);
  const note = `Sold anyway: ${why.slice(0, 200)}`;
  const closed = await tx`update item_holds set released_at = now(), released_by = app.uid(), release_reason = ${note} where item_id = ${item.id} and released_at is null returning id`;
  if (!closed.length) await tx`insert into item_holds (item_id, reason, placed_at, released_at, released_by, release_reason) values (${item.id}, ${NO_REASON}, now(), now(), app.uid(), ${note})`;
  await dismissHoldTasks(tx, item.id);
  return { overrideHold: true, reason: why };
}

/** core.recordSale, with "sell it anyway" passed along when the hold gate above allowed it. */
function sell(tx: Tx, input: SaleInput, gate: { overrideHold?: true }) {
  return recordSale(tx, gate.overrideHold ? { ...input, overrideHold: true } : input);
}

// ---------- creating an order by hand ----------

export type SellableItem = {
  id: string; item_code: string; display_name: string; photo_path: string | null; location_code: string | null; status: string; listed_price_cents: number | null;
  /** set when the item is on hold: the sale is refused unless she chooses "Sell it anyway" and says why */
  hold: Hold | null;
};
/** Look up a scanned item for a new order and say plainly if it can't be sold. A held item comes back with its hold. */
export async function findSellableItem(tx: Tx, raw: string): Promise<SellableItem> {
  const { kind, value } = classifyScan(raw);
  if (kind !== "item") throw new UserError("That isn't an item label. Scan the label on the item itself.");
  const item = (await tx<Omit<SellableItem, "hold">[]>`
    select i.id, i.item_code, i.display_name, i.photo_path, i.location_code, i.status,
           (select l.price_cents from listings l where l.item_id = i.id and l.status in ('active','ready') and l.price_cents is not null order by l.updated_at desc limit 1) as listed_price_cents
    from v_items i where i.item_code = ${value}`)[0];
  if (!item) throw new UserError(`${value} isn't in the system.`);
  if (["sold", "shipped"].includes(item.status)) throw new UserError(`${value} is already sold. It can't be sold twice.`);
  if (["reserved_label", "donated", "disposed", "removed", "damaged"].includes(item.status)) throw new UserError(`${value} isn't available to sell (${item.status.replace(/_/g, " ")}).`);
  if (item.status === "returned") throw new UserError(`${value} came back as a return and hasn't been checked yet. Look it over under What's Available, Returns to check, then it can be sold again.`);
  return { ...item, hold: await activeHold(tx, item.id) };
}

export type ManualOrderInput = {
  channelId: string | null; externalOrderId?: string | null; buyer?: string | null; shipBy?: Date | string | null; packingNotes?: string | null;
  shippingChargedCents?: number | null;
  /** overrideHoldReason: only for an item that is on hold, when she chose "Sell it anyway" */
  lines: { itemId: string; grossCents: number; overrideHoldReason?: string | null }[]; userId?: string | null;
};
/** One order, one sale per item. Every sale goes through core.recordSale, which blocks double selling and raises take-down tasks. */
export async function createManualOrder(tx: Tx, a: ManualOrderInput): Promise<{ orderId: string; sales: number; delistTasks: number; holdOverrides: number }> {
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
  const overrides: { item_code: string; reason: string }[] = [];
  for (let n = 0; n < a.lines.length; n++) {
    const line = a.lines[n];
    const item = (await tx<{ id: string; item_code: string }[]>`select id, item_code from items where id = ${line.itemId}`)[0];
    const gate = item ? await holdGate(tx, item, line.overrideHoldReason) : {};
    if (gate.overrideHold && item) overrides.push({ item_code: item.item_code, reason: gate.reason! });
    const r = await sell(tx, {
      itemId: line.itemId, channelId: a.channelId, grossCents: line.grossCents, shippingChargedCents: shipParts[n], userId: a.userId,
      orderId, order: orderId ? null : { externalOrderId: ext, buyer: a.buyer?.trim() || null, shipBy: a.shipBy || null, packingNotes: a.packingNotes?.trim() || null },
    }, gate);
    orderId = r.orderId; delistTasks += r.delistTasks;
  }
  for (const o of overrides) await tx`select app.log_order_change(${orderId}, 'hold_override', ${tx.json(o)})`;
  return { orderId: orderId!, sales: a.lines.length, delistTasks, holdOverrides: overrides.length };
}

/** 11:59 pm on a calendar day in the business time zone. "Ship by the 18th" means the end of the 18th where the business is. */
export async function endOfBusinessDay(tx: Tx, day: string): Promise<Date> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new UserError("Pick a ship-by date.");
  return (await tx<{ t: Date }[]>`select ((${day}::date + time '23:59') at time zone app.tz()) as t`)[0].t;
}

// ---------- corrections: fix an order after it was created ----------

export type OrderEdit = { buyer?: string | null; externalOrderId?: string | null; shipByDate?: string | null; packingNotes?: string | null; carrier?: string | null; tracking?: string | null };
const trimOrNull = (v: string | null | undefined) => { const s = (v ?? "").trim(); return s === "" ? null : s; };

/**
 * Change an order's buyer, order number, ship-by day, packing note, carrier or tracking after it was created.
 * Only the fields passed are touched. The owner or a partner may change all of them; a fulfillment assistant may fix the
 * packing note, carrier and tracking. Every change is kept in the order's history by the database.
 */
export async function updateOrderDetails(tx: Tx, orderId: string, a: OrderEdit): Promise<{ changed: string[] }> {
  const o = (await tx`select id, status, channel_id, buyer, external_order_id, (ship_by at time zone app.tz())::date::text as ship_by_date, packing_notes, carrier, tracking from orders where id = ${orderId}`)[0];
  if (!o) throw new UserError("Order not found.");
  if (o.status === "canceled") throw new UserError("This order was canceled, so it can't be edited.");
  const role = (await tx`select app.my_role() as role`)[0].role as string | null;
  const admin = role === "owner" || role === "partner";
  if (!admin && role !== "fulfillment_assistant") throw new UserError("Your account can't change orders. Ask the owner if you need access.");
  const next = {
    buyer: a.buyer === undefined ? o.buyer : trimOrNull(a.buyer),
    external_order_id: a.externalOrderId === undefined ? o.external_order_id : trimOrNull(a.externalOrderId),
    ship_by_date: a.shipByDate === undefined ? o.ship_by_date : trimOrNull(a.shipByDate),
    packing_notes: a.packingNotes === undefined ? o.packing_notes : trimOrNull(a.packingNotes),
    carrier: a.carrier === undefined ? o.carrier : trimOrNull(a.carrier),
    tracking: a.tracking === undefined ? o.tracking : trimOrNull(a.tracking),
  };
  const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== o[k]);
  if (!changed.length) return { changed: [] };
  if (!admin && changed.some((k) => ["buyer", "external_order_id", "ship_by_date"].includes(k)))
    throw new UserError("Only the owner or a partner can change the buyer, order number or ship-by date. You can fix the packing note, carrier and tracking.");
  if (next.ship_by_date && !/^\d{4}-\d{2}-\d{2}$/.test(next.ship_by_date)) throw new UserError("Pick a ship-by date, or clear it.");
  for (const [k, max, label] of [["buyer", 120, "The buyer"], ["external_order_id", 80, "The order number"], ["carrier", 40, "The carrier"], ["tracking", 80, "The tracking number"], ["packing_notes", 1000, "The packing note"]] as const)
    if ((next[k]?.length ?? 0) > max) throw new UserError(`${label} is too long.`);
  if (changed.includes("external_order_id") && next.external_order_id && o.channel_id
    && (await tx`select 1 from orders where channel_id = ${o.channel_id} and external_order_id = ${next.external_order_id} and id <> ${orderId}`).length)
    throw new UserError(`Order ${next.external_order_id} is already in the system for that marketplace.`);
  const r = await tx`
    update orders set buyer = ${next.buyer}, external_order_id = ${next.external_order_id}, packing_notes = ${next.packing_notes},
      carrier = ${next.carrier}, tracking = ${next.tracking},
      ship_by = ${changed.includes("ship_by_date") ? tx`case when ${next.ship_by_date}::date is null then null else ((${next.ship_by_date}::date + time '23:59') at time zone app.tz()) end` : tx`ship_by`}
    where id = ${orderId} returning id`;
  if (!r.length) throw new UserError("Your account can't change orders. Ask the owner if you need access.");
  return { changed };
}

const STEPS = ["awaiting_fulfillment", "picked", "packed", "shipped", "delivered"] as const;
export type StepStatus = (typeof STEPS)[number];
/** The earlier steps an order can be moved back to from where it is now, nearest first. Empty when there is nothing to undo here. */
export function stepsBack(status: string): StepStatus[] {
  const n = (STEPS as readonly string[]).indexOf(status);
  return n <= 0 ? [] : STEPS.slice(0, n).reverse();
}

/**
 * Move an order back to an earlier step, with a reason (un-deliver, un-ship, un-pack, un-pick).
 * Items follow: un-shipping turns its items from shipped back to sold. Scan marks are cleared for the steps undone,
 * so the pack scan has to be done again before "Packed" unlocks. The reason is written to the order's history.
 * Owner, partner or fulfillment assistant. Money is not touched: a shipping cost already recorded stays on the sale.
 */
export async function stepBackOrder(tx: Tx, orderId: string, to: string, reason: string): Promise<{ from: string; to: StepStatus }> {
  if (!(await tx`select app.has_role('owner','partner','fulfillment_assistant') as ok`)[0].ok) throw new UserError("Your account can't change orders. Ask the owner if you need access.");
  const why = (reason ?? "").trim();
  if (why.length < 3) throw new UserError("Say why this is being moved back. A few words is enough.");
  const order = (await tx`select id, status from orders where id = ${orderId} for update`)[0];
  if (!order) throw new UserError("Order not found.");
  const from = (STEPS as readonly string[]).indexOf(order.status);
  if (from < 0) throw new UserError(`This order is ${ORDER_STATUS_LABEL[order.status]?.toLowerCase() ?? order.status}. That is changed from the sale's page (refund, return or undo), not here.`);
  let target = (STEPS as readonly string[]).indexOf(to);
  if (target < 0) throw new UserError("Choose which step to move this order back to.");
  if (target >= from) throw new UserError(`This order is ${ORDER_STATUS_LABEL[order.status].toLowerCase()}, so it can only be moved back to an earlier step.`);
  const lines = await tx<{ sale_id: string; item_id: string | null; pick_scanned_at: Date | null }[]>`
    select sale_id, item_id, pick_scanned_at from order_lines where order_id = ${orderId} and status in ${tx(ACTIVE_LINE)}`;
  // "Picked" only means something if every item was scanned off the shelf. An order packed straight from Awaiting goes back to Awaiting.
  if (STEPS[target] === "picked" && lines.some((l) => !l.pick_scanned_at)) target = 0;
  const PACKED = 2, SHIPPED = 3, DELIVERED = 4;
  const itemIds = lines.map((l) => l.item_id).filter((x): x is string => !!x);
  if (from >= SHIPPED && target < SHIPPED && itemIds.length)
    await tx`update items set status = 'sold' where id in ${tx(itemIds)} and status = 'shipped'`;
  if (target < PACKED) for (const l of lines) await tx`select app.clear_scanned(${l.sale_id}, ${target === 0 ? "pick" : "pack"})`;
  const r = await tx`
    update orders set status = ${STEPS[target]},
      shipped_at = ${target < SHIPPED ? tx`null` : tx`shipped_at`}, delivered_at = ${target < DELIVERED ? tx`null` : tx`delivered_at`}
    where id = ${orderId} returning id`;
  if (!r.length) throw new UserError("Your account can't change orders. Ask the owner if you need access.");
  await tx`select app.log_order_change(${orderId}, 'step_back', ${tx.json({ from: order.status, to: STEPS[target], reason: why.slice(0, 300) })})`;
  return { from: order.status, to: STEPS[target] };
}

/**
 * Take one item off an order that hasn't shipped. The sale is undone through core.cancelSale, so the item, its listings
 * and any take-down to-dos go back the way they were. Owner or partner with money access.
 * The buyer-paid shipping recorded on the other lines is left as it is.
 */
export async function removeOrderItem(tx: Tx, orderId: string, saleId: string, reason?: string | null): Promise<{ orderCanceled: boolean; itemCode: string }> {
  if (!(await tx`select app.can_fin_write() as ok`)[0].ok) throw new UserError("Removing an item undoes its sale, so it needs an owner or partner with money access.");
  const order = (await tx`select id, status from orders where id = ${orderId} for update`)[0];
  if (!order) throw new UserError("Order not found.");
  if (!(OPEN_STATUSES as readonly string[]).includes(order.status)) throw new UserError("This order has already shipped or closed. Use a refund or return on the sale instead.");
  const sale = (await tx`select s.id, s.item_id, s.channel_id, s.status, coalesce(i.item_code, 'The line with no item chosen yet') as item_code from sales s left join items i on i.id = s.item_id where s.id = ${saleId} and s.order_id = ${orderId}`)[0];
  if (!sale) throw new UserError("That item isn't on this order.");
  if (sale.status === "canceled") throw new UserError(`${sale.item_code} was already removed from this order.`);
  if (sale.status !== "completed") throw new UserError(`${sale.item_code} already has a refund on it. Finish it from the sale's page instead.`);
  const r = await cancelSale(tx, saleId);
  await tx`select app.log_order_change(${orderId}, 'item_removed', ${tx.json({ item_code: sale.item_code, reason: trimOrNull(reason)?.slice(0, 300) ?? null })})`;
  if (!r.orderCanceled && order.status === "awaiting_fulfillment")
    await tx`update orders set status = 'picked' where id = ${orderId} and status = 'awaiting_fulfillment'
               and exists (select 1 from order_lines ol where ol.order_id = ${orderId} and ol.status in ${tx(ACTIVE_LINE)})
               and not exists (select 1 from order_lines ol where ol.order_id = ${orderId} and ol.status in ${tx(ACTIVE_LINE)} and ol.pick_scanned_at is null)`;
  return { orderCanceled: r.orderCanceled, itemCode: sale.item_code };
}

/**
 * Add an item to an order that hasn't shipped. It is a new sale through core.recordSale on the same order, so the
 * double-selling guard and take-down to-dos apply. A picked or packed order goes back to Awaiting, since the new item
 * still has to be pulled and scanned. Owner or partner with money access.
 */
export async function addOrderItem(tx: Tx, orderId: string, a: { code: string; grossCents: number; overrideHoldReason?: string | null; userId?: string | null }): Promise<{ saleId: string; itemCode: string; delistTasks: number; movedBack: boolean }> {
  if (!(await tx`select app.can_fin_write() as ok`)[0].ok) throw new UserError("Adding an item records a sale, so it needs an owner or partner with money access.");
  const order = (await tx`select id, status, channel_id from orders where id = ${orderId} for update`)[0];
  if (!order) throw new UserError("Order not found.");
  if (!(OPEN_STATUSES as readonly string[]).includes(order.status)) throw new UserError("This order has already shipped or closed, so nothing can be added to it. Create a new order instead.");
  if (!Number.isSafeInteger(a.grossCents) || a.grossCents < 0) throw new UserError("Enter the price it sold for.");
  const item = await findSellableItem(tx, a.code);
  const gate = await holdGate(tx, item, a.overrideHoldReason);
  const r = await sell(tx, { itemId: item.id, channelId: order.channel_id, grossCents: a.grossCents, orderId, userId: a.userId }, gate);
  const moved = await tx`update orders set status = 'awaiting_fulfillment' where id = ${orderId} and status in ('picked','packed') returning id`;
  await tx`select app.log_order_change(${orderId}, 'item_added', ${tx.json({ item_code: item.item_code })})`;
  if (gate.overrideHold) await tx`select app.log_order_change(${orderId}, 'hold_override', ${tx.json({ item_code: item.item_code, reason: gate.reason })})`;
  return { saleId: r.saleId, itemCode: item.item_code, delistTasks: r.delistTasks, movedBack: moved.length > 0 };
}

// ---------- the order's "Changes" history ----------

export type OrderChange = { at: Date; who: string; action: string; lines: string[] };
type RawChange = { at: Date; who: string; action: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null };
const FIELD_LABEL: Record<string, string> = { buyer: "Buyer", external_order_id: "Order number", packing_notes: "Packing note", carrier: "Carrier", tracking: "Tracking number" };
const say = (v: unknown) => (v === null || v === undefined || v === "" ? "blank" : `“${String(v)}”`);

/** Turn one history row into plain sentences. Returns no lines for a row with nothing worth showing. */
export function describeOrderChange(c: RawChange): string[] {
  const a = c.after ?? {}, b = c.before ?? {};
  const label = (s: unknown) => ORDER_STATUS_LABEL[String(s)] ?? String(s);
  if (c.action === "insert") return ["Order created"];
  if (c.action === "delete") return ["Order deleted"];
  if (c.action === "step_back") return [`Moved back from ${label(a.from)} to ${label(a.to)}. Reason: ${String(a.reason ?? "none given")}`];
  if (c.action === "item_removed") return [`${String(a.item_code)} taken off this order${a.reason ? `. Reason: ${String(a.reason)}` : ""}`];
  if (c.action === "item_added") return [`${String(a.item_code)} added to this order`];
  if (c.action === "hold_override") return [`${String(a.item_code)} was on hold and was sold anyway. Reason: ${String(a.reason ?? "none given")}`];
  if (c.action !== "update") return [];
  const out: string[] = [];
  if (a.status !== b.status) out.push(`Status: ${label(b.status)} to ${label(a.status)}`);
  for (const k of Object.keys(FIELD_LABEL)) if ((a[k] ?? null) !== (b[k] ?? null)) out.push(`${FIELD_LABEL[k]}: ${say(b[k])} to ${say(a[k])}`);
  if ((a.ship_by ?? null) !== (b.ship_by ?? null)) out.push(`Ship by: ${b.ship_by ? fmtDate(String(b.ship_by)) : "none"} to ${a.ship_by ? fmtDate(String(a.ship_by)) : "none"}`);
  if ((a.label_document_id ?? null) !== (b.label_document_id ?? null)) out.push(b.label_document_id ? "Shipping label replaced" : "Shipping label added");
  return out;
}

/** Everything that has happened to an order, newest first, in plain words. Money-free, so anyone on the team can read it. */
export async function orderHistory(tx: Tx, orderId: string): Promise<OrderChange[]> {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return [];
  const rows = await tx<RawChange[]>`select at, who, action, before, after from app.order_history(${orderId})`;
  return rows.map((r) => ({ at: r.at, who: r.who, action: r.action, lines: describeOrderChange(r) })).filter((r) => r.lines.length > 0);
}
