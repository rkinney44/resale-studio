// Scan-to-assign at picking and packing. Everything here works for a fulfillment assistant with no money access:
// it reads orders, the money-free order_lines and v_items views and item holds, and binds a unit to a sale only through
// core.bindSaleItem / core.unbindSaleItem (security definer functions that check the caller's role themselves).
//
// The rule: a sale of "one of these" never gets an arbitrary unit. The person picking scans the one they actually pull,
// and that scan ties that physical unit to the order for good (until it is un-picked before shipping).
import type { Tx } from "@/lib/db";
import { classifyScan } from "@/lib/codes";
import { UserError, bindSaleItem, unbindSaleItem } from "@/server/core";

const ACTIVE = ["completed", "partially_refunded"];
const OPEN = ["awaiting_fulfillment", "picked"];

export type PickLineView = {
  saleId: string; orderId: string; orderLabel: string; buyer: string | null; shipBy: Date | null;
  bound: boolean; itemCode: string | null; name: string; size: string | null; color: string | null;
  productId: string | null; variantId: string | null;
  /** bound: the item's own shelf/bin. Not bound: every bin holding a matching available unit, in natural bin order. */
  bins: { code: string | null; count: number }[];
  /** not bound: how many matching units are available anywhere (some may have no bin) */
  matching: number;
  photoPath: string | null; picked: boolean; packed: boolean;
};

const natural = (a: string | null, b: string | null) => {
  if (a === b) return 0; if (a === null) return 1; if (b === null) return -1;
  return a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });
};

/** The lines to pick: every waiting order, or one order. Bound lines first by bin, then lines waiting for a unit. */
export async function pickLines(tx: Tx, o: { orderId?: string | null } = {}): Promise<PickLineView[]> {
  const where = o.orderId ? tx`ol.order_id = ${o.orderId} and od.status in ${tx(OPEN)}` : tx`od.status = 'awaiting_fulfillment'`;
  const rows = await tx<{
    sale_id: string; order_id: string; external_order_id: string | null; channel_name: string | null; buyer: string | null; ship_by: Date | null;
    item_id: string | null; item_code: string | null; display_name: string; size: string | null; color: string | null; product_id: string | null; variant_id: string | null;
    location_code: string | null; photo_path: string | null; pick_scanned_at: Date | null; pack_scanned_at: Date | null;
  }[]>`
    select ol.sale_id, ol.order_id, od.external_order_id, c.name as channel_name, od.buyer, od.ship_by, ol.item_id, i.item_code,
           coalesce(i.display_name, ol.display_name) as display_name, coalesce(i.size, v.size) as size, coalesce(i.color, v.color) as color,
           ol.product_id, ol.variant_id, i.location_code, coalesce(i.photo_path, (select x.photo_path from v_items x where x.product_id = ol.product_id and x.variant_id is not distinct from ol.variant_id and x.photo_path is not null limit 1)) as photo_path,
           ol.pick_scanned_at, ol.pack_scanned_at
    from order_lines ol join orders od on od.id = ol.order_id left join v_items i on i.id = ol.item_id left join channels c on c.id = od.channel_id left join variants v on v.id = ol.variant_id
    where ${where} and ol.status in ${tx(ACTIVE)}`;
  const unbound = rows.filter((r) => !r.item_id && r.product_id);
  const keys = [...new Set(unbound.map((r) => `${r.product_id}|${r.variant_id ?? ""}`))];
  const bins = new Map<string, { code: string | null; count: number }[]>();
  for (const k of keys) {
    const [p, v] = k.split("|");
    const b = await tx<{ code: string | null; n: number }[]>`
      select i.location_code as code, count(*)::int as n from v_items i
      where i.product_id = ${p} and (${v || null}::uuid is null or i.variant_id = ${v || null}::uuid) and i.status in ('in_stock','listed','processing')
      group by 1`;
    bins.set(k, b.map((x) => ({ code: x.code, count: x.n })).sort((a, c) => natural(a.code, c.code)));
  }
  const out: PickLineView[] = rows.map((r) => {
    const b = r.item_id ? [{ code: r.location_code, count: 1 }] : bins.get(`${r.product_id}|${r.variant_id ?? ""}`) ?? [];
    return {
      saleId: r.sale_id, orderId: r.order_id, orderLabel: `${r.channel_name ?? "Order"}${r.external_order_id ? ` ${r.external_order_id}` : ""}`, buyer: r.buyer, shipBy: r.ship_by,
      bound: !!r.item_id, itemCode: r.item_code, name: r.display_name, size: r.size || null, color: r.color || null, productId: r.product_id, variantId: r.variant_id,
      bins: b, matching: b.reduce((n, x) => n + x.count, 0), photoPath: r.photo_path, picked: !!r.pick_scanned_at, packed: !!r.pack_scanned_at,
    };
  });
  const firstBin = (l: PickLineView) => l.bins.find((x) => x.code)?.code ?? null;
  return out.sort((a, b) => natural(firstBin(a), firstBin(b)) || natural(a.itemCode, b.itemCode) || a.name.localeCompare(b.name));
}

