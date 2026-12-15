import { auditCsv, type AuditKind } from "@/server/exports";
import { csvResponse, downloadCtx, failure, worksInventory } from "../../_lib";

// Shelf check exports: ?kind=shelves | missing | movements
export async function GET(req: Request) {
  const ctx = await downloadCtx(worksInventory);
  if (ctx instanceof Response) return ctx;
  try {
    const kind = (new URL(req.url).searchParams.get("kind") ?? "shelves") as AuditKind;
    const out = await ctx.db((tx) => auditCsv(tx, kind));
    return csvResponse(kind === "shelves" ? "items-by-shelf" : kind === "missing" ? "missing-items" : "movement-history", out.csv);
  } catch (e) { return failure(e); }
}
