"use server";
import { getCtx } from "@/lib/auth";
import { createUploadTicket, MAX_UPLOAD_BYTES, TOO_LARGE_MESSAGE, type UploadTarget } from "@/lib/uploads";

export type RequestUploadResult = ({ ok: true } & UploadTarget) | { ok: false; error: string; code?: "signed_out" | "too_large" | "not_allowed" };

/**
 * Ask for a place to send one large file. Any signed-in team member may ask; what they can do with it is decided by the action that receives it.
 * Uses getCtx (not requireUser) so a background retry that finds the session ended gets a plain answer instead of bouncing the screen to sign-in.
 */
export async function requestUpload(f: { name: string; mime: string; size: number }): Promise<RequestUploadResult> {
  const ctx = await getCtx();
  if (!ctx) return { ok: false, error: "You've been signed out. Sign in again and your waiting uploads will finish.", code: "signed_out" };
  if (ctx.profile.role === "accountant") return { ok: false, error: "Your account can't add files.", code: "not_allowed" };
  if (!(f.size > 0) || f.size > MAX_UPLOAD_BYTES) return { ok: false, error: TOO_LARGE_MESSAGE, code: "too_large" };
  try { return { ok: true, ...(await createUploadTicket(ctx.userId, f)) }; }
  catch { return { ok: false, error: "Couldn't start the upload. Please try again." }; }
}
