// The waiting-work queue (logic only, over an in-memory stand-in for IndexedDB), idempotency keys against real Postgres,
// direct-upload tickets, and orphan cleanup on local storage.
import { beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "fs";
import path from "path";
import { testDb } from "./helpers";
import { backoffMs, createQueue, STUCK_AFTER, type Handler, type HandlerResult } from "@/lib/offline/queue";
import { idbStore, QueueFullError, QueueUnavailableError } from "@/lib/offline/store";
import { memoryIdb } from "@/lib/offline/testing/memory-idb";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** A queue over the stand-in database with a controllable clock, connection and server. */
function rig(idb = memoryIdb(), over: Partial<Parameters<typeof createQueue>[0]> = {}) {
  const state = { now: 1_000_000, online: true, signedIn: true, calls: [] as { id: string; key: string; kind: string }[], reply: (() => ({ ok: true })) as (job: { id: string; idempotencyKey: string; label: string }) => HandlerResult | Promise<HandlerResult>, timers: [] as { fn: () => void; at: number }[] };
  const handler: Handler = async (job, io) => { state.calls.push({ id: job.id, key: job.idempotencyKey, kind: job.kind }); io.onProgress(1, 2); return state.reply(job); };
  let n = 0;
  const q = createQueue({
    store: idbStore(idb), handlers: { photo: handler, assign_bin: handler }, now: () => state.now, isOnline: () => state.online, sessionOk: async () => state.signedIn,
    setTimer: (fn, ms) => { const t = { fn, at: state.now + ms }; state.timers.push(t); return t; }, clearTimer: (t) => { state.timers = state.timers.filter((x) => x !== t); },
    random: () => 0.5, newId: () => `id-${++n}-${Math.random().toString(36).slice(2, 8)}`, ...over,
  });
  /** move the clock forward and fire any timers that came due */
  const advance = async (ms: number) => { state.now += ms; const due = state.timers.filter((t) => t.at <= state.now); state.timers = state.timers.filter((t) => t.at > state.now); for (const t of due) t.fn(); await tick(); await q.idle(); await tick(); };
  return { q, state, idb, advance };
}
const photo = (name = "IMG_1.HEIC", bytes = 2048) => ({ kind: "photo", label: `Front photo for ITM-000001`, payload: { itemCode: "ITM-000001", shot: "front" }, blob: new Blob([new Uint8Array(bytes).fill(7)], { type: "image/heic" }), blobName: name });

describe("waiting-work queue", () => {
  it("backs off 3s, 6s, 12s ... and never waits more than 30 minutes", () => {
    const mid = () => 0.5;
    expect([1, 2, 3, 4].map((n) => backoffMs(n, mid))).toEqual([3000, 6000, 12000, 24000]);
    expect(backoffMs(40, mid)).toBe(30 * 60_000);
    expect(backoffMs(1, () => 0)).toBe(2400); expect(backoffMs(1, () => 1)).toBe(3600);
  });

  it("saves the file to the device before sending, sends it once, and removes it only after the server confirms", async () => {
    const { q, state, idb } = rig();
    let storedWhenSent = -1;
    state.reply = () => { storedWhenSent = idb.count(); return { ok: true }; };
    const job = await q.add(photo());
    expect(job.hasFile).toBe(true); expect(job.bytes).toBe(2048);
    await q.idle(); await tick();
    expect(storedWhenSent).toBe(1); // it was on the device while it was being sent
    expect(state.calls.length).toBe(1);
    expect(q.snapshot().jobs).toEqual([]); expect(idb.count()).toBe(0);
  });

  it("keeps work across a reload and an app restart, with the same idempotency key and the same bytes", async () => {
    const idb = memoryIdb();
    const a = rig(idb); a.state.online = false;
    const job = await a.q.add(photo("IMG_9.HEIC", 5000));
    await a.q.idle();
    expect(a.q.snapshot()).toMatchObject({ waiting: 1, paused: "offline" });
    expect(a.state.calls.length).toBe(0);
    a.q.stop(); // the page goes away

    const b = rig(idb); // a new page over the same device storage
    b.state.online = false;
    await b.q.start(); await b.q.idle();
    const again = b.q.snapshot().jobs;
    expect(again.length).toBe(1);
    expect(again[0]).toMatchObject({ id: job.id, idempotencyKey: job.idempotencyKey, label: "Front photo for ITM-000001", state: "waiting", attempts: 0, hasFile: true, bytes: 5000 });
    const file = b.q.file(job.id)!;
    expect(file.name).toBe("IMG_9.HEIC"); expect(file.blob.size).toBe(5000); expect(new Uint8Array(await file.blob.arrayBuffer())[4999]).toBe(7);

    b.state.online = true; // the connection comes back
    await b.q.resume(); await b.q.idle(); await tick();
    expect(b.state.calls).toEqual([{ id: job.id, key: job.idempotencyKey, kind: "photo" }]);
    expect(b.q.snapshot().jobs).toEqual([]); expect(idb.count()).toBe(0);
  });

  it("puts a job that was mid-upload when the app closed back in line", async () => {
    const idb = memoryIdb();
    const a = rig(idb);
    let release: (r: HandlerResult) => void = () => {};
    a.state.reply = () => new Promise<HandlerResult>((r) => { release = r; });
    const job = await a.q.add(photo());
    await tick(20);
    expect(a.q.snapshot().working).toBe(job.id);
    expect((await idbStore(idb).get(job.id))!.state).toBe("working"); // what's on disk if the app dies now
    const b = rig(idb);
    await b.q.start(); await b.q.idle(); await tick();
    expect(b.state.calls.map((c) => c.key)).toEqual([job.idempotencyKey]); // sent again with the same key
    release({ ok: true });
  });

  it("retries a connection problem with growing pauses and never gives up or drops the file", async () => {
    const { q, state, advance, idb } = rig();
    state.reply = () => { throw new Error("network"); };
    const job = await q.add(photo());
    await q.idle(); await tick();
    let j = q.snapshot().jobs[0];
    expect(j).toMatchObject({ state: "waiting", attempts: 1 }); expect(j.lastError).toMatch(/try again by itself/);
    expect(j.nextAt - state.now).toBe(3000);
    await advance(2000); expect(state.calls.length).toBe(1); // not yet
    await advance(1100); expect(state.calls.length).toBe(2); // second try after 3s
    expect(q.snapshot().jobs[0].nextAt - state.now).toBe(6000);
    for (let i = 0; i < 12; i++) await advance(31 * 60_000);
    j = q.snapshot().jobs[0];
    expect(j.state).toBe("waiting"); // still not "failed": a connection problem is never final
    expect(j.attempts).toBeGreaterThanOrEqual(STUCK_AFTER); expect(j.stuck).toBe(true);
    expect(q.file(job.id)!.blob.size).toBe(2048); expect(idb.count()).toBe(1);
    state.reply = () => ({ ok: true });
    await q.kick("manual"); await q.idle(); await tick(); // "Try again now" ignores the pause
    expect(q.snapshot().jobs).toEqual([]);
    expect(new Set(state.calls.map((c) => c.key)).size).toBe(1); // every attempt carried the same key
  });

  it("keeps a refused job in the list with the reason and the original file until the person removes it", async () => {
    const { q, state, advance, idb } = rig();
    state.reply = () => ({ ok: false, retry: false, error: "ITM-000001 isn't in the system, so this photo has nowhere to go." });
    const job = await q.add(photo());
    await q.idle(); await tick();
    expect(q.snapshot()).toMatchObject({ failed: 1, waiting: 0 });
    expect(q.snapshot().jobs[0]).toMatchObject({ state: "failed", lastError: "ITM-000001 isn't in the system, so this photo has nowhere to go.", hasFile: true });
    await advance(24 * 3_600_000); // a day later, by itself: still there, not retried, not dropped
    expect(state.calls.length).toBe(1); expect(idb.count()).toBe(1);
    expect(q.file(job.id)).toMatchObject({ name: "IMG_1.HEIC" }); // "Save to my phone" still has the untouched original
    state.reply = () => ({ ok: true });
    await q.retry(job.id); await q.idle(); await tick(); // per-item Retry
    expect(q.snapshot().jobs).toEqual([]);

    state.reply = () => ({ ok: false, retry: false, error: "no" });
    const two = await q.add(photo("b.jpg")); await q.idle(); await tick();
    await q.remove(two.id); // her choice
    expect(q.snapshot().jobs).toEqual([]); expect(idb.count()).toBe(0);
  });

  it("stops and waits when signed out, sending nothing, then finishes after sign-in", async () => {
    const { q, state } = rig();
    state.signedIn = false;
    await q.add(photo()); await q.idle(); await tick();
    expect(q.snapshot()).toMatchObject({ paused: "signed_out", waiting: 1 }); expect(state.calls.length).toBe(0);
    await q.kick("manual"); await q.idle();
    expect(state.calls.length).toBe(0);
    state.signedIn = true;
    await q.resume(); await q.idle(); await tick();
    expect(state.calls.length).toBe(1); expect(q.snapshot()).toMatchObject({ paused: null, waiting: 0 });
    // a handler can also discover the session ended mid-run
    state.reply = () => ({ ok: false, retry: true, signedOut: true, error: "signed out" });
    await q.add(photo("c.jpg")); await q.idle(); await tick();
    expect(q.snapshot()).toMatchObject({ paused: "signed_out", waiting: 1 }); expect(q.snapshot().jobs[0].attempts).toBe(0);
  });

  it("when the connection drops mid-run it stops instead of failing every job in turn, and keeps order", async () => {
    const { q, state } = rig();
    state.online = false;
    const a = await q.add(photo("a.jpg")), b = await q.add(photo("b.jpg")), c = await q.add({ kind: "assign_bin", label: "ITM-000002 to A-01-01", payload: { itemCode: "ITM-000002", binCode: "A-01-01" } });
    await q.idle();
    state.online = true;
    state.reply = (job) => { if (job.id === b.id) { state.online = false; throw new Error("dropped"); } return { ok: true }; };
    await q.resume(); await q.idle(); await tick();
    expect(state.calls.map((x) => x.id)).toEqual([a.id, b.id]); // c was not attempted while offline
    expect(q.snapshot()).toMatchObject({ paused: "offline", waiting: 2 });
    state.online = true; state.reply = () => ({ ok: true });
    await q.kick("manual"); await q.idle(); await tick();
    expect(state.calls.map((x) => x.id)).toEqual([a.id, b.id, b.id, c.id]);
    expect(state.calls[3].kind).toBe("assign_bin"); expect(c.hasFile).toBe(false);
  });

  it("treats the same idempotency key as the same work, and runs one processor at a time", async () => {
    const { q, state } = rig();
    let active = 0, most = 0;
    state.reply = async () => { active++; most = Math.max(most, active); await tick(10); active--; return { ok: true }; };
    state.online = false;
    const one = await q.add({ ...photo(), idempotencyKey: "same-key-123" });
    const two = await q.add({ ...photo(), idempotencyKey: "same-key-123" });
    expect(two.id).toBe(one.id);
    await q.add(photo("x.jpg")); await q.add(photo("y.jpg"));
    state.online = true;
    await Promise.all([q.kick(), q.kick("manual"), q.resume()]); await q.idle(); await tick(30); await q.idle();
    expect(most).toBe(1); expect(state.calls.length).toBe(3); expect(q.snapshot().jobs).toEqual([]);
  });

  it("says clearly when the device is out of space, and does not pretend the photo was kept", async () => {
    const { q, state, idb } = rig();
    idb.failWithQuota(true);
    await expect(q.add(photo())).rejects.toBeInstanceOf(QueueFullError);
    await expect(q.add(photo())).rejects.toThrow(/out of space for photos that are waiting to upload/);
    expect(q.snapshot().jobs).toEqual([]); expect(q.snapshot().storageError).toMatch(/out of space/);
    expect(state.calls.length).toBe(0); expect(idb.count()).toBe(0);
    idb.failWithQuota(false);
    await q.add(photo()); await q.idle(); await tick();
    expect(state.calls.length).toBe(1);
  });

  it("stores the same bytes as a plain buffer when the browser can't store a File, and reports an unusable database", async () => {
    const idb = memoryIdb(); idb.rejectBlobs(true);
    const store = idbStore(idb);
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/jpeg" });
    await store.put({ id: "j1", kind: "photo", payload: {}, idempotencyKey: "k-12345678", label: "x", blob, blobName: "a.jpg", blobType: "image/jpeg", bytes: 4, attempts: 0, state: "waiting", nextAt: 0, lastError: null, createdAt: 1, updatedAt: 1 });
    const back = (await store.get("j1"))!;
    expect(back.blob!.type).toBe("image/jpeg"); expect([...new Uint8Array(await back.blob!.arrayBuffer())]).toEqual([1, 2, 3, 4]);
    const dead = memoryIdb(); dead.breakOpen(true);
    await expect(idbStore(dead).all()).rejects.toBeInstanceOf(QueueUnavailableError);
    const q = createQueue({ store: idbStore(dead), handlers: {} }); await q.start();
    expect(q.snapshot().storageError).toMatch(/can't keep waiting work/);
  });

  it("leaves work it has no handler for in the list instead of dropping it", async () => {
    const { q, state } = rig();
    await q.add({ kind: "from_a_newer_version", label: "Something new", payload: {} }); await q.idle(); await tick();
    expect(state.calls.length).toBe(0);
    expect(q.snapshot().jobs[0]).toMatchObject({ state: "waiting" }); expect(q.snapshot().jobs[0].lastError).toMatch(/out of date/);
  });
});

describe("server side: idempotency, tickets, cleanup", () => {
  let t: Awaited<ReturnType<typeof testDb>>;
  let up: typeof import("@/lib/uploads"); let storage: typeof import("@/lib/storage");
  let owner: string, helper: string;
  beforeAll(async () => {
    t = await testDb("uploads");
    await fs.rm(process.env.LOCAL_STORAGE_DIR!, { recursive: true, force: true });
    up = await import("@/lib/uploads"); storage = await import("@/lib/storage");
    owner = await t.makeUser("owner"); helper = await t.makeUser("inventory_assistant");
  });

  it("runs the work once per key and hands back the first result on every retry", async () => {
    let runs = 0;
    const work = async (tx: import("@/lib/db").Tx) => { runs++; return { id: (await tx`insert into suppliers(name) values (${"Supplier " + runs}) returning id`)[0].id as string, n: runs }; };
    const first = await t.asUser(owner, (tx) => up.withIdempotency(tx, "job-key-0001", owner, () => work(tx)));
    const second = await t.asUser(owner, (tx) => up.withIdempotency(tx, "job-key-0001", owner, () => work(tx)));
    expect(second).toEqual(first); expect(runs).toBe(1);
    expect((await t.asService((tx) => tx`select count(*)::int as n from suppliers`))[0].n).toBe(1);
    expect(await t.asUser(owner, (tx) => up.idempotencyDone(tx, "job-key-0001", owner))).toBe(true);
    expect(await t.asUser(owner, (tx) => up.idempotencyDone(tx, "job-key-never", owner))).toBe(false);
    // keys belong to one person: the same text from someone else is a different key, and they can't see each other's
    const other = await t.asUser(helper, (tx) => up.withIdempotency(tx, "job-key-0001", helper, () => work(tx)));
    expect(other.n).toBe(2);
    expect((await t.asUser(helper, (tx) => tx`select count(*)::int as n from idempotency_keys`))[0].n).toBe(1);
    await expect(t.asUser(helper, (tx) => tx`insert into idempotency_keys(key, user_id) values ('forged-key-1', ${owner})`)).rejects.toThrow();
  });

  it("releases the key when the work fails, so the retry really runs", async () => {
    let runs = 0;
    await expect(t.asUser(owner, (tx) => up.withIdempotency(tx, "job-key-fail", owner, async () => { runs++; await tx`insert into suppliers(name) values ('Half done')`; throw new Error("storage hiccup"); }))).rejects.toThrow("storage hiccup");
    expect(await t.asUser(owner, (tx) => up.idempotencyDone(tx, "job-key-fail", owner))).toBe(false);
    expect((await t.asService((tx) => tx`select count(*)::int as n from suppliers where name = 'Half done'`))[0].n).toBe(0);
    const ok = await t.asUser(owner, (tx) => up.withIdempotency(tx, "job-key-fail", owner, async () => { runs++; return "done"; }));
    expect(ok).toBe("done"); expect(runs).toBe(2);
  });

  it("two attempts at the same instant still produce one result", async () => {
    let runs = 0;
    const go = () => t.asUser(owner, (tx) => up.withIdempotency(tx, "job-key-race", owner, async () => { runs++; await new Promise((r) => setTimeout(r, 150)); return { run: runs }; }));
    const [a, b] = await Promise.all([go(), go()]);
    expect(runs).toBe(1); expect(a).toEqual({ run: 1 }); expect(b).toEqual({ run: 1 });
    // no key = no protection asked for; a silly key is refused
    expect(await t.asUser(owner, (tx) => up.withIdempotency(tx, "", owner, async () => 7))).toBe(7);
    await expect(t.asUser(owner, (tx) => up.withIdempotency(tx, "short", owner, async () => 7))).rejects.toThrow(/bad idempotency key/);
  });

  it("gives a direct upload ticket only within 25 MB and only to the person it was made for", async () => {
    const target = await up.createUploadTicket(owner, { name: "IMG_1.HEIC", mime: "image/heic", size: 9_000_000 });
    expect(target.mode).toBe("local");
    if (target.mode !== "local") throw new Error("expected local storage in tests");
    expect(target.url).toMatch(/^\/api\/upload\?t=/); expect(target.headers).toEqual({ "content-type": "image/heic" });
    const ticket = await up.readTicket(target.ticket, owner);
    expect(ticket.p).toMatch(/^uploads\/tmp\/[0-9a-f-]{36}$/); expect(ticket).toMatchObject({ n: "IMG_1.HEIC", m: "image/heic", s: 9_000_000 });
    await expect(up.readTicket(target.ticket, helper)).rejects.toThrow(/someone else/);
    await expect(up.createUploadTicket(owner, { name: "x", mime: "image/jpeg", size: up.MAX_UPLOAD_BYTES + 1 })).rejects.toThrow(/too large/);
    await expect(up.createUploadTicket(owner, { name: "x", mime: "image/jpeg", size: 0 })).rejects.toThrow(/too large/);
    expect(up.TOO_LARGE_MESSAGE).toMatch(/25 MB/);

    // the browser sent the file ahead; the action gets it back in the form, byte for byte, and the temporary copy is removed
    const bytes = Buffer.from(Array.from({ length: 50_000 }, (_, i) => i % 251));
    await storage.putFile(ticket.p, bytes, "image/heic");
    const fd = new FormData(); fd.set(`__ticket:file`, target.ticket); fd.set("itemCode", "ITM-000001");
    await up.hydrateUploads(fd, owner);
    const file = fd.get("file") as File;
    expect(file.name).toBe("IMG_1.HEIC"); expect(file.type).toBe("image/heic"); expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true);
    expect(fd.get("__ticket:file")).toBeNull();
    await expect(storage.getFile(ticket.p)).rejects.toThrow();
    const fd2 = new FormData(); fd2.set(`__ticket:file`, target.ticket);
    await expect(up.hydrateUploads(fd2, owner)).rejects.toThrow(); // already picked up: the retry must send the file again
  });

  it("cleans up day-old unfinished uploads and week-old files no record points to, and nothing else", async () => {
    const dir = process.env.LOCAL_STORAGE_DIR!;
    const age = async (p: string, hours: number) => { const when = new Date(Date.now() - hours * 3_600_000); await fs.utimes(path.join(dir, p), when, when); };
    const put = async (p: string, hours: number) => { await storage.putFile(p, Buffer.from("x"), "application/octet-stream"); await age(p, hours); };
    const core = await import("@/server/core");
    const item = (await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "Cleanup test" })))[0];
    const stem = `photos/${item.item_code}/11111111-1111-4111-8111-111111111111`;
    await t.asService(async (tx) => {
      await tx`insert into photos (item_id, storage_path, display_path) values (${item.id}, ${stem + ".heic"}, ${stem + ".view.jpg"})`;
      await tx`insert into documents (storage_path, kind) values ('documents/2026/kept.pdf', 'receipt')`;
      await tx`insert into idempotency_keys (key, user_id, created_at) values ('ancient-key-1', ${owner}, now() - interval '45 days')`;
    });
    await put("uploads/tmp/old-unfinished", 30); await put("uploads/tmp/fresh-upload", 2);
    await put(stem + ".heic", 400); await put(stem + ".view.jpg", 400); await put(stem + ".ai.jpg", 400);      // a real photo and its copies
    await put(`photos/${item.item_code}/22222222-2222-4222-8222-222222222222.jpg`, 400);                         // save failed halfway, long ago
    await put(`photos/${item.item_code}/33333333-3333-4333-8333-333333333333.jpg`, 24);                          // could be a save in progress
    await put("documents/2026/kept.pdf", 400); await put("documents/2026/removed-receipt.pdf", 400);
    await put("labels/keep-me.pdf", 400);                                                                        // not a folder this job looks at

    const dry = await up.cleanupOrphanUploads(t.asService, { dryRun: true });
    expect(dry).toMatchObject({ tmpRemoved: 0, unreferencedRemoved: 0, halted: false });
    expect(dry.unreferenced.sort()).toEqual(["documents/2026/removed-receipt.pdf", `photos/${item.item_code}/22222222-2222-4222-8222-222222222222.jpg`]);
    await expect(storage.getFile("documents/2026/removed-receipt.pdf")).resolves.toBeTruthy();

    const r = await up.cleanupOrphanUploads(t.asService);
    expect(r).toMatchObject({ tmpRemoved: 1, unreferencedRemoved: 2, halted: false, errors: [] });
    expect(r.keysPruned).toBe(1);
    const left = [...(await up.listStored("uploads/tmp")), ...(await up.listStored("photos")), ...(await up.listStored("documents")), ...(await up.listStored("labels"))].map((f) => f.path).sort();
    expect(left).toEqual(["documents/2026/kept.pdf", "labels/keep-me.pdf", `photos/${item.item_code}/33333333-3333-4333-8333-333333333333.jpg`, stem + ".ai.jpg", stem + ".heic", stem + ".view.jpg", "uploads/tmp/fresh-upload"].sort());
    expect((await t.asService((tx) => tx`select count(*)::int as n from idempotency_keys where key = 'ancient-key-1'`))[0].n).toBe(0);
  });

  it("refuses to delete when most stored files look unreferenced (the database and storage don't match)", async () => {
    for (let i = 0; i < 25; i++) {
      const p = `documents/2025/loose-${i}.pdf`;
      await storage.putFile(p, Buffer.from("x"), "application/pdf");
      const when = new Date(Date.now() - 30 * 86_400_000); await fs.utimes(path.join(process.env.LOCAL_STORAGE_DIR!, p), when, when);
    }
    const r = await up.cleanupOrphanUploads(t.asService);
    expect(r.halted).toBe(true); expect(r.unreferencedRemoved).toBe(0); expect(r.unreferenced.length).toBe(25);
    expect((await up.listStored("documents/2025")).length).toBe(25);
  });
});
