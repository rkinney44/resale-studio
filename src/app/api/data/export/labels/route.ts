import { labelsCsv, readItemFilter } from "@/server/exports";
import { csvResponse, downloadCtx, failure, worksInventory } from "../../_lib";

// Label spreadsheet for label software: item_number, barcode_value, name, size, color. Never any cost.
export async function GET(req: Request) {
  const ctx = await downloadCtx(worksInventory);
  if (ctx instanceof Response) return ctx;
  try {
    const out = await ctx.db((tx) => labelsCsv(tx, readItemFilter(new URL(req.url).searchParams)));
    return csvResponse("labels", out.csv);
  } catch (e) { return failure(e); }
}