export type PickScanResult =
  | { result: "ok"; saleId: string; itemCode: string; name: string; bound: boolean; mismatch: boolean; message: string; orderComplete: boolean; done: number; total: number }
  | { result: "already"; saleId: string; itemCode: string; name: string; message: string; done: number; total: number }
  /** the right kind of item is expected; the scanned one is a different product or size. canOverride: "it's the right item, the record is wrong" */
  | { result: "wrong"; scanned: string; scannedName: string | null; message: string; expected: string[]; canOverride: boolean }
  | { result: "refused"; scanned: string; message: string }
  | { result: "not_item"; scanned: string; message: string };

type Line = { sale_id: string; item_id: string | null; product_id: string | null; variant_id: string | null; display_name: string; pick_scanned_at: Date | null; pack_scanned_at: Date | null };

/**
 * Scan one item for an order. A line already tied to a unit only accepts that exact unit. A line waiting for "one of
 * these" accepts any available unit of that product and size/color and binds it permanently (core.bindSaleItem).
 * Refused with the reason: held, damaged, returned-but-not-inspected, sold, or anything not on the shelf.
 * With allowMismatch, a different product or size is bound anyway and a review item is raised for the owner.
 * Safe to repeat: the same unit for the same line answers "already".
 */
export async function pickScan(tx: Tx, orderId: string, scannedCode: string, o: { stage?: "pick" | "pack"; allowMismatch?: boolean; saleId?: string | null; userId?: string | null } = {}): Promise<PickScanResult> {
  const stage = o.stage ?? "pick";
  const order = (await tx`select id, status from orders where id = ${orderId}`)[0];
  if (!order) throw new UserError("Order not found.");
  if (!OPEN.includes(order.status)) throw new UserError(`This order is already ${String(order.status).replace(/_/g, " ")}.`);
  const k = classifyScan(scannedCode);
  if (k.kind !== "item") return { result: "not_item", scanned: scannedCode.trim(), message: "That isn't an item label. Scan the label on the item itself." };
  const item = (await tx<{ id: string; item_code: string; status: string; product_id: string | null; variant_id: string | null; display_name: string }[]>`
    select id, item_code, status, product_id, variant_id, display_name from v_items where item_code = ${k.value}`)[0];
  if (!item) return { result: "refused", scanned: k.value, message: `${k.value} isn't in the system. Check the label.` };

  const lines = await tx<Line[]>`select sale_id, item_id, product_id, variant_id, display_name, pick_scanned_at, pack_scanned_at from order_lines where order_id = ${orderId} and status in ${tx(ACTIVE)}`;
  const total = lines.length;
  const doneCount = (ls: Line[]) => ls.filter((l) => l.item_id && (stage === "pick" ? l.pick_scanned_at : l.pack_scanned_at)).length;
  const scanned = (l: Line) => (stage === "pick" ? l.pick_scanned_at : l.pack_scanned_at);
  const mark = async (saleId: string) => {
    if (stage === "pack") { await tx`select app.mark_scanned(${saleId}, 'pick')`; await tx`select app.mark_scanned(${saleId}, 'pack')`; }
    else await tx`select app.mark_scanned(${saleId}, 'pick')`;
  };
  const finish = async () => {
    const now = await tx<Line[]>`select sale_id, item_id, product_id, variant_id, display_name, pick_scanned_at, pack_scanned_at from order_lines where order_id = ${orderId} and status in ${tx(ACTIVE)}`;
    let complete = now.every((l) => l.item_id && scanned(l));
    if (stage === "pick" && complete && order.status === "awaiting_fulfillment") complete = (await tx`update orders set status = 'picked' where id = ${orderId} and status = 'awaiting_fulfillment' returning id`).length > 0;
    return { complete, done: doneCount(now) };
  };

  // 1. this exact unit is already on one of the lines: just check it off
  const mine = lines.find((l) => l.item_id === item.id);
  if (mine) {
    if (scanned(mine)) return { result: "already", saleId: mine.sale_id, itemCode: item.item_code, name: item.display_name, message: `${item.item_code} is already ${stage === "pick" ? "picked" : "scanned for packing"}.`, done: doneCount(lines), total };
    await mark(mine.sale_id);
    const f = await finish();
    return { result: "ok", saleId: mine.sale_id, itemCode: item.item_code, name: item.display_name, bound: false, mismatch: false, message: `${item.item_code} checked off.`, orderComplete: f.complete, done: f.done, total };
  }

  const waiting = lines.filter((l) => !l.item_id && (!o.saleId || l.sale_id === o.saleId));
  const remaining = lines.filter((l) => !(l.item_id && scanned(l))).map((l) => l.display_name);
  if (!waiting.length) {
    return { result: "wrong", scanned: item.item_code, scannedName: item.display_name, canOverride: false, expected: remaining,
      message: `Stop. ${item.item_code} (${item.display_name}) doesn't belong to this order. Put it back.${remaining.length ? ` Still needed: ${remaining.join(", ")}.` : ""}` };
  }

  // 2. is this unit free to go out?
  const refusal = await unavailable(tx, item);
  if (refusal) return { result: "refused", scanned: item.item_code, message: refusal };

  // 3. a line waiting for "one of these": the same product (and size/color when the sale named one)
  const fits = (l: Line) => l.product_id !== null && l.product_id === item.product_id && (l.variant_id === null || l.variant_id === item.variant_id);
  let line = waiting.find(fits) ?? null;
  let mismatch = false;
  if (!line) {
    if (!o.allowMismatch) return { result: "wrong", scanned: item.item_code, scannedName: item.display_name, canOverride: true, expected: waiting.map((l) => l.display_name),
      message: `${item.item_code} is ${item.display_name}, but this order needs ${waiting.map((l) => l.display_name).join(" or ")}. Scan the right one.` };
    line = waiting[0]; mismatch = true;
  }
  try { await bindSaleItem(tx, line.sale_id, item.id, { userId: o.userId ?? null, allowMismatch: mismatch }); }
  catch (e) { if (e instanceof UserError) return { result: "refused", scanned: item.item_code, message: e.message }; throw e; }
  await mark(line.sale_id);
  const f = await finish();
  return { result: "ok", saleId: line.sale_id, itemCode: item.item_code, name: item.display_name, bound: true, mismatch, orderComplete: f.complete, done: f.done, total,
    message: mismatch ? `${item.item_code} is now on this order. The owner will check the record, since it isn't what was ordered.` : `${item.item_code} is now the one for this order.` };
}

