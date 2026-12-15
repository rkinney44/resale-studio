import { STICKER_FORMATS, loadShowLabels } from "@/server/labels";
import { servePdf } from "../_lib";

// Numbered labels for a live show. ?show=<show id>
export async function GET(req: Request) {
  return servePdf(req, "show-labels", STICKER_FORMATS, (ctx, url) => ctx.db(async (tx) => (await loadShowLabels(tx, url.searchParams.get("show") ?? "")).labels));
}
