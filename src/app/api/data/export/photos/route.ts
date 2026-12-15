import { getFile } from "@/lib/storage";
import { photoList, photoZip, type PhotoScope } from "@/server/exports";
import { downloadCtx, failure, pushStream, worksInventory, zipResponse } from "../../_lib";

export const maxDuration = 300;
const MAX_PHOTOS = 600; // one request must finish inside the hosting time limit; the page offers ranges well under this

// One chunk of the photo backup: ?scope=items|products&from=<number>&to=<number>
export async function GET(req: Request) {
  const ctx = await downloadCtx((c) => c.isAdmin || worksInventory(c));
  if (ctx instanceof Response) return ctx;
  try {
    const q = new URL(req.url).searchParams;
    const scope: PhotoScope = q.get("scope") === "products" ? "products" : "items";
    const from = Number(q.get("from")), to = Number(q.get("to"));
    const files = await ctx.db((tx) => photoList(tx, { scope, from, to }));
    if (!files.length) return new Response("There are no photos in that range.", { status: 404 });
    if (files.length > MAX_PHOTOS) return new Response(`That range has ${files.length} photos, which is too many for one download. Use the smaller ranges listed on the Import & Export page.`, { status: 400 });
    // the database connection is released before the (slow) file reads start
    return zipResponse(`photos-${scope}-${from}-to-${to}`, pushStream((push, drain) => photoZip(files, getFile, push, drain)));
  } catch (e) { return failure(e); }
}
