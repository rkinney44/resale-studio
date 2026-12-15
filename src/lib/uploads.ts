import "server-only";
import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { SignJWT, jwtVerify } from "jose";
import { createClient } from "@supabase/supabase-js";
import type { Tx } from "./db";
import { env } from "./env";
import { deleteFile, getFile } from "./storage";

// Large files (phone photos, scanned receipts) can't travel through a hosted server action: the host
// rejects request bodies over about 4.5 MB. So the browser sends big files straight to private storage
// using a short-lived, single-purpose upload link, then hands the server a signed "ticket" naming the file.
// The server pulls the bytes from storage and carries on exactly as if the file had arrived in the form.

const key = () => new TextEncoder().encode(env.authSecret || env.supabaseServiceKey || "dev-only-secret-change-me");
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const TOO_LARGE_MESSAGE = "That file is larger than 25 MB, which is the most this app can take. Take the photo with the regular camera setting, or export a smaller copy, and try again.";
type Ticket = { p: string; n: string; m: string; s: number; sub: string };

/** The browser-safe key (never the service key). Newer Supabase projects call it the publishable key. */
function publishableKey(): string { return process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || env.supabaseAnonKey; }
function admin() { return createClient(env.supabaseUrl, env.supabaseServiceKey, { auth: { persistSession: false } }); }

export type UploadTarget =
  /** Development: our own route stands in for the storage service. */
  | { mode: "local"; ticket: string; url: string; headers: Record<string, string> }
  /** Production: the browser calls the Supabase SDK's uploadToSignedUrl(path, token, file) with these values. */
  | { mode: "supabase"; ticket: string; url: string; supabaseUrl: string; publishableKey: string; bucket: string; path: string; token: string; contentType: string };

export async function createUploadTicket(userId: string, f: { name: string; mime: string; size: number }): Promise<UploadTarget> {
  if (!(f.size > 0) || f.size > MAX_UPLOAD_BYTES) throw new Error("too large");
  const p = `uploads/tmp/${randomUUID()}`;
  const contentType = f.mime || "application/octet-stream";
  const ticket = await new SignJWT({ p, n: f.name.slice(0, 200), m: f.mime, s: f.size }).setProtectedHeader({ alg: "HS256" }).setSubject(userId).setExpirationTime("20m").sign(key());
  if (env.storageMode === "local") return { mode: "local", ticket, url: `/api/upload?t=${encodeURIComponent(ticket)}`, headers: { "content-type": contentType } };
  // upsert: a whole-file retry after a dropped connection must be able to replace a half-finished or already-landed attempt.
  // The path is a fresh random name known only to this ticket, so nothing else can be overwritten.
  const { data, error } = await admin().storage.from(env.storageBucket).createSignedUploadUrl(p, { upsert: true });
  if (error || !data) throw new Error(`could not start upload: ${error?.message}`);
  return { mode: "supabase", ticket, url: data.signedUrl, supabaseUrl: env.supabaseUrl, publishableKey: publishableKey(), bucket: env.storageBucket, path: data.path, token: data.token, contentType };
}

export async function readTicket(ticket: string, userId: string): Promise<Ticket> {
  const { payload } = await jwtVerify(ticket, key());
  if (payload.sub !== userId) throw new Error("ticket belongs to someone else");
  const t = payload as unknown as Ticket;
  if (typeof t.p !== "string" || !/^uploads\/tmp\/[0-9a-f-]{36}$/.test(t.p)) throw new Error("bad ticket");
  return t;
}

/**
 * Call at the top of any server action that receives files. Any file the browser sent ahead to storage
 * is put back into the form as a normal File, so the rest of the action doesn't need to know.
 */
export async function hydrateUploads(fd: FormData, userId: string): Promise<void> {
  for (const [k, v] of [...fd.entries()]) {
    if (!k.startsWith("__ticket:") || typeof v !== "string") continue;
    const field = k.slice("__ticket:".length);
    const t = await readTicket(v, userId);
    const data = await getFile(t.p);
    if (data.byteLength > MAX_UPLOAD_BYTES) throw new Error("too large");
    fd.append(field, new File([new Uint8Array(data)], t.n || "upload", { type: t.m }));
    fd.delete(k);
    await deleteFile(t.p).catch(() => {});
  }
}

