"use server";
import { requireUser } from "@/lib/auth";
import { createUploadTicket, MAX_UPLOAD_BYTES } from "@/lib/uploads";

/** Ask for a place to send one large file. Any signed-in team member may ask; what they can do with it is decided by the action that receives it. */
export async function requestUpload(f: { name: string; mime: string; size: number }) {
  const ctx = await requireUser();
  if (ctx.profile.role === "accountant") return { ok: false as const, error: "Your account can't add files." };
  if (!(f.size > 0) || f.size > MAX_UPLOAD_BYTES) return { ok: false as const, error: "That file is larger than 25 MB." };
  try { return { ok: true as const, ...(await createUploadTicket(ctx.userId, f)) }; }
  catch { return { ok: false as const, error: "Couldn't start the upload. Please try again." }; }
}
