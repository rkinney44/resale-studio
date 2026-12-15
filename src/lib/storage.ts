import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";
import { env } from "./env";

// Private file storage for photos, receipts and labels. Nothing here is ever publicly readable:
// production uses a private Supabase bucket with short-lived signed links; development uses a local folder
// served through /api/files, which checks sign-in.

// Server-only client with the project's secret key (sb_secret_..., or the legacy service_role key as a fallback: see
// src/lib/env.ts). The bucket has no access policies, so this key is the only way in.
function admin() {
  if (!env.supabaseUrl || !env.supabaseSecretKey) throw new Error("File storage isn't set up: NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY is missing.");
  return createClient(env.supabaseUrl, env.supabaseSecretKey, { auth: { persistSession: false, autoRefreshToken: false } });
}
function safe(p: string) {
  const clean = path.posix.normalize(p).replace(/^(\.\.(\/|$))+/, "");
  if (clean.startsWith("/") || clean.includes("..")) throw new Error("bad path");
  return clean;
}

/** Save a file. An existing file at the same path is an error unless `upsert` is set (local mode always overwrites). */
export async function putFile(p: string, data: Buffer | Uint8Array, mime: string, opts?: { upsert?: boolean }): Promise<string> {
  const key = safe(p);
  if (env.storageMode === "local") {
    const full = path.join(env.localStorageDir, key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data);
    return key;
  }
  const { error } = await admin().storage.from(env.storageBucket).upload(key, data, { contentType: mime, upsert: !!opts?.upsert });
  if (error) throw new Error(`upload failed: ${error.message}`);
  return key;
}

export async function getFile(p: string): Promise<Buffer> {
  const key = safe(p);
  if (env.storageMode === "local") return fs.readFile(path.join(env.localStorageDir, key));
  const { data, error } = await admin().storage.from(env.storageBucket).download(key);
  if (error || !data) throw new Error(`download failed: ${error?.message}`);
  return Buffer.from(await data.arrayBuffer());
}

/** Remove a stored file. Missing files are not an error. */
export async function deleteFile(p: string): Promise<void> {
  const key = safe(p);
  if (env.storageMode === "local") { await fs.rm(path.join(env.localStorageDir, key), { force: true }); return; }
  const { error } = await admin().storage.from(env.storageBucket).remove([key]);
  if (error) throw new Error(`delete failed: ${error.message}`);
}

/** A link the signed-in user's browser can load. Expires quickly in production. */
export async function fileUrl(p: string | null | undefined, seconds = 3600): Promise<string | null> {
  if (!p) return null;
  const key = safe(p);
  if (env.storageMode === "local") return `/api/files/${key}`;
  const { data } = await admin().storage.from(env.storageBucket).createSignedUrl(key, seconds);
  return data?.signedUrl ?? null;
}
export async function fileUrls(paths: (string | null)[], seconds = 3600): Promise<(string | null)[]> {
  if (env.storageMode === "local") return paths.map((p) => (p ? `/api/files/${safe(p)}` : null));
  const real = paths.filter((p): p is string => !!p).map(safe);
  if (!real.length) return paths.map(() => null);
  const { data } = await admin().storage.from(env.storageBucket).createSignedUrls(real, seconds);
  const map = new Map((data ?? []).map((d) => [d.path, d.signedUrl]));
  return paths.map((p) => (p ? map.get(safe(p)) ?? null : null));
}

export type StoredFile = { path: string; bytes: number | null };
/**
 * Every stored file under a prefix ("" for everything), however deep, sorted by path, with its size when known.
 * Local mode walks the folder. Supabase mode pages through `list(folder, { limit, offset })`, which returns one folder
 * level at a time (folders come back with a null id and are walked in turn).
 */
export async function listFiles(prefix = ""): Promise<StoredFile[]> {
  const start = prefix.replace(/\/+$/, "");
  if (start) safe(start);
  const out: StoredFile[] = [];
  if (env.storageMode === "local") {
    const root = path.resolve(env.localStorageDir);
    const walk = async (rel: string): Promise<void> => {
      let names: import("fs").Dirent[];
      try { names = await fs.readdir(path.join(root, rel), { withFileTypes: true }); }
      catch (e) { if ((e as { code?: string }).code === "ENOENT" || (e as { code?: string }).code === "ENOTDIR") return; throw e; }
      for (const d of names) {
        const child = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) await walk(child);
        else if (d.isFile()) out.push({ path: child, bytes: (await fs.stat(path.join(root, child))).size });
      }
    };
    await walk(start);
  } else {
    const bucket = admin().storage.from(env.storageBucket);
    const PAGE = 1000;
    const walk = async (folder: string): Promise<void> => {
      for (let offset = 0; ; offset += PAGE) {
        const { data, error } = await bucket.list(folder, { limit: PAGE, offset, sortBy: { column: "name", order: "asc" } });
        if (error) throw new Error(`could not list stored files in "${folder || "/"}": ${error.message}`);
        for (const o of data ?? []) {
          const child = folder ? `${folder}/${o.name}` : o.name;
          if (o.id === null || o.id === undefined) await walk(child); // a folder
          else out.push({ path: child, bytes: typeof o.metadata?.size === "number" ? o.metadata.size : null });
        }
        if (!data || data.length < PAGE) break;
      }
    };
    await walk(start);
  }
  return out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}
