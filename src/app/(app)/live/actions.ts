"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { fileUrls } from "@/lib/storage";
import { UserError } from "@/server/core";
import * as live from "@/server/live";

// Live Sale mode is for the owner and partners. Private numbers are only read or written when ctx.canFin.
const touch = (id: string) => { revalidatePath("/live"); revalidatePath(`/live/${id}`); revalidatePath(`/live/${id}/run`); };
const dollars = (s: string | null | undefined, what: string): number | null => {
  if (s === null || s === undefined || !s.trim()) return null;
  const c = parseCents(s);
  if (c === null || c < 0) throw new UserError(`${what} doesn't look like a dollar amount.`);
  return c;
};

export async function createShowAction(a: { title: string; when: string | null }) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.createShow(tx, { title: a.title, scheduledAt: a.when || null })));
  if (res.ok) { revalidatePath("/live"); redirect(`/live/${res.data}`); }
  return res;
}
export async function updateShowAction(id: string, a: { title: string; when: string | null; notes: string | null }) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.updateShow(tx, id, { title: a.title, scheduledAt: a.when || null, notes: a.notes })));
  touch(id); return res;
}
export async function setReadyAction(id: string, ready: boolean) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.setReady(tx, id, ready)));
  touch(id); return res;
}

// ---------- the queue ----------

export async function addByCodeAction(id: string, code: string) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.addByCode(tx, id, code)));
  touch(id); return res;
}
export async function addItemsAction(id: string, itemIds: string[]) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.addItems(tx, id, itemIds)));
  touch(id); return res;
}
async function withPhotos(rows: live.PickRow[]) {
  const urls = await fileUrls(rows.map((r) => r.photo_path));
  return rows.map((r, i) => ({ id: r.id, code: r.item_code, name: r.display_name, detail: [r.brand, r.size, r.color].filter(Boolean).join(" · "), ageDays: r.age_days, photo: urls[i] }));
}
export async function searchAction(id: string, q: string) {
  const ctx = await requireAdmin();
  return run(async () => withPhotos(await ctx.db((tx) => live.searchInventory(tx, id, q))));
}
export async function suggestAction(id: string) {
  const ctx = await requireAdmin();
  return run(async () => withPhotos(await ctx.db((tx) => live.suggestItems(tx, id))));
}
export async function removeItemAction(id: string, showItemId: string) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.removeItem(tx, id, showItemId)));
  touch(id); return res;
}
export async function nudgeAction(id: string, showItemId: string, dir: "up" | "down") {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.nudgeItem(tx, id, showItemId, dir)));
  touch(id); return res;
}
export async function moveToAction(id: string, showItemId: string, position: number) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.moveItem(tx, id, showItemId, position)));
  touch(id); return res;
}
export async function renumberAction(id: string) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.renumber(tx, id)));
  touch(id); return res;
}
export async function setBidsAction(id: string, showItemId: string, a: { startBid?: string; plannedPrice?: string }) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.setBids(tx, id, showItemId, {
    ...(a.startBid !== undefined ? { startBidCents: dollars(a.startBid, "The starting bid") } : {}),
    ...(a.plannedPrice !== undefined ? { plannedPriceCents: dollars(a.plannedPrice, "The hoped-for price") } : {}),
  })));
  touch(id); return res;
}
export async function applyRulesAction(id: string) {
  const ctx = await requireAdmin();
  const res = await run(async () => {
    if (!ctx.canFin) throw new UserError("Pricing rules are part of the money side. Ask the owner.");
    return ctx.db((tx) => live.applyRuleBids(tx, id));
  });
  touch(id); return res;
}

// ---------- during the show ----------

export async function startShowAction(id: string) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.startShow(tx, id)));
  touch(id); return res;
}
/** Each call returns the fresh private totals (for people who see money) so the iPad stays in step without reloading. */
export async function soldAction(id: string, showItemId: string, a: { price: string; buyer?: string; orderRef?: string }) {
  const ctx = await requireAdmin();
  return run(() => ctx.db(async (tx) => {
    const price = dollars(a.price, "The price");
    if (price === null) throw new UserError("Enter the price it sold for.");
    const r = await live.markSold(tx, id, showItemId, { priceCents: price, buyer: a.buyer, orderRef: a.orderRef, userId: ctx.userId, fin: ctx.canFin });
    return { ...r, priceCents: price, totals: ctx.canFin ? await live.runTotals(tx, id) : null };
  }));
}
export async function resultAction(id: string, showItemId: string, result: "unsold" | "skipped" | "queued") {
  const ctx = await requireAdmin();
  return run(() => ctx.db(async (tx) => {
    await live.markResult(tx, id, showItemId, result);
    return { totals: ctx.canFin ? await live.runTotals(tx, id) : null };
  }));
}
export async function undoSoldAction(id: string, showItemId: string) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db(async (tx) => {
    await live.undoSold(tx, id, showItemId, { fin: ctx.canFin });
    return { totals: ctx.canFin ? await live.runTotals(tx, id) : null };
  }));
  touch(id); return res;
}
export async function endShowAction(id: string) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db((tx) => live.endShow(tx, id)));
  touch(id); revalidatePath("/orders"); revalidatePath("/inventory");
  if (res.ok) redirect(`/live/${id}`);
  return res;
}

// ---------- after the show ----------

export async function recordPendingAction(id: string) {
  const ctx = await requireAdmin();
  const res = await run(async () => {
    if (!ctx.canFin) throw new UserError("Recording sales needs access to money. Ask the owner.");
    return ctx.db((tx) => live.recordPendingSales(tx, id, ctx.userId));
  });
  touch(id); revalidatePath("/orders"); revalidatePath("/sales");
  return res;
}
export async function markReconciledAction(id: string) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db(async (tx) => {
    if (ctx.canFin && (await live.pendingSales(tx, id)).length) throw new UserError("Some sales from this show haven't been recorded yet. Record them first (step 1).");
    await live.markReconciled(tx, id);
  }));
  touch(id); return res;
}
