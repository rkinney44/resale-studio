import { UserError } from "@/server/core";
import { itemQueryFromParams, itemsCsv, loadItemLabels } from "@/server/labels";
import { failure, signedIn } from "../_lib";

// The same items as a spreadsheet for label software (for example a Brother P-touch Editor database merge). Never includes cost.
export async function GET(req: Request) {
  const ctx = await signedIn();
  if (ctx instanceof Response) return ctx;
  try {
    const p = new URL(req.url).searchParams;
    const q = itemQueryFromParams({ items: p.get("items"), from: p.get("from"), to: p.get("to"), lot: p.get("lot"), since: p.get("since") });
    const labels = await ctx.db((tx) => loadItemLabels(tx, q));
    if (!labels.length) throw new UserError("There's nothing to export yet. Choose at least one item.");
    return new Response(itemsCsv(labels), {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="item-labels.csv"`, "Cache-Control": "private, no-store" },
    });
  } catch (e) { return failure(e); }
}
