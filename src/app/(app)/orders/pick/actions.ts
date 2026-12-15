"use server";
// Scan-to-assign for picking and packing (src/server/fulfill.ts). These use getCtx, not requireUser, so a retry from the
// waiting-work queue after the session ended gets a plain answer instead of bouncing the screen to sign-in. Each step
// carries an idempotency key and is applied at most once.
import { revalidatePath } from "next/cache";
import { getCtx } from "@/lib/auth";
import { withIdempotency } from "@/lib/uploads";
import { UserError } from "@/server/core";
import * as fulfill from "@/server/fulfill";
import { markPacked } from "@/server/orders";

export type ScanAnswer = { ok: true; data: fulfill.PickScanResult & { orderId?: string } } | { ok: false; error: string; retry: boolean; signedOut?: boolean };

async function guarded<T>(fn: (ctx: NonNullable<Awaited<ReturnType<typeof getCtx>>>) => Promise<T>): Promise<{ ok: true; data: T } | { ok: false; error: string; retry: boolean; signedOut?: boolean }> {
  const ctx = await getCtx();
  if (!ctx) return { ok: false, error: "You've been signed out. Sign in again and your waiting scans will finish.", retry: true, signedOut: true };
  try { return { ok: true, data: await fn(ctx) }; }
  catch (e) {
    if (e instanceof UserError) return { ok: false, error: e.message, retry: false };
    if ((e as { code?: string })?.code === "42501") return { ok: false, error: "Your account isn't allowed to do that. Ask the owner if you need access.", retry: false };
    console.error(e);
    return { ok: false, error: "The server had a problem. It will try again by itself.", retry: true };
  }
}
const done = () => { revalidatePath("/orders", "layout"); };

/** A scan on the picking list: the order is worked out from the unit. */
export async function pickListScanAction(a: { code: string; allowMismatch?: boolean; saleId?: string | null; idempotencyKey?: string }): Promise<ScanAnswer> {
  const r = await guarded((ctx) => ctx.db((tx) => withIdempotency(tx, a.idempotencyKey, ctx.userId, () => fulfill.pickListScan(tx, String(a.code ?? "").slice(0, 120), { allowMismatch: !!a.allowMismatch, saleId: a.saleId ?? null, userId: ctx.userId }))));
  done();
  return r;
}
/** A scan for one order, at picking or packing. */
export async function orderScanAction(a: { orderId: string; code: string; stage: "pick" | "pack"; allowMismatch?: boolean; saleId?: string | null; idempotencyKey?: string }): Promise<ScanAnswer> {
  const r = await guarded((ctx) => ctx.db((tx) => withIdempotency(tx, a.idempotencyKey, ctx.userId, () => fulfill.pickScan(tx, a.orderId, String(a.code ?? "").slice(0, 120), { stage: a.stage === "pack" ? "pack" : "pick", allowMismatch: !!a.allowMismatch, saleId: a.saleId ?? null, userId: ctx.userId }))));
  done();
  return r;
}
export async function unpickAction(saleId: string) {
  const r = await guarded((ctx) => ctx.db((tx) => fulfill.unpick(tx, saleId)));
  done();
  return r;
}
export async function packedAction(orderId: string) {
  const r = await guarded((ctx) => ctx.db(async (tx) => {
    const ready = await fulfill.packReady(tx, orderId);
    if (!ready.ready) throw new UserError(ready.unbound ? "Scan the item you picked for every line first." : "Scan every item into the box first.");
    await markPacked(tx, orderId);
  }));
  done();
  return r;
}
