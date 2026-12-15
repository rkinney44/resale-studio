"use client";
// Unsent show taps, kept on this device with the app's offline queue library (src/lib/offline): they survive a reload,
// a closed tab and a restart of the iPad, and are sent in order when the connection is back. Own database ("rs-live")
// and own handlers; the library itself is unchanged. Every tap carries its key, and the server treats a repeated
// tap as harmless (live.markSold / markResult / undoSold), so a retry after a lost answer changes nothing more.
import { createQueue, type JobView, type Queue } from "@/lib/offline/queue";
import { idbStore } from "@/lib/offline/store";
import { resultAction, soldAction, undoSoldAction } from "../../actions";

export type LiveOp =
  | { key: string; kind: "sold"; showItemId: string; price: string; buyer: string; orderRef: string; prev: string }
  | { key: string; kind: "result"; showItemId: string; result: "unsold" | "skipped" | "queued"; prev: string }
  | { key: string; kind: "undo"; showItemId: string; prev: string; prevPrice: number | null };
export type LiveResult = { key: string; showId: string; ok: boolean; error?: string; totals?: unknown; op: LiveOp };

const G = globalThis as unknown as { __rsLiveQueue?: Queue };
const s = (v: unknown) => (typeof v === "string" ? v : "");
const GENERIC = /Something went wrong saving that/;

async function sessionOk(): Promise<boolean> {
  const res = await fetch("/api/upload", { method: "GET", redirect: "manual", cache: "no-store", credentials: "same-origin" });
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) return false;
  if (res.status >= 500) throw new Error("server unavailable");
  return true;
}
const tell = (r: LiveResult) => window.dispatchEvent(new CustomEvent<LiveResult>("rs-live-result", { detail: r }));

export function liveQueue(): Queue {
  if (G.__rsLiveQueue) return G.__rsLiveQueue;
  const q: Queue = createQueue({
    store: idbStore(indexedDB, "rs-live"), sessionOk, isOnline: () => navigator.onLine !== false,
    handlers: Object.fromEntries((["sold", "result", "undo"] as const).map((kind) => [kind, async (job: Parameters<Parameters<typeof createQueue>[0]["handlers"][string]>[0]) => {
      const p = job.payload, showId = s(p.showId), showItemId = s(p.showItemId);
      // taps on one item go out in the order they were made
      const earlier = q.snapshot().jobs.find((j) => j.id !== job.id && j.payload.showItemId === showItemId && j.createdAt < job.createdAt && j.state !== "failed");
      if (earlier) return { ok: false as const, retry: true, error: "Waiting for an earlier change to this item." };
      const r = kind === "sold" ? await soldAction(showId, showItemId, { price: s(p.price), buyer: s(p.buyer), orderRef: s(p.orderRef) })
        : kind === "result" ? await resultAction(showId, showItemId, p.result as "unsold" | "skipped" | "queued")
        : await undoSoldAction(showId, showItemId);
      if (r.ok) { tell({ key: job.idempotencyKey, showId, ok: true, totals: (r.data as { totals?: unknown }).totals, op: opOf(job as unknown as JobView) }); return { ok: true as const }; }
      if (GENERIC.test(r.error)) return { ok: false as const, retry: true, error: r.error };
      tell({ key: job.idempotencyKey, showId, ok: false, error: r.error, op: opOf(job as unknown as JobView) });
      return { ok: false as const, retry: false, error: r.error };
    }])),
  });
  G.__rsLiveQueue = q;
  window.addEventListener("online", () => { void q.resume(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void q.resume(); });
  void q.start();
  return q;
}

export const opOf = (j: JobView): LiveOp => ({ ...(j.payload as Record<string, unknown>), key: j.idempotencyKey, kind: j.kind } as unknown as LiveOp);
export function addOp(showId: string, op: LiveOp) {
  const { key, ...rest } = op;
  return liveQueue().add({ kind: op.kind, payload: { ...rest, showId }, label: `${op.kind} ${op.showItemId}`, idempotencyKey: key });
}
/** Taps saved by the older show screen in this browser's local storage move into the queue once, then the old copy is removed. */
export async function adoptOldOutbox(showId: string) {
  const k = `rs_live_outbox_${showId}`;
  let old: LiveOp[] = [];
  try { const v = JSON.parse(localStorage.getItem(k) ?? "[]"); old = Array.isArray(v) ? v : []; } catch { old = []; }
  for (const op of old) await addOp(showId, op);
  localStorage.removeItem(k);
}
