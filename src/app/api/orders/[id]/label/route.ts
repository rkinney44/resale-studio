import { createHash, randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { can, getCtx } from "@/lib/auth";
import { asService } from "@/lib/db";
import { getFile, putFile } from "@/lib/storage";
import { UserError } from "@/server/core";
import { attachLabel, labelFileForOrder } from "@/server/orders";

// Shipping label files for an order. Labels are stored with financial documents, which floor staff can't browse.
// This route lets people who handle orders open exactly one thing: the shipping label attached to an order.
// The lookup uses privileged access on purpose and only after the checks below; it returns nothing unless the
// linked document's kind is "shipping_label".

const TYPES: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };
const MAX_BYTES = 10 * 1024 * 1024;

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCtx(); // null unless signed in and an active team member
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  if (!can(ctx, "fulfill") && !ctx.canFin) return new NextResponse("Not allowed", { status: 403 });
  const { id } = await params;
  const doc = await asService((tx) => labelFileForOrder(tx, id));
  if (!doc) return new NextResponse("No label is attached to this order.", { status: 404 });
  const mime = doc.mime && TYPES[doc.mime] ? doc.mime : "application/octet-stream";
  const url = new URL(req.url);
  if (url.searchParams.get("print") === "1" && mime.startsWith("image/")) {
    // An image label gets a bare 4 x 6 page so the print window is already the right size.
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shipping label</title>
<style>@page{size:4in 6in;margin:0}html,body{margin:0;padding:0;background:#fff}img{display:block;width:4in;height:6in;object-fit:contain}@media screen{body{display:flex;justify-content:center;padding:16px}img{box-shadow:0 0 0 1px #ccc}}</style>
</head><body><img src="${url.pathname}" alt="Shipping label" onload="setTimeout(function(){window.print()},200)"></body></html>`;
    return new NextResponse(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" } });
  }
  try {
    const data = await getFile(doc.storage_path);
    return new NextResponse(new Uint8Array(data), { headers: {
      "Content-Type": mime, "Content-Disposition": `inline; filename="shipping-label.${TYPES[mime] ?? "bin"}"`, "Cache-Control": "private, no-store",
    } });
  } catch { return new NextResponse("The label file couldn't be found in storage.", { status: 404 }); }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Not signed in", { status: 401 });
  if (!can(ctx, "finance")) return new NextResponse("Adding a shipping label needs an owner or partner with money access.", { status: 403 });
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new NextResponse("Order not found.", { status: 404 });
  let file: FormDataEntryValue | null = null;
  try { file = (await req.formData()).get("file"); } catch { /* handled below */ }
  if (!(file instanceof File) || file.size === 0) return new NextResponse("Choose the label file to add.", { status: 400 });
  const ext = TYPES[file.type];
  if (!ext) return new NextResponse("The label needs to be a PDF, PNG or JPG file.", { status: 400 });
  if (file.size > MAX_BYTES) return new NextResponse("That file is larger than 10 MB. Labels are usually much smaller; check it's the right file.", { status: 400 });
  const data = Buffer.from(await file.arrayBuffer());
  const magic = ext === "pdf" ? data.subarray(0, 5).toString("latin1") === "%PDF-" : ext === "png" ? data.subarray(0, 4).toString("hex") === "89504e47" : data.subarray(0, 2).toString("hex") === "ffd8";
  if (!magic) return new NextResponse("That file doesn't look like a real PDF, PNG or JPG.", { status: 400 });
  try {
    if (!(await ctx.db(async (tx) => (await tx`select 1 from orders where id = ${id}`).length))) return new NextResponse("Order not found.", { status: 404 });
    const path = await putFile(`documents/${new Date().getFullYear()}/${randomUUID()}.${ext}`, data, file.type);
    await ctx.db((tx) => attachLabel(tx, id, { storagePath: path, filename: file.name.slice(0, 200), mime: file.type, sha256: createHash("sha256").update(data).digest("hex"), userId: ctx.userId }));
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof UserError) return new NextResponse(e.message, { status: 400 });
    console.error(e);
    return new NextResponse("The label couldn't be saved. Nothing was changed.", { status: 500 });
  }
}