// ---------- idempotency ----------

/**
 * Run `fn` at most once per (user, key). A second call with the same key, for example a retried upload whose
 * first answer was lost on a bad connection, returns what the first call returned and does not run `fn` again.
 *
 * It must be called inside the same transaction as the work: if `fn` throws, the transaction rolls back and
 * the key is released, so the retry runs the work for real. Two calls at the same instant are safe: the second
 * waits on the first's row, then sees its result. `fn`'s return value must be plain JSON (it is stored).
 * An empty key means "no protection asked for" and just runs `fn`.
 */
export async function withIdempotency<T>(tx: Tx, idempotencyKey: string | null | undefined, userId: string, fn: () => Promise<T>): Promise<T> {
  const k = (idempotencyKey ?? "").trim();
  if (!k) return fn();
  if (k.length < 8 || k.length > 200) throw new Error("bad idempotency key");
  const claimed = await tx`insert into idempotency_keys (key, user_id) values (${k}, ${userId}) on conflict (user_id, key) do nothing returning key`;
  if (!claimed.length) {
    const prior = (await tx<{ result: { v: T } | null }[]>`select result from idempotency_keys where user_id = ${userId} and key = ${k}`)[0];
    return (prior?.result?.v ?? null) as T;
  }
  const value = await fn();
  await tx`update idempotency_keys set result = ${tx.json({ v: value ?? null } as never)} where user_id = ${userId} and key = ${k}`;
  return value;
}

/** True when this key has already been used by this user (the work it guarded is done). */
export async function idempotencyDone(tx: Tx, idempotencyKey: string, userId: string): Promise<boolean> {
  return (await tx`select 1 from idempotency_keys where user_id = ${userId} and key = ${idempotencyKey.trim()}`).length > 0;
}

// ---------- orphan cleanup (for the scheduled job) ----------

type Stored = { path: string; modified: Date | null };

