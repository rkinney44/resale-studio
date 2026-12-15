import { NextResponse } from "next/server";
import { getCtx } from "@/lib/auth";
import { EXPORT_NAMES, exportDataset, exportEverything, toCsv, type ExportName } from "@/server/accounting";

export const dynamic = "force-dynamic";

// Accountant-ready downloads. Only people cleared to see financials get anything; the database enforces the same rule again.
export async function GET(_req: Request, { params }: { params: Promise<{ name: string }> }) {
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  if (!ctx.canFin) return new NextResponse("Not allowed", { status: 403 });
  const { name } = await params;
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  try {
    if (name === "everything") {
      const z = await ctx.db((tx) => exportEverything(tx));
      return new NextResponse(new Uint8Array(z.bytes), { headers: { ...headers, "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${z.filename}"` } });
    }
    if (!(EXPORT_NAMES as readonly string[]).includes(name)) return new NextResponse("Not found", { status: 404 });
    const d = await ctx.db((tx) => exportDataset(tx, name as ExportName));
    return new NextResponse(toCsv(d), { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${d.filename}"` } });
  } catch (e) {
    console.error(e);
    return new NextResponse("The export couldn't be created. Nothing was changed.", { status: 500 });
  }
}
