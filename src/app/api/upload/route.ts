import { NextResponse } from "next/server";
import { getCtx } from "@/lib/auth";
import { env } from "@/lib/env";
import { putFile } from "@/lib/storage";
import { MAX_UPLOAD_BYTES, readTicket } from "@/lib/uploads";

const noStore = { "Cache-Control": "no-store" };

/**
 * "Am I still signed in?" for the waiting-work queue. It asks before retrying anything in the background, so an ended
 * session shows "sign in to finish" instead of bouncing the screen. Signed-out requests never reach here: the request
 * gate redirects them to /login, which the queue reads as "signed out". Returns no data about the person.
 */
export async function GET() {
  const ctx = await getCtx();
  if (!ctx) return NextResponse.json({ ok: false }, { status: 401, headers: noStore });
  return NextResponse.json({ ok: true }, { headers: noStore });
}

// Development only: stands in for the storage service's direct upload link when files are kept on local disk.
// Sending the same ticket again replaces the file, which is what a whole-file retry needs.
export async function PUT(req: Request) {
  if (env.storageMode !== "local") return new NextResponse("Not found", { status: 404 });
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  try {
    const t = await readTicket(new URL(req.url).searchParams.get("t") ?? "", ctx.userId);
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > MAX_UPLOAD_BYTES) return new NextResponse("Too large", { status: 413 });
    const data = Buffer.from(await req.arrayBuffer());
    if (!data.byteLength || data.byteLength > MAX_UPLOAD_BYTES) return new NextResponse("Bad size", { status: 413 });
    await putFile(t.p, data, t.m);
    return NextResponse.json({ ok: true }, { headers: noStore });
  } catch { return new NextResponse("Bad upload ticket", { status: 400 }); }
}
