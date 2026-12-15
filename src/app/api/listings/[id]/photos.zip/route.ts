import { NextResponse } from "next/server";
import { zipSync } from "fflate";
import { getCtx } from "@/lib/auth";
import { getFile } from "@/lib/storage";
import { listingPhotos } from "@/server/listings";

// "Download photos": the original, untouched photos for one listing as a zip, for posting by hand.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  if (ctx.profile.role === "accountant") return new NextResponse("Not allowed", { status: 403 });
  const { id } = await params;
  const found = await ctx.db((tx) => listingPhotos(tx, id)); // runs as the signed-in user, under row level security
  if (!found) return new NextResponse("Listing not found.", { status: 404 });
  if (!found.photos.length) return new NextResponse("There are no photos to download for this listing yet.", { status: 404 });
  const files: Record<string, [Uint8Array, { level: 0 }]> = {};
  let missing = 0;
  for (let n = 0; n < found.photos.length; n++) {
    const p = found.photos[n];
    if (!p.storage_path.startsWith("photos/")) { missing++; continue; } // only ever serve from the photo area
    try {
      const data = await getFile(p.storage_path);
      const ext = (p.storage_path.split(".").pop() ?? "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
      const shot = p.shot_type.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "photo";
      files[`${found.code}-${String(n + 1).padStart(2, "0")}-${shot}.${ext}`] = [new Uint8Array(data), { level: 0 }]; // photos are already compressed
    } catch { missing++; }
  }
  if (!Object.keys(files).length) return new NextResponse("The photo files couldn't be found in storage.", { status: 404 });
  const zip = zipSync(files);
  return new NextResponse(new Uint8Array(zip), { headers: {
    "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${found.code}-photos.zip"`,
    "Cache-Control": "private, no-store", "X-Photos-Missing": String(missing),
  } });
}