/** Why this unit can't go out, in plain words, or null when it can. */
async function unavailable(tx: Tx, item: { id: string; item_code: string; status: string }): Promise<string | null> {
  switch (item.status) {
    case "in_stock": case "listed": case "processing": return null;
    case "reserved": {
      const h = (await tx`select reason from item_holds where item_id = ${item.id} and released_at is null`)[0];
      return `${item.item_code} is on hold${h?.reason ? ` (${h.reason})` : ""}. Use another one, or ask the owner to release the hold.`;
    }
    case "damaged": return `${item.item_code} is marked damaged. Use another one.`;
    case "returned": return `${item.item_code} came back as a return and hasn't been checked yet. Use another one, or inspect it first under Returns.`;
    case "sold": case "shipped": return `${item.item_code} is already sold on another order. Put it back and use another one.`;
    default: return `${item.item_code} isn't available (${item.status.replace(/_/g, " ")}). Use another one.`;
  }
}

/** On the picking list: work out which order a scanned unit belongs to, then scan it there. */
export async function pickListScan(tx: Tx, scannedCode: string, o: { allowMismatch?: boolean; saleId?: string | null; userId?: string | null } = {}): Promise<PickScanResult & { orderId?: string }> {
  const k = classifyScan(scannedCode);
  if (k.kind !== "item") return { result: "not_item", scanned: scannedCode.trim(), message: "That isn't an item label. Scan the label on the item itself." };
  const lines = await pickLines(tx);
  let orderId: string | null = null;
  if (o.saleId) orderId = lines.find((l) => l.saleId === o.saleId)?.orderId ?? null;
  if (!orderId) orderId = lines.find((l) => l.bound && l.itemCode === k.value)?.orderId ?? null;
  if (!orderId) {
    const item = (await tx`select product_id, variant_id from v_items where item_code = ${k.value}`)[0];
    if (item) orderId = lines.find((l) => !l.bound && !l.picked && l.productId === item.product_id && (l.variantId === null || l.variantId === item.variant_id))?.orderId ?? null;
  }
  if (!orderId) {
    const already = (await tx`select 1 from order_lines ol join orders od on od.id = ol.order_id join items i on i.id = ol.item_id where i.item_code = ${k.value} and od.status in ('picked','packed') and ol.status in ${tx(ACTIVE)}`).length > 0;
    if (already) return { result: "refused", scanned: k.value, message: `${k.value} was already picked for its order.` };
    const next = lines.filter((l) => !l.picked).slice(0, 3).map((l) => l.bound ? `${l.itemCode} (${l.bins[0]?.code ?? "no bin"})` : l.name);
    return { result: "wrong", scanned: k.value, scannedName: null, canOverride: false, expected: next, message: `${k.value} isn't on the picking list. Put it back where it was.` };
  }
  return { ...(await pickScan(tx, orderId, scannedCode, { stage: "pick", allowMismatch: o.allowMismatch, saleId: o.saleId, userId: o.userId })), orderId };
}

