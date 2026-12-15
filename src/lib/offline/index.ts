"use client";
// The app's one waiting-work queue, wired to the browser: IndexedDB for keeping work across reloads and restarts,
// retries when the connection returns, when the app comes back to the front, on a timer, and on "Try again now".
import { handlers } from "./handlers";
import { createQueue, type JobView, type Queue, type Snapshot } from "./queue";
import { idbStore, QueueFullError, QueueUnavailableError, type Job, type JobStore } from "./store";

export { QueueFullError, QueueUnavailableError };
export type { JobView, Snapshot, Queue };

/** A new idempotency key. */
export function newKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  if (c) c.getRandomValues(b); else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** When the device can't keep anything (private browsing), work is held in memory for this page only and sent right away. */
function memoryStore(): JobStore {
  const m = new Map<string, Job>();
  return { put: async (j) => { m.set(j.id, j); }, get: async (id) => m.get(id) ?? null, all: async () => [...m.values()].sort((a, b) => a.createdAt - b.createdAt), remove: async (id) => { m.delete(id); } };
}
function resilientStore(): { store: JobStore; durable: () => boolean } {
  let durable = typeof indexedDB !== "undefined";
  const idb = durable ? idbStore(indexedDB) : null, mem = memoryStore();
  const withStore = async <T,>(fn: (s: JobStore) => Promise<T>): Promise<T> => {
    if (durable && idb) { try { return await fn(idb); } catch (e) { if (!(e instanceof QueueUnavailableError)) throw e; durable = false; } }
    return fn(mem);
  };
  return { store: { put: (j) => withStore((s) => s.put(j)), get: (id) => withStore((s) => s.get(id)), all: () => withStore((s) => s.all()), remove: (id) => withStore((s) => s.remove(id)) }, durable: () => durable };
}

/** Signed in? The request gate redirects signed-out requests to /login; with redirect "manual" that shows up as an opaque redirect. */
async function sessionOk(): Promise<boolean> {
  const res = await fetch("/api/upload", { method: "GET", redirect: "manual", cache: "no-store", credentials: "same-origin" });
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) return false;
  if (res.status >= 500) throw new Error("server unavailable");
  return true;
}

type G = { __rsQueue?: Queue; __rsQueueDurable?: () => boolean };
const g = globalThis as unknown as G;

/** The queue for this browser tab. Browser only. */
export function getQueue(): Queue {
  if (typeof window === "undefined") throw new Error("the waiting-work queue only exists in the browser");
  if (g.__rsQueue) return g.__rsQueue;
  const { store, durable } = resilientStore();
  const locks = typeof navigator !== "undefined" && "locks" in navigator ? navigator.locks : null;
  const q = createQueue({
    store, handlers, sessionOk, isOnline: () => navigator.onLine !== false,
    lock: locks ? async (fn) => { await locks.request("rs-offline-queue", { ifAvailable: true }, async (lock) => { if (lock) await fn(); }); } : undefined,
  });
  g.__rsQueue = q; g.__rsQueueDurable = durable;
  window.addEventListener("online", () => { void q.resume(); });
  window.addEventListener("offline", () => { void q.kick(); });
  window.addEventListener("pageshow", () => { void q.kick(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void q.resume(); });
  void q.start();
  return q;
}
/** false when this browser can't keep work across a reload (private browsing): the list then lasts only while the page is open. */
export function queueIsDurable(): boolean { return g.__rsQueueDurable ? g.__rsQueueDurable() : typeof indexedDB !== "undefined"; }

const fileKeys = new WeakMap<File, Map<string, string>>();

/** Ask the browser not to clear this site's saved data when the device runs low. Best effort; some browsers ignore it. */
function keepStorage() { try { void navigator.storage?.persist?.(); } catch { /* not supported */ } }

/**
 * Keep a photo on this device and upload it as soon as possible. Resolves when it is safely stored (not when it is uploaded).
 * Throws QueueFullError if the device has no room, in which case the photo is NOT saved and the person must be told.
 */
export function enqueuePhoto(a: { file: File; itemCode: string; shot?: string; shotLabel?: string; source?: "photo" | "inventory" }): Promise<JobView> {
  keepStorage();
  // the very same file offered twice for the same item (a second tap on Save) is the same piece of work, not a second photo
  let perFile = fileKeys.get(a.file);
  if (!perFile) { perFile = new Map(); fileKeys.set(a.file, perFile); }
  const slot = `${a.itemCode}|${a.shot ?? "other"}`;
  const idempotencyKey = perFile.get(slot) ?? newKey();
  perFile.set(slot, idempotencyKey);
  return getQueue().add({
    kind: "photo", blob: a.file, blobName: a.file.name || "photo.jpg", idempotencyKey,
    payload: { itemCode: a.itemCode, shot: a.shot ?? "other", source: a.source ?? "photo" },
    label: `${a.shotLabel ?? "Photo"} for ${a.itemCode}`,
  });
}

/**
 * Keep a receipt photo or PDF on this device and upload it as soon as possible. With `lotId` it is attached to that purchase.
 * Not yet used by the purchases screens (see docs/_notes/w2-mobile.md, requests).
 */
export function enqueueReceipt(a: { file: File; lotId?: string | null; kind?: string }): Promise<JobView> {
  keepStorage();
  return getQueue().add({ kind: "receipt", blob: a.file, blobName: a.file.name || "receipt", payload: { lotId: a.lotId ?? "", kind: a.kind ?? "receipt" }, label: `Receipt ${a.file.name || ""}`.trim() });
}

/** "Add from a file": keep any file on this device and upload it as soon as possible. Resolves when it is safely stored (not when it is uploaded). */
export function enqueueInbox(file: File, idempotencyKey: string = newKey()): Promise<JobView> {
  keepStorage();
  return getQueue().add({ kind: "inbox", blob: file, blobName: file.name || "file", payload: {}, label: file.name || "A file", idempotencyKey });
}

/** A scan step to finish later. kind: "assign_bin" {itemCode, binCode} | "scan_pick" {code} | "scan_pack" {orderId, code}. */
export function enqueueAction(kind: "assign_bin" | "scan_pick" | "scan_pack", payload: Record<string, string>, label: string, idempotencyKey: string = newKey()): Promise<JobView> {
  return getQueue().add({ kind, payload, label, idempotencyKey });
}

/** Wait until a job has left the queue (sent) or stopped moving (waiting for a connection, a sign-in, or failed). */
export function settled(id: string, timeoutMs = 120_000): Promise<"sent" | "waiting" | "failed"> {
  const q = getQueue();
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: "sent" | "waiting" | "failed") => { if (done) return; done = true; clearTimeout(t); off(); resolve(v); };
    const look = (s: Snapshot) => {
      const j = s.jobs.find((x) => x.id === id);
      if (!j) return finish("sent");
      if (j.state === "failed") return finish("failed");
      if (j.state === "waiting" && (j.attempts > 0 || s.paused) && s.working !== id) return finish("waiting");
    };
    const off = q.subscribe(look);
    const t = setTimeout(() => finish("waiting"), timeoutMs);
    look(q.snapshot());
  });
}

/** "Save to my phone": hand the untouched original back to the person as a download. */
export function saveToDevice(id: string): boolean {
  const f = getQueue().file(id);
  if (!f) return false;
  const url = URL.createObjectURL(f.blob);
  const a = document.createElement("a");
  a.href = url; a.download = f.name; a.rel = "noopener"; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}
