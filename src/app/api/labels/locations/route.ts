import { STICKER_FORMATS, loadLocationLabels } from "@/server/labels";
import { spotCodesUnder } from "@/server/locations";
import { servePdf } from "../_lib";

// Shelf and bin labels. ?codes=A-01-01,A-01-02 and/or ?under=A (every bin inside unit A)
export async function GET(req: Request) {
  return servePdf(req, "bin-labels", STICKER_FORMATS, (ctx, url) => ctx.db(async (tx) => {
    const codes = (url.searchParams.get("codes") ?? "").split(/[\s,;]+/).filter(Boolean);
    const under = url.searchParams.get("under");
    if (under) codes.push(...(await spotCodesUnder(tx, under)));
    return loadLocationLabels(tx, codes);
  }));
}
