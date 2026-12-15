// Where waiting work is kept: the browser's IndexedDB, which survives reloads, closing the app and restarts.
// No dependency. The queue logic (queue.ts) only knows the small JobStore interface, so it can be tested without a browser.

export type JobState = "waiting" | "working" | "failed";
export type Job = {
  id: string;
  /** which handler finishes it: "photo", "receipt", "assign_bin", "scan_pick", "scan_pack" */
  kind: string;
  payload: Record<string, unknown>;
  /** sent with every attempt so the server applies the work once, however many times it is retried */
  idempotencyKey: string;
  /** what the person sees, for example "Front photo for ITM-000123" */
  label: string;
  /** the original file, untouched, kept until the server confirms it has it or the person removes it */
  blob?: Blob | null; blobName?: string | null; blobType?: string | null; bytes?: number;
  attempts: number;
  state: JobState;
  /** don't retry by itself before this time (ms). "Try again now" ignores it. */
  nextAt: number;
  lastError: string | null;
  createdAt: number; updatedAt: number;
};

export interface JobStore {
  put(job: Job): Promise<void>;
  get(id: string): Promise<Job | null>;
  all(): Promise<Job[]>;
  remove(id: string): Promise<void>;
}

/** The device has no room left to keep another waiting file. */
export class QueueFullError extends Error {
  constructor() {
    super("This device is out of space for photos that are waiting to upload. Connect to Wi-Fi and let the waiting ones finish, or free up some space, then take this photo again.");
    this.name = "QueueFullError";
  }
}
/** Waiting work can't be kept on this device at all (for example a private browsing window). */
export class QueueUnavailableError extends Error {
  constructor() { super("This browser can't keep waiting work (private browsing may be on). Uploads will be tried right away instead."); this.name = "QueueUnavailableError"; }
}

const isQuota = (e: unknown) => !!e && typeof e === "object" && ((e as { name?: string }).name === "QuotaExceededError" || (e as { code?: number }).code === 22);

type Raw = Omit<Job, "blob"> & { blob?: Blob | null; buf?: ArrayBuffer | null };
const STORE = "jobs";

export function idbStore(factory: IDBFactory, name = "rs-offline"): JobStore {
  let opening: Promise<IDBDatabase> | null = null;
  const open = () => (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try { req = factory.open(name, 1); } catch { reject(new QueueUnavailableError()); return; }
    req.onupgradeneeded = () => { const db = req.result; if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" }); };
    req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); opening = null; }; resolve(db); };
    req.onerror = () => { opening = null; reject(new QueueUnavailableError()); };
    req.onblocked = () => { opening = null; reject(new QueueUnavailableError()); };
  }));

  /** Run one request in its own transaction and wait for the transaction to finish, so "saved" means it is on disk. */
  const tx = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      let t: IDBTransaction, req: IDBRequest<T>;
      try { t = db.transaction(STORE, mode); req = fn(t.objectStore(STORE)); }
      catch (e) { reject(isQuota(e) ? new QueueFullError() : e); return; }
      t.oncomplete = () => resolve(req.result);
      const fail = () => { const err = t.error ?? req.error; reject(isQuota(err) ? new QueueFullError() : err ?? new Error("storage failed")); };
      t.onerror = fail; t.onabort = fail;
    });
  };
  const fromRaw = (r: Raw | undefined): Job | null => {
    if (!r) return null;
    const { buf, ...rest } = r;
    return { ...rest, blob: rest.blob ?? (buf ? new Blob([buf], { type: rest.blobType ?? "application/octet-stream" }) : null) };
  };

  return {
    async put(job) {
      try { await tx("readwrite", (s) => s.put(job as Raw)); }
      catch (e) {
        if (e instanceof QueueFullError || e instanceof QueueUnavailableError || !job.blob) throw e;
        // some older browsers can't store a File directly: keep the same bytes as a plain buffer instead
        const buf = await job.blob.arrayBuffer();
        await tx("readwrite", (s) => s.put({ ...job, blob: null, buf } as Raw));
      }
    },
    async get(id) { return fromRaw(await tx<Raw | undefined>("readonly", (s) => s.get(id))); },
    async all() { return ((await tx<Raw[]>("readonly", (s) => s.getAll())) ?? []).map((r) => fromRaw(r)!).sort((a, b) => a.createdAt - b.createdAt); },
    async remove(id) { await tx("readwrite", (s) => s.delete(id)); },
  };
}