/** Put a scanned unit back before shipping: the line waits for a unit again and its scans are cleared. */
export async function unpick(tx: Tx, saleId: string): Promise<{ itemCode: string | null }> {
  const line = (await tx`select ol.item_id, od.status from order_lines ol join orders od on od.id = ol.order_id where ol.sale_id = ${saleId}`)[0];
  if (!line) throw new UserError("That order line wasn't found.");
  if (!["awaiting_fulfillment", "picked", "packed"].includes(line.status)) throw new UserError("This order has shipped, so its item can't be changed.");
  if (!line.item_id) return { itemCode: null };
  const code = (await tx`select item_code from items where id = ${line.item_id}`)[0]?.item_code ?? null;
  await unbindSaleItem(tx, saleId);
  // an order that was picked has a line waiting again
  await tx`update orders o set status = 'awaiting_fulfillment' from order_lines ol where ol.sale_id = ${saleId} and o.id = ol.order_id and o.status in ('picked','packed')`;
  return { itemCode: code };
}

/** Can "Packed" be tapped? Every line has its unit and every unit was scanned into the box. */
export async function packReady(tx: Tx, orderId: string): Promise<{ ready: boolean; unbound: number; unscanned: number; total: number }> {
  const lines = await tx<Line[]>`select sale_id, item_id, product_id, variant_id, display_name, pick_scanned_at, pack_scanned_at from order_lines where order_id = ${orderId} and status in ${tx(ACTIVE)}`;
  const unbound = lines.filter((l) => !l.item_id).length, unscanned = lines.filter((l) => l.item_id && !l.pack_scanned_at).length;
  return { ready: lines.length > 0 && unbound === 0 && unscanned === 0, unbound, unscanned, total: lines.length };
}
