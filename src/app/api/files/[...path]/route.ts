import { NextResponse } from "next/server";
import { getCtx } from "@/lib/auth";
import { getFile } from "@/lib/storage";

// Serves private files to signed-in team members only. Receipts and labels require financial access.
// Development storage only: on the live site the browser loads short-lived signed links from the storage service instead.
const TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic", heif: "image/heif", pdf: "application/pdf", csv: "text/csv" };

export async function GET(req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  const parts = (await params).path;
  const key = parts.join("/");
  if (parts[0] === "documents" && !ctx.canFin) return new NextResponse("Not allowed", { status: 403 });
  if (parts[0] === "uploads") return new NextResponse("Not found", { status: 404 }); // unfinished uploads are never served
  try {
    const data = await getFile(key);
    const ext = key.split(".").pop()?.toLowerCase() ?? "";
    const headers: Record<string, string> = { "Content-Type": TYPES[ext] ?? "application/octet-stream", "Cache-Control": "private, max-age=300" };
    // ?download=1 saves the untouched original (for example a HEIC photo this browser can't show)
    if (new URL(req.url).searchParams.get("download")) headers["Content-Disposition"] = `attachment; filename="${(parts[parts.length - 1] ?? "file").replace(/[^A-Za-z0-9._-]/g, "_")}"`;
    return new NextResponse(new Uint8Array(data), { headers });
  } catch { return new NextResponse("Not found", { status: 404 }); }
}
