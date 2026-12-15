import { asService } from "@/lib/db";
import { completeExport } from "@/server/exports";
import { downloadCtx, pushStream, zipResponse } from "../../_lib";

export const maxDuration = 300;

// Everything the signed-in person can see, as one zip of spreadsheets plus manifest.json and restore.sql.
// The database decides what "can see" means, so an account without financial access gets no financial tables.
export async function GET() {
  const ctx = await downloadCtx((c) => c.isAdmin || c.canFin);
  if (ctx instanceof Response) return ctx;
  // The owner's download is the complete one, so it is read with the server's privileged connection (after the owner
  // check above); everyone else gets exactly what their own sign-in can read.
  if (ctx.profile.role === "owner" && ctx.canFin) return zipResponse("resale-studio-data", pushStream((push, drain) => asService((tx) => completeExport(tx, push, { userId: ctx.userId, drain, everything: true }))));
  return zipResponse("resale-studio-data", pushStream((push, drain) => ctx.db((tx) => completeExport(tx, push, { userId: ctx.userId, drain }))));
}
