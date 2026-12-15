// A minimal in-memory stand-in for the browser's IndexedDB, for unit tests only (no fake-indexeddb package is installed).
// It implements just what store.ts uses: open with onupgradeneeded, one object store with a keyPath, put / get / getAll /
// delete, transactions that complete asynchronously, and a way to simulate a full disk. Data lives in the factory object,
// so making a new store or queue over the same factory behaves like reloading the page.

type Rec = Record<string, unknown>;
class FakeRequest<T> { result!: T; error: unknown = null; onsuccess: (() => void) | null = null; onerror: (() => void) | null = null; onupgradeneeded: (() => void) | null = null; onblocked: (() => void) | null = null; }

export type MemoryIdb = IDBFactory & {
  /** make every following put fail as if the device were out of space */
  failWithQuota(on: boolean): void;
  /** make puts of records holding a Blob fail once per call with a clone error (old browsers), to exercise the buffer fallback */
  rejectBlobs(on: boolean): void;
  /** how many records are stored, across reloads */
  count(): number;
  /** make opening the database fail (private browsing) */
  breakOpen(on: boolean): void;
};

export function memoryIdb(): MemoryIdb {
  const dbs = new Map<string, { stores: Map<string, { keyPath: string; rows: Map<string, Rec> }> }>();
  let quota = false, noBlobs = false, broken = false;
  const later = (fn: () => void) => { setTimeout(fn, 0); };

  const open = (name: string) => {
    const req = new FakeRequest<unknown>();
    later(() => {
      if (broken) { req.error = new Error("open failed"); req.onerror?.(); return; }
      let data = dbs.get(name);
      const fresh = !data;
      if (!data) { data = { stores: new Map() }; dbs.set(name, data); }
      const d = data;
      const db = {
        objectStoreNames: { contains: (s: string) => d.stores.has(s) },
        createObjectStore: (s: string, o: { keyPath: string }) => { d.stores.set(s, { keyPath: o.keyPath, rows: new Map() }); },
        close() {}, onversionchange: null,
        transaction(storeName: string) {
          const store = d.stores.get(storeName);
          if (!store) throw new Error("NotFoundError");
          const t = { error: null as unknown, oncomplete: null as (() => void) | null, onerror: null as (() => void) | null, onabort: null as (() => void) | null };
          let failed = false;
          const finish = () => later(() => { if (failed) t.onabort?.(); else t.oncomplete?.(); });
          const request = <T,>(work: () => T) => {
            const r = new FakeRequest<T>();
            try { r.result = work(); } catch (e) { failed = true; r.error = e; t.error = e; }
            finish();
            return r;
          };
          return {
            ...t,
            get error() { return t.error; },
            set oncomplete(f: (() => void) | null) { t.oncomplete = f; }, set onerror(f: (() => void) | null) { t.onerror = f; }, set onabort(f: (() => void) | null) { t.onabort = f; },
            objectStore: () => ({
              put: (v: Rec) => request(() => {
                if (quota) throw Object.assign(new Error("The quota has been exceeded."), { name: "QuotaExceededError" });
                if (noBlobs && typeof Blob !== "undefined" && v.blob instanceof Blob) throw Object.assign(new Error("could not be cloned"), { name: "DataCloneError" });
                store.rows.set(String(v[store.keyPath]), { ...v });
                return v[store.keyPath];
              }),
              get: (k: string) => request(() => { const v = store.rows.get(k); return v ? { ...v } : undefined; }),
              getAll: () => request(() => [...store.rows.values()].map((v) => ({ ...v }))),
              delete: (k: string) => request(() => { store.rows.delete(k); return undefined; }),
            }),
          };
        },
      };
      req.result = db;
      if (fresh) req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  };
  return {
    open, deleteDatabase: (name: string) => { dbs.delete(name); return new FakeRequest(); }, cmp: () => 0, databases: async () => [],
    failWithQuota(on: boolean) { quota = on; }, rejectBlobs(on: boolean) { noBlobs = on; }, breakOpen(on: boolean) { broken = on; },
    count() { let n = 0; for (const d of dbs.values()) for (const s of d.stores.values()) n += s.rows.size; return n; },
  } as unknown as MemoryIdb;
}
