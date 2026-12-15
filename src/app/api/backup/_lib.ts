import { asService } from "@/lib/db";
import { UserError } from "@/server/core";
import { checkBackupToken } from "@/server/backup";

export type BackupCaller = { userId: string | null; via: "owner" | "token" };

/**
 * Who may use /api/backup: the signed-in owner, or a request carrying the backup token as a Bearer header.
 * The token opens these routes and nothing else. It can start a backup run and download its parts; it cannot change
 * or delete any business record.
 */
export async function backupCaller(req: Request): Promise<BackupCaller | Response> {
  const header = req.headers.get("authorization");
  if (header) {
    const m = header.match(/^Bearer\s+(\S+)$/i);
    const ok = m ? await asService((tx) => checkBackupToken(tx, m[1])) : false;
    return ok ? { userId: null, via: "token" } : new Response("That backup token isn't valid. It may have been replaced or turned off.", { status: 401 });
  }
  const { getCtx } = await import("@/lib/auth"); // loaded only for browser requests, so the token path has no cookie code in it
  const ctx = await getCtx();
  if (!ctx) return new Response("Not signed in", { status: 401 });
  if (!(ctx.profile.role === "owner" && ctx.canFin)) return new Response("Only the owner can make or download a full backup.", { status: 403 });
  return { userId: ctx.userId, via: "owner" };
}

const noStore = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
export function json(data: unknown, status = 200) { return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...noStore } }); }
export function zip(name: string, body: ReadableStream<Uint8Array>) {
  return new Response(body, { headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${name.replace(/[^a-zA-Z0-9._-]+/g, "-")}"`, ...noStore } });
}
export function failure(e: unknown) {
  if (e instanceof UserError) return new Response(e.message, { status: 409 });
  console.error(e);
  return new Response("That couldn't be done. Please try again.", { status: 500 });
}