async function listLocal(prefix: string): Promise<Stored[]> {
  const out: Stored[] = [];
  const walk = async (rel: string) => {
    let entries: import("fs").Dirent[];
    try { entries = await fs.readdir(path.join(env.localStorageDir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(child);
      else if (e.isFile()) { const st = await fs.stat(path.join(env.localStorageDir, child)).catch(() => null); out.push({ path: child, modified: st?.mtime ?? null }); }
    }
  };
  await walk(prefix);
  return out;
}
async function listSupabase(prefix: string, cap: number): Promise<Stored[]> {
  const out: Stored[] = [];
  const bucket = admin().storage.from(env.storageBucket);
  const walk = async (folder: string) => {
    for (let offset = 0; out.length < cap; offset += 1000) {
      const { data, error } = await bucket.list(folder, { limit: 1000, offset, sortBy: { column: "name", order: "asc" } });
      if (error) throw new Error(`could not list ${folder}: ${error.message}`);
      for (const e of data ?? []) {
        // folders come back with no id
        if (e.id === null || e.id === undefined) await walk(`${folder}/${e.name}`);
        else out.push({ path: `${folder}/${e.name}`, modified: e.updated_at ? new Date(e.updated_at) : e.created_at ? new Date(e.created_at) : null });
      }
      if (!data || data.length < 1000) break;
    }
  };
  await walk(prefix);
  return out;
}
/** Every stored file under a folder. Exported so tests and the system check can use it. */
export function listStored(prefix: string, cap = 20000): Promise<Stored[]> {
  const clean = prefix.replace(/^\/+|\/+$/g, "");
  if (!/^[a-z0-9/_-]+$/i.test(clean)) throw new Error("bad prefix");
  return env.storageMode === "local" ? listLocal(clean) : listSupabase(clean, cap);
}

/** photos/ITM-000001/<uuid>.jpg, <uuid>.ai.jpg and <uuid>.view.jpg all belong to the same photo: compare without the endings. */
const stem = (p: string) => { const slash = p.lastIndexOf("/"); const dot = p.indexOf(".", slash + 1); return dot === -1 ? p : p.slice(0, dot); };

export type CleanupReport = {
  /** unfinished direct uploads older than a day that were removed */
  tmpRemoved: number;
  /** stored photos and documents that no database row points to and that are old enough to be sure */
  unreferenced: string[];
  unreferencedRemoved: number;
  /** true when so many files looked unreferenced that deleting was refused: a person should look first */
  halted: boolean;
  keysPruned: number;
  scanned: number;
  errors: string[];
};

/**
 * Housekeeping for the daily job. `service` is the privileged database runner (`asService`).
 *
 * 1. Removes files in uploads/tmp older than a day (direct uploads that never became a photo or receipt).
 * 2. Finds files under photos/ and documents/ that no database row points to (a save that failed halfway, a removed receipt)
 *    and removes them once they are older than `unreferencedMinAgeDays` (default 7), so an upload in progress is never touched.
 *    Safety stop: if more than a fifth of the files in a folder (and more than 20) look unreferenced, nothing there is deleted
 *    and `halted` is true, because that pattern means the database and storage don't belong together (for example after a restore).
 * 3. Drops idempotency keys older than 30 days.
 *
 * Pass `{ deleteUnreferenced: false }` to leave unreferenced files alone (they are still listed), or `{ dryRun: true }` to change nothing at all.
 */
export async function cleanupOrphanUploads(
  service: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  opts: { now?: Date; tmpMaxAgeHours?: number; unreferencedMinAgeDays?: number; deleteUnreferenced?: boolean; dryRun?: boolean } = {},
): Promise<CleanupReport> {
  const now = (opts.now ?? new Date()).getTime();
  const tmpCut = now - (opts.tmpMaxAgeHours ?? 24) * 3_600_000;
  const refCut = now - (opts.unreferencedMinAgeDays ?? 7) * 86_400_000;
  const report: CleanupReport = { tmpRemoved: 0, unreferenced: [], unreferencedRemoved: 0, halted: false, keysPruned: 0, scanned: 0, errors: [] };
  const remove = async (p: string) => { try { await deleteFile(p); return true; } catch (e) { report.errors.push(`${p}: ${e instanceof Error ? e.message : "delete failed"}`); return false; } };

  try {
    const tmp = await listStored("uploads/tmp");
    report.scanned += tmp.length;
    if (!opts.dryRun) for (const f of tmp) if (f.modified && f.modified.getTime() < tmpCut && (await remove(f.path))) report.tmpRemoved++;
  } catch (e) { report.errors.push(e instanceof Error ? e.message : "could not list uploads/tmp"); }

  const known = await service(async (tx) => {
    const photos = await tx<{ storage_path: string; display_path: string | null }[]>`select storage_path, display_path from photos`;
    const docs = await tx<{ storage_path: string }[]>`select storage_path from documents
      union select p from inbox_files, unnest(array[storage_path, view_path, csv_path]) as p where p is not null`; // "Add from a file" keeps its files under documents/ too
    return { photos: new Set(photos.flatMap((r) => [stem(r.storage_path), ...(r.display_path ? [stem(r.display_path)] : [])])), docs: new Set(docs.map((r) => r.storage_path)) };
  });
  for (const [prefix, isKnown] of [["photos", (p: string) => known.photos.has(stem(p))], ["documents", (p: string) => known.docs.has(p)]] as const) {
    try {
      const files = await listStored(prefix);
      report.scanned += files.length;
      const loose = files.filter((f) => !isKnown(f.path) && f.modified && f.modified.getTime() < refCut);
      report.unreferenced.push(...loose.map((f) => f.path));
      if (opts.deleteUnreferenced === false || opts.dryRun) continue;
      if (loose.length > 20 && loose.length > files.length / 5) { report.halted = true; continue; }
      for (const f of loose) if (await remove(f.path)) report.unreferencedRemoved++;
    } catch (e) { report.errors.push(e instanceof Error ? e.message : `could not list ${prefix}`); }
  }

  if (!opts.dryRun) report.keysPruned = await service(async (tx) => (await tx`delete from idempotency_keys where created_at < ${new Date(now - 30 * 86_400_000)}`).count);
  return report;
}
