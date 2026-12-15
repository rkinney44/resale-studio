import { UserError } from "@/server/core";
import { ITEM_PARAM_KEYS, itemQueryFromParams, itemsCsv, loadItemLabels, type ItemParams } from "@/server/labels";
import { failure, signedIn } from "../_lib";

// The same items as a spreadsheet for label software (for example a Brother P-touch Editor database merge). Never includes cost.
// Takes the same item parameters as the PDF link, including ?batch= and ?unprinted=1. Never split into parts: one file, every row.
export async function GET(req: Request) {
  const ctx = await signedIn();
  if (ctx instanceof Response) return ctx;
  try {
    const sp = new URL(req.url).searchParams;
    const p: ItemParams = {};
    for (const k of ITEM_PARAM_KEYS) p[k] = sp.get(k);
    const q = itemQueryFromParams(p);
    const labels = await ctx.db((tx) => loadItemLabels(tx, q));
    if (!labels.length) throw new UserError("There's nothing to export yet. Choose at least one item.");
    return new Response(itemsCsv(labels), {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="item-labels.csv"`, "Cache-Control": "private, no-store" },
    });
  } catch (e) { return failure(e); }
}
