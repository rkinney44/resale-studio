import { errorsCsv, getBatch } from "@/server/imports";
import { csvResponse, downloadCtx, failure, worksInventory } from "../../../_lib";

// The rows an import left out, with the reason for each. Who may see a given import is decided by the database.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await downloadCtx(worksInventory);
  if (ctx instanceof Response) return ctx;
  try {
    const batch = await ctx.db(async (tx) => getBatch(tx, (await params).id));
    if (!batch) return new Response("Not found", { status: 404 });
    return csvResponse(`${batch.kind}-rows-to-fix`, "﻿" + errorsCsv(Array.isArray(batch.errors) ? batch.errors : []));
  } catch (e) { return failure(e); }
}
