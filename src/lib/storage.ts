import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";
import { env } from "./env";

// Private file storage for photos, receipts and labels. Nothing here is ever publicly readable:
// production uses a private Supabase bucket with short-lived signed links; development uses a local folder
// served through /api/files, which checks sign-in.

function admin() {
  return createClient(env.supabaseUrl, env.supabaseServiceKey, { auth: { persistSession: false } });
}
function safe(p: string) {
  const clean = path.posix.normalize(p).replace(/^(\.\.(\/|$))+/, "");
  if (clean.startsWith("/") || clean.includes("..")) throw new Error("bad path");
  return clean;
}

export async function putFile(p: string, data: Buffer | Uint8Array, mime: string): Promise<string> {
  const key = safe(p);
  if (env.storageMode === "local") {
    const full = path.join(env.localStorageDir, key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data);
    return key;
  }
  const { error } = await admin().storage.from(env.storageBucket).upload(key, data, { contentType: mime, upsert: false });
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
