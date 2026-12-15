"use server";
import { createHash, randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { can, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { fileUrl, putFile } from "@/lib/storage";
import { hydrateUploads } from "@/lib/uploads";
import { UserError } from "@/server/core";
import { completeUpdateTask } from "@/server/listings";
import * as orders from "@/server/orders";

const fresh = (id?: string) => { revalidatePath("/orders"); revalidatePath("/orders/pick"); if (id) revalidatePath(`/orders/${id}`); };
const stockChanged = () => { revalidatePath("/stock"); revalidatePath("/listings"); revalidatePath("/listings/tasks"); };

export async function scanPickAction(code: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.scanPick(tx, code)));
  fresh();
  return r;
}
export async function scanPackAction(orderId: string, code: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.scanPack(tx, orderId, code)));
  fresh(orderId);
  return r;
}
export async function markPackedAction(orderId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.markPacked(tx, orderId)));
  fresh(orderId);
  return r;
}
export async function markShippedAction(orderId: string, a: { carrier: string; tracking: string; shippingCost: string }) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    let cost: number | null = null;
    // a shipping cost is only accepted from someone who may record money
    if (can(ctx, "finance") && a.shippingCost.trim() !== "") {
      cost = parseCents(a.shippingCost);
      if (cost === null || cost < 0) throw new UserError("Enter the shipping cost like 5.25, or leave it blank.");
    }
    await orders.markShipped(tx, orderId, { carrier: a.carrier, tracking: a.tracking, shippingCostCents: cost });
  }));
  fresh(orderId);
  return r;
}
export async function setShippingCostAction(orderId: string, amount: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    const cost = parseCents(amount);
    if (cost === null || cost < 0) throw new UserError("Enter the shipping cost like 5.25.");
    await orders.setShippingCost(tx, orderId, cost);
  }));
  fresh(orderId);
  return r;
}
export async function markDeliveredAction(orderId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.markDelivered(tx, orderId)));
  fresh(orderId);
  return r;
}
export async function cancelOrderAction(orderId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.cancelOrder(tx, orderId)));
  fresh(orderId); stockChanged();
  return r;
}
export async function completeDelistAction(taskId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.completeDelist(tx, taskId)));
  fresh(); revalidatePath("/listings");
  return r;
}
/** One-tap "Done" on a listing to-do (take down, quantity, price, pause, turn back on). */
export async function completeUpdateTaskAction(taskId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => completeUpdateTask(tx, taskId, ctx.userId)));
  fresh(); stockChanged();
  return r;
}

export async function holdItemAction(code: string, a: { reason: string; until: string }) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.holdItem(tx, code, { reason: a.reason, until: a.until || null, userId: ctx.userId })));
  revalidatePath("/orders/hold"); fresh(); stockChanged();
  return r;
}
export async function releaseItemAction(itemId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.releaseItem(tx, itemId)));
  revalidatePath("/orders/hold"); fresh(); stockChanged();
  return r;
}

// ---------- corrections ----------

export type OrderEditForm = { buyer?: string; externalOrderId?: string; shipByDate?: string; packingNotes?: string; carrier?: string; tracking?: string };
/** Only the fields the form sent are changed; the server decides who may change which. */
export async function updateOrderAction(orderId: string, f: OrderEditForm) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.updateOrderDetails(tx, orderId, f)));
  fresh(orderId);
  return r;
}
export async function stepBackOrderAction(orderId: string, to: string, reason: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.stepBackOrder(tx, orderId, to, reason)));
  fresh(orderId); revalidatePath("/stock");
  return r;
}
export async function removeOrderItemAction(orderId: string, saleId: string, reason: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.removeOrderItem(tx, orderId, saleId, reason)));
  fresh(orderId); stockChanged();
  return r;
}
export async function addOrderItemAction(orderId: string, a: { code: string; price: string; overrideReason: string }) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    if (!can(ctx, "finance")) throw new UserError("Adding an item records a sale, so it needs an owner or partner with money access.");
    const cents = parseCents(a.price);
    if (cents === null || cents < 0) throw new UserError("Enter the price it sold for, like 24 or 24.50.");
    return orders.addOrderItem(tx, orderId, { code: a.code, grossCents: cents, overrideHoldReason: a.overrideReason || null, userId: ctx.userId });
  }));
  fresh(orderId); stockChanged();
  return r;
}

