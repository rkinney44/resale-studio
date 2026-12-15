import { can, getCtx, type Ctx } from "@/lib/auth";
import { todayISO } from "@/lib/time";
import { UserError } from "@/server/core";

/** Sign-in check for the download routes. Returns the person's context, or the response to send instead. */
export async function downloadCtx(allow: (ctx: Ctx) => boolean): Promise<Ctx | Response> {
  const ctx = await getCtx();
  if (!ctx) return new Response("Not signed in", { status: 401 });
  if (!allow(ctx)) return new Response("Your account isn't allowed to download this.", { status: 403 });
  return ctx;
}
export const worksInventory = (ctx: Ctx) => ctx.canFin || can(ctx, "inventory");

const stamp = () => todayISO(); // the business's own calendar day, not the server's
const headers = (type: string, name: string) => ({
  "Content-Type": type,
  "Content-Disposition": `attachment; filename="${name.replace(/[^a-zA-Z0-9._-]+/g, "-")}"`,
  "Cache-Control": "private, no-store", // business data: never kept by a browser or shared cache
  "X-Content-Type-Options": "nosniff",
});
export function csvResponse(name: string, csv: string) { return new Response(csv, { headers: headers("text/csv; charset=utf-8", `${name}-${stamp()}.csv`) }); }
export function zipResponse(name: string, body: ReadableStream<Uint8Array>) { return new Response(body, { headers: headers("application/zip", `${name}-${stamp()}.zip`) }); }
export function failure(e: unknown) {
  if (e instanceof UserError) return new Response(e.message, { status: 400 });
  console.error(e);
  return new Response("That download couldn't be made. Please try again.", { status: 500 });
}

export { pushStream } from "./stream";
