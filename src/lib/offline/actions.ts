"use server";
// Scan steps that can be finished later from the waiting-work queue. Each one is applied at most once per key
// (withIdempotency), so a retry after a lost answer never repeats the step. They use getCtx (not requireUser) so a
// background retry with an ended session gets a plain answer instead of bouncing the screen to sign-in.
import { revalidatePath } from "next/cache";
import { getCtx } from "@/lib/auth";
import { withIdempotency } from "@/lib/uploads";
import { UserError } from "@/server/core";
import * as inv from "@/server/inventory";
import * as orders from "@/server/orders";

export type QueuedResult = { ok: true; message: string } | { ok: false; error: string; retry: boolean; signedOut?: boolean };
const SIGNED_OUT: QueuedResult = { ok: false, error: "You've been signed out. Sign in again and your waiting work will finish.", retry: true, signedOut: true };

async function guarded(fn: (ctx: NonNullable<Awaited<ReturnType<typeof getCtx>>>) => Promise<string>): Promise<QueuedResult> {
  const ctx = await getCtx();
  if (!ctx) return SIGNED_OUT;
  try { return { ok: true, message: await fn(ctx) }; }
  catch (e) {
    if (e instanceof UserError) return { ok: false, error: e.message, retry: false };
    if ((e as { code?: string })?.code === "42501") return { ok: false, error: "Your account isn't allowed to do that. Ask the owner if you need access.", retry: false };
    console.error(e);
    return { ok: false, error: "The server had a problem. It will try again by itself.", retry: true };
  }
}

/** Put one item on a shelf or in a bin. */
export async function queuedAssignBin(a: { itemCode: string; binCode: string; idempotencyKey: string }): Promise<QueuedResult> {
  const r = await guarded((ctx) => ctx.db((tx) => withIdempotency(tx, a.idempotencyKey, ctx.userId, async () => {
    const code = inv.normalizeItemCode(String(a.itemCode ?? ""));
    const item = code ? (await tx<{ id: string }[]>`select id from items where item_code = ${code}`)[0] : null;
    if (!item) throw new UserError(`${a.itemCode} isn't in the system.`);
    const moved = await inv.moveToBin(tx, [item.id], String(a.binCode ?? "").slice(0, 80), "move");
    return `${code} is in ${moved.locationCode}.`;
  })));
  if (r.ok) revalidatePath("/inventory", "layout");
  return r;
}

function outcome(o: orders.ScanOutcome): string {
  if (o.result === "ok" || o.result === "already") return o.result === "ok" ? `${o.itemCode} checked off.` : o.message;
  throw new UserError(o.message); // wrong item or not an item label: stays in the list so the person sees it
}

/** Check an item off the picking list. */
export async function queuedScanPick(a: { code: string; idempotencyKey: string }): Promise<QueuedResult> {
  const r = await guarded((ctx) => ctx.db((tx) => withIdempotency(tx, a.idempotencyKey, ctx.userId, async () => outcome(await orders.scanPick(tx, String(a.code ?? "").slice(0, 120))))));
  if (r.ok) revalidatePath("/orders", "layout");
  return r;
}

/** Scan an item into the box for one order. */
export async function queuedScanPack(a: { orderId: string; code: string; idempotencyKey: string }): Promise<QueuedResult> {
  const r = await guarded((ctx) => ctx.db((tx) => withIdempotency(tx, a.idempotencyKey, ctx.userId, async () => outcome(await orders.scanPack(tx, String(a.orderId ?? ""), String(a.code ?? "").slice(0, 120))))));
  if (r.ok) revalidatePath("/orders", "layout");
  return r;
}
