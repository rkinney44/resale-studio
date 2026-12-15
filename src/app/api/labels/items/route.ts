import { ITEM_FORMATS, ITEM_PARAM_KEYS, itemQueryFromParams, loadItemLabels, type ItemParams } from "@/server/labels";
import { servePdf } from "../_lib";

// Item labels and hangtags as a PDF. Old links keep working: ?items=ITM-000001,ITM-000002 or ?from=&to= or ?lot=<purchase id>
// or ?since=today|week. New: ?batch=<batch id or BAT-000012>, ?unprinted=1, ?unused=1, ?shelf_from=&shelf_to=, ?part=N.
// Opening this link records nothing. Printing is only recorded through a print job, after a person confirms it.
export async function GET(req: Request) {
  return servePdf(req, "item-labels", ITEM_FORMATS, (ctx, url) => {
    const p: ItemParams = {};
    for (const k of ITEM_PARAM_KEYS) p[k] = url.searchParams.get(k);
    const q = itemQueryFromParams(p);
    return ctx.db((tx) => loadItemLabels(tx, q));
  });
}