// ---------- shipping label file ----------

const LABEL_TYPES: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };
const LABEL_MAX_BYTES = 10 * 1024 * 1024;
/**
 * Attach a label made on the marketplace. The browser calls prepareUploads first, so a file over 3 MB goes straight to
 * private storage and arrives here as a ticket; hydrateUploads turns it back into the file.
 */
export async function uploadLabelAction(orderId: string, fd: FormData) {
  const ctx = await requireUser();
  const r = await run(async () => {
    if (!can(ctx, "finance")) throw new UserError("Adding a shipping label needs an owner or partner with money access.");
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new UserError("Order not found.");
    await hydrateUploads(fd, ctx.userId);
    const file = fd.get("file");
    if (!(file instanceof File) || file.size === 0) throw new UserError("Choose the label file to add.");
    const ext = LABEL_TYPES[file.type];
    if (!ext) throw new UserError("The label needs to be a PDF, PNG or JPG file.");
    if (file.size > LABEL_MAX_BYTES) throw new UserError("That file is larger than 10 MB. Labels are usually much smaller; check it's the right file.");
    const data = Buffer.from(await file.arrayBuffer());
    const magic = ext === "pdf" ? data.subarray(0, 5).toString("latin1") === "%PDF-" : ext === "png" ? data.subarray(0, 4).toString("hex") === "89504e47" : data.subarray(0, 2).toString("hex") === "ffd8";
    if (!magic) throw new UserError("That file doesn't look like a real PDF, PNG or JPG.");
    if (!(await ctx.db(async (tx) => (await tx`select 1 from orders where id = ${orderId}`).length))) throw new UserError("Order not found.");
    const year = (await ctx.db((tx) => tx<{ y: string }[]>`select to_char(app.today(), 'YYYY') as y`))[0].y;
    const path = await putFile(`documents/${year}/${randomUUID()}.${ext}`, data, file.type);
    await ctx.db((tx) => orders.attachLabel(tx, orderId, { storagePath: path, filename: file.name.slice(0, 200), mime: file.type, sha256: createHash("sha256").update(data).digest("hex"), userId: ctx.userId }));
  });
  fresh(orderId);
  return r;
}

export async function lookupItemAction(code: string) {
  const ctx = await requireUser();
  return run(async () => {
    if (!can(ctx, "finance")) throw new UserError("Creating an order records a sale, so it needs an owner or partner with money access.");
    const item = await ctx.db((tx) => orders.findSellableItem(tx, code));
    return { ...item, photoUrl: await fileUrl(item.photo_path), holdText: item.hold ? orders.describeHold(item.hold) : null };
  });
}

export type NewOrderPayload = {
  channelId: string; externalOrderId: string; buyer: string; shipBy: string; packingNotes: string; shippingCharged: string;
  /** overrideReason: typed by her after choosing "Sell it anyway" on an item that is on hold */
  lines: { itemId: string; itemCode: string; price: string; overrideReason?: string }[];
};
export async function createOrderAction(p: NewOrderPayload) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    if (!can(ctx, "finance")) throw new UserError("Creating an order records a sale, so it needs an owner or partner with money access.");
    const lines = p.lines.map((l) => {
      const cents = parseCents(l.price);
      if (cents === null || cents < 0) throw new UserError(`Enter the price ${l.itemCode} sold for.`);
      return { itemId: l.itemId, grossCents: cents, overrideHoldReason: l.overrideReason?.trim() || null };
    });
    const ship = p.shippingCharged.trim() === "" ? 0 : parseCents(p.shippingCharged);
    if (ship === null || ship < 0) throw new UserError("Enter the shipping the buyer paid like 4.99, or leave it blank.");
    // "ship by" is a calendar day she picks; it means the end of that day in the business time zone
    const shipBy = p.shipBy ? await orders.endOfBusinessDay(tx, p.shipBy) : null;
    return orders.createManualOrder(tx, {
      channelId: p.channelId || null, externalOrderId: p.externalOrderId, buyer: p.buyer, shipBy, packingNotes: p.packingNotes,
      shippingChargedCents: ship, lines, userId: ctx.userId,
    });
  }));
  fresh(); stockChanged();
  return r;
}
