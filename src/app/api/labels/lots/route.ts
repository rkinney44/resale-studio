import { STICKER_FORMATS, loadLotLabels } from "@/server/labels";
import { servePdf } from "../_lib";

// Purchase labels for boxes and bags. ?lot=<purchase id or LOT-000003>[,more]&copies=N (one label per box).
// Supplier, date and piece count only. Scanning one in the app opens the purchase.
export async function GET(req: Request) {
  return servePdf(req, "purchase-labels", STICKER_FORMATS, (ctx, url) => ctx.db(async (tx) => {
    const refs = (url.searchParams.get("lot") ?? "").split(/[\s,;]+/).filter(Boolean);
    const copies = Number(url.searchParams.get("copies") ?? "1");
    return (await loadLotLabels(tx, refs, Number.isInteger(copies) ? copies : 1)).labels;
  }));
}
