import { NextResponse } from "next/server";
import { getCtx } from "@/lib/auth";
import { env } from "@/lib/env";
import { putFile } from "@/lib/storage";
import { MAX_UPLOAD_BYTES, readTicket } from "@/lib/uploads";

// Development only: stands in for the storage service's direct upload link when files are kept on local disk.
export async function PUT(req: Request) {
  if (env.storageMode !== "local") return new NextResponse("Not found", { status: 404 });
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  try {
    const t = await readTicket(new URL(req.url).searchParams.get("t") ?? "", ctx.userId);
    const data = Buffer.from(await req.arrayBuffer());
    if (!data.byteLength || data.byteLength > MAX_UPLOAD_BYTES) return new NextResponse("Bad size", { status: 413 });
    await putFile(t.p, data, t.m);
    return NextResponse.json({ ok: true });
  } catch { return new NextResponse("Bad upload ticket", { status: 400 }); }
}
