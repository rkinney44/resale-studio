"use client";
// The fulfillment scans' waiting list, kept on this device. Built on the app's offline queue library (src/lib/offline):
// the same processor, the same IndexedDB store code, its own database name and its own handlers, because the shared
// queue's scan_pick / scan_pack handlers check items off but can't choose the unit for a "one of these" line.
// Scans for lines that already have their unit use the shared enqueueAction instead (see the screens).
import { createQueue, type Queue, type Snapshot } from "@/lib/offline/queue";
import { idbStore } from "@/lib/offline/store";
import { newKey } from "@/lib/offline";
import { orderScanAction, pickListScanAction } from "./actions";

type G = { __rsFulfillQueue?: Queue };
const g = globalThis as unknown as G;
const s = (v: unknown) => (typeof v === "string" ? v : "");

async function sessionOk(): Promise<boolean> {
  const res = await fetch("/api/upload", { method: "GET", redirect: "manual", cache: "no-store", credentials: "same-origin" });
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) return false;
  if (res.status >= 500) throw new Error("server unavailable");
  return true;
}
const answer = (r: Awaited<ReturnType<typeof orderScanAction>>) => {
  if (!r.ok) return { ok: false as const, error: r.error, retry: r.retry, signedOut: r.signedOut };
  // a refused or wrong scan is final: it stays in the list with its message, so the person sees it when they come back
  return r.data.result === "ok" || r.data.result === "already" ? { ok: true as const } : { ok: false as const, error: r.data.message, retry: false };
};

export function fulfillQueue(): Queue {
  if (typeof window === "undefined") throw new Error("browser only");
  if (g.__rsFulfillQueue) return g.__rsFulfillQueue;
  const q = createQueue({
    store: idbStore(indexedDB, "rs-fulfill"), sessionOk, isOnline: () => navigator.onLine !== false,
    handlers: {
      pick_list_scan: async (job) => answer(await pickListScanAction({ code: s(job.payload.code), saleId: s(job.payload.saleId) || null, idempotencyKey: job.idempotencyKey })),
      order_scan: async (job) => answer(await orderScanAction({ orderId: s(job.payload.orderId), code: s(job.payload.code), stage: job.payload.stage === "pack" ? "pack" : "pick", idempotencyKey: job.idempotencyKey })),
    },
  });
  g.__rsFulfillQueue = q;
  window.addEventListener("online", () => { void q.resume(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void q.resume(); });
  void q.start();
  return q;
}
export function enqueueScan(kind: "pick_list_scan" | "order_scan", payload: Record<string, string>, label: string) {
  return fulfillQueue().add({ kind, payload, label, idempotencyKey: newKey() });
}
export type { Snapshot };
