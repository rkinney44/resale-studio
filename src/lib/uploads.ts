import "server-only";
import { randomUUID } from "crypto";
import { SignJWT, jwtVerify } from "jose";
import { createClient } from "@supabase/supabase-js";
import { env } from "./env";
import { deleteFile, getFile } from "./storage";

// Large files (phone photos, scanned receipts) can't travel through a hosted server action: the host
// rejects request bodies over about 4.5 MB. So the browser sends big files straight to private storage
// using a short-lived, single-purpose upload link, then hands the server a signed "ticket" naming the file.
// The server pulls the bytes from storage and carries on exactly as if the file had arrived in the form.

const key = () => new TextEncoder().encode(env.authSecret || env.supabaseServiceKey || "dev-only-secret-change-me");
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
type Ticket = { p: string; n: string; m: string; s: number; sub: string };

export async function createUploadTicket(userId: string, f: { name: string; mime: string; size: number }) {
  if (!(f.size > 0) || f.size > MAX_UPLOAD_BYTES) throw new Error("too large");
  const path = `uploads/tmp/${randomUUID()}`;
  const ticket = await new SignJWT({ p: path, n: f.name.slice(0, 200), m: f.mime, s: f.size }).setProtectedHeader({ alg: "HS256" }).setSubject(userId).setExpirationTime("20m").sign(key());
  if (env.storageMode === "local") return { ticket, url: `/api/upload?t=${encodeURIComponent(ticket)}`, headers: { "content-type": f.mime || "application/octet-stream" } as Record<string, string> };
  const admin = createClient(env.supabaseUrl, env.supabaseServiceKey, { auth: { persistSession: false } });
  const { data, error } = await admin.storage.from(env.storageBucket).createSignedUploadUrl(path);
  if (error || !data) throw new Error(`could not start upload: ${error?.message}`);
  return { ticket, url: data.signedUrl, headers: { "content-type": f.mime || "application/octet-stream", "x-upsert": "false" } as Record<string, string> };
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
