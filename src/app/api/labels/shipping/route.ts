import { can, getCtx } from "@/lib/auth";
import { asService } from "@/lib/db";
import { getFile } from "@/lib/storage";
import { UserError } from "@/server/core";
import { shippingLabelPdf } from "@/server/labels";
import { labelFileForOrder } from "@/server/orders";

// A shipping label as one clean 4 x 6 inch PDF page, ready for a Rollo or any 4 x 6 label printer. ?order=<order id>
// A label uploaded as a PDF is passed through unchanged. A label uploaded as a picture (PNG, JPG) is placed on a 4 x 6 page,
// scaled to fit with nothing cut off. iPhone and iPad print PDFs to label printers far more reliably than pictures.
//
// Access is the same as /api/orders/[id]/label, on purpose: an active team member who handles orders (owner, partner,
// fulfillment assistant) or someone cleared for money. Labels are stored with financial documents, so the lookup uses
// privileged access only after that check, and labelFileForOrder only ever returns a document of kind "shipping_label".
const text = (message: string, status: number) => new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

export async function GET(req: Request) {
  const ctx = await getCtx(); // null unless signed in and an active team member
  if (!ctx) return text("Not signed in", 401);
  if (!can(ctx, "fulfill") && !ctx.canFin) return text("Not allowed", 403);
  const id = new URL(req.url).searchParams.get("order") ?? "";
  const doc = await asService((tx) => labelFileForOrder(tx, id));
  if (!doc) return text("No label is attached to this order.", 404);
  let data: Buffer;
  try { data = await getFile(doc.storage_path); } catch { return text("The label file couldn't be found in storage.", 404); }
  try {
    const out = await shippingLabelPdf(new Uint8Array(data), doc.mime);
    return new Response(Buffer.from(out.pdf), { headers: {
      "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="shipping-label-4x6.pdf"`, "Cache-Control": "private, no-store",
      "X-Label-Paper": "4 in x 6 in", "X-Label-Source": out.passthrough ? "pdf-unchanged" : out.rotated ? "image-turned" : "image",
    } });
  } catch (e) {
    if (e instanceof UserError) return text(e.message, 400);
    console.error(e);
    return text("That label couldn't be made into a 4 x 6 page. Open the original from the order instead.", 500);
  }
}
