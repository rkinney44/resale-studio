import { NextResponse } from "next/server";
import { getCtx } from "@/lib/auth";
import { UserError } from "@/server/core";
import { buildExport } from "@/server/whatnot";
import { exportOptionsFromForm, type ExportForm } from "@/app/(app)/whatnot/export-form";

// Downloads the Whatnot listing file. Owner and partner only. Nothing is sent to Whatnot: she uploads the file herself.
async function respond(form: ExportForm) {
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  if (!ctx.isAdmin) return new NextResponse("Only the owner or a partner can make listing files.", { status: 403 });
  try {
    const opts = exportOptionsFromForm(form);
    const r = await ctx.db((tx) => buildExport(tx, opts));
    if (r.needsChoice.length && !form.anyway)
      return new NextResponse(`${r.needsChoice.length} ${r.needsChoice.length === 1 ? "value needs" : "values need"} your choice before the file is complete (for example ${r.needsChoice[0].label.toLowerCase()} for ${r.needsChoice[0].sku}). Choose them on the Whatnot page, or tick "Download anyway".`, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    // plain UTF-8 with no byte order mark, the same as Google Sheets' own "download as CSV" of Whatnot's template
    return new NextResponse(r.csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${r.filename}"`, "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof UserError) return new NextResponse(e.message, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    console.error(e);
    return new NextResponse("Couldn't build the file. Nothing was changed. Please try again.", { status: 500 });
  }
}
const uuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
function formFrom(get: (k: string) => string | null): ExportForm {
  const show = get("showId") ?? get("show");
  return {
    itemIds: (get("itemIds") ?? "").split(",").map((s) => s.trim()).filter(uuid), showId: show && uuid(show) ? show : null,
    type: get("type") === "buy_it_now" ? "buy_it_now" : "auction", mode: get("mode") === "grouped" ? "grouped" : "individual",
    startBid: get("startBid") ?? "", price: get("price") ?? "", category: get("category") ?? "", subCategory: get("subCategory") ?? "",
    shippingProfile: get("shippingProfile") ?? "", hazmat: get("hazmat") ?? "", offerable: get("offerable") === "true" || get("offerable") === "on",
    overrides: get("overrides") ?? "", anyway: get("anyway") === "true",
  };
}
export async function POST(req: Request) {
  const fd = await req.formData();
  return respond(formFrom((k) => { const v = fd.get(k); return typeof v === "string" ? v : null; }));
}
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  return respond(formFrom((k) => q.get(k)));
}
