import { can, getCtx, type Ctx } from "@/lib/auth";
import { UserError } from "@/server/core";

/** Sign-in check for the download routes. Returns the person's context, or the response to send instead. */
export async function downloadCtx(allow: (ctx: Ctx) => boolean): Promise<Ctx | Response> {
  const ctx = await getCtx();
  if (!ctx) return new Response("Not signed in", { status: 401 });
  if (!allow(ctx)) return new Response("Your account isn't allowed to download this.", { status: 403 });
  return ctx;
}
export const worksInventory = (ctx: Ctx) => ctx.canFin || can(ctx, "inventory");

const stamp = () => new Date().toISOString().slice(0, 10);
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

/**
 * Turn a producer that pushes bytes into a stream the browser downloads as it is made, so a large zip never has to sit
 * in memory whole. `drain` pauses the producer while the browser is still catching up.
 */
export function pushStream(produce: (push: (chunk: Uint8Array) => void, drain: () => Promise<void>) => Promise<unknown>): ReadableStream<Uint8Array> {
  let wake: (() => void) | null = null;
  let gone = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const push = (chunk: Uint8Array) => { if (gone) throw new Error("download canceled"); if (chunk.length) controller.enqueue(chunk); };
      const drain = () => (gone || (controller.desiredSize ?? 1) > 0 ? Promise.resolve() : new Promise<void>((r) => { wake = r; }));
      produce(push, drain).then(
        () => { if (!gone) controller.close(); },
        (e) => { if (!gone) { console.error(e); controller.error(e); } });
    },
    pull() { wake?.(); wake = null; },
    cancel() { gone = true; wake?.(); wake = null; },
  }, { highWaterMark: 8 * 1024 * 1024, size: (c) => c.byteLength });
}
