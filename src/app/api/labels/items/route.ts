import { ITEM_FORMATS, itemQueryFromParams, loadItemLabels } from "@/server/labels";
import { servePdf } from "../_lib";

// Item labels and hangtags as a PDF. ?items=ITM-000001,ITM-000002 or ?from=&to= or ?lot=<purchase id> or ?since=today|week
export async function GET(req: Request) {
  return servePdf(req, "item-labels", ITEM_FORMATS, (ctx, url) => {
    const p = url.searchParams;
    const q = itemQueryFromParams({ items: p.get("items"), from: p.get("from"), to: p.get("to"), lot: p.get("lot"), since: p.get("since") });
    return ctx.db((tx) => loadItemLabels(tx, q));
  });
}
