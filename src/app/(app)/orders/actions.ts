"use server";
import { revalidatePath } from "next/cache";
import { can, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { fileUrl } from "@/lib/storage";
import { UserError } from "@/server/core";
import * as orders from "@/server/orders";

const fresh = (id?: string) => { revalidatePath("/orders"); revalidatePath("/orders/pick"); if (id) revalidatePath(`/orders/${id}`); };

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
  fresh(orderId); revalidatePath("/listings");
  return r;
}
export async function completeDelistAction(taskId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.completeDelist(tx, taskId)));
  fresh(); revalidatePath("/listings");
  return r;
}
export async function holdItemAction(code: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.holdItem(tx, code)));
  revalidatePath("/orders/hold");
  return r;
}
export async function releaseItemAction(itemId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => orders.releaseItem(tx, itemId)));
  revalidatePath("/orders/hold");
  return r;
}

export async function lookupItemAction(code: string) {
  const ctx = await requireUser();
  return run(async () => {
    if (!can(ctx, "finance")) throw new UserError("Creating an order records a sale, so it needs an owner or partner with money access.");
    const item = await ctx.db((tx) => orders.findSellableItem(tx, code));
    return { ...item, photoUrl: await fileUrl(item.photo_path) };
  });
}

export type NewOrderPayload = {
  channelId: string; externalOrderId: string; buyer: string; shipBy: string; packingNotes: string; shippingCharged: string;
  lines: { itemId: string; itemCode: string; price: string }[];
};
export async function createOrderAction(p: NewOrderPayload) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    if (!can(ctx, "finance")) throw new UserError("Creating an order records a sale, so it needs an owner or partner with money access.");
    const lines = p.lines.map((l) => {
      const cents = parseCents(l.price);
      if (cents === null || cents < 0) throw new UserError(`Enter the price ${l.itemCode} sold for.`);
      return { itemId: l.itemId, grossCents: cents };
    });
    const ship = p.shippingCharged.trim() === "" ? 0 : parseCents(p.shippingCharged);
    if (ship === null || ship < 0) throw new UserError("Enter the shipping the buyer paid like 4.99, or leave it blank.");
    // "ship by" is a date she picks; treat it as the end of that day
    const shipBy = p.shipBy ? new Date(`${p.shipBy}T23:59:00`) : null;
    if (shipBy && Number.isNaN(shipBy.getTime())) throw new UserError("Pick a ship-by date.");
    return orders.createManualOrder(tx, {
      channelId: p.channelId || null, externalOrderId: p.externalOrderId, buyer: p.buyer, shipBy, packingNotes: p.packingNotes,
      shippingChargedCents: ship, lines, userId: ctx.userId,
    });
  }));
  fresh();
  return r;
}
