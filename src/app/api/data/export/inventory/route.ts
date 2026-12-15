import { inventoryCsv, readItemFilter } from "@/server/exports";
import { csvResponse, downloadCtx, failure, worksInventory } from "../../_lib";

// Inventory spreadsheet. Cost columns are included only for people with financial access (and can be left out with ?costs=0).
export async function GET(req: Request) {
  const ctx = await downloadCtx(worksInventory);
  if (ctx instanceof Response) return ctx;
  try {
    const q = new URL(req.url).searchParams;
    const out = await ctx.db((tx) => inventoryCsv(tx, { canFin: ctx.canFin && q.get("costs") !== "0", filter: readItemFilter(q) }));
    return csvResponse("inventory", out.csv);
  } catch (e) { return failure(e); }
}
