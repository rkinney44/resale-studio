import { NextResponse } from "next/server";
import { getCtx } from "@/lib/auth";
import { getFile } from "@/lib/storage";

// Serves private files to signed-in team members only. Receipts and labels require financial access.
const TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", pdf: "application/pdf", csv: "text/csv" };

export async function GET(_req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  const parts = (await params).path;
  const key = parts.join("/");
  if (parts[0] === "documents" && !ctx.canFin) return new NextResponse("Not allowed", { status: 403 });
  try {
    const data = await getFile(key);
    const ext = key.split(".").pop()?.toLowerCase() ?? "";
    return new NextResponse(new Uint8Array(data), { headers: { "Content-Type": TYPES[ext] ?? "application/octet-stream", "Cache-Control": "private, max-age=300" } });
  } catch { return new NextResponse("Not found", { status: 404 }); }
}
