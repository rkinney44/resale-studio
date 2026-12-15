import { getCtx, type Ctx } from "@/lib/auth";
import { UserError } from "@/server/core";
import { FORMATS, getLabelSettings, isFormat, isSymbology, renderLabels, type Label, type LabelFormat } from "@/server/labels";

function plain(message: string, status: number) {
  return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

/** Turn a failure into a short plain message. The PDF opens in its own tab, so this is what she would read there. */
export function failure(e: unknown) {
  if (e instanceof UserError) return plain(`${e.message}\n\nGo back to the Labels page to try again.`, 400);
  if ((e as { code?: string })?.code === "42501") return plain("Your account isn't allowed to do that.", 403);
  console.error(e);
  return plain("Something went wrong making those labels. Nothing was changed. Please go back and try again.", 500);
}

export async function signedIn(): Promise<Ctx | Response> {
  const ctx = await getCtx();
  return ctx ?? plain("Please sign in to print labels.", 401);
}

/**
 * Shared body of every label PDF link: check sign-in, read the label size and barcode style from the link
 * (or the saved default), load the labels as the signed-in user, and send the PDF to open in the browser.
 */
export async function servePdf(req: Request, filename: string, allowed: LabelFormat[], load: (ctx: Ctx, url: URL) => Promise<Label[]>) {
  const ctx = await signedIn();
  if (ctx instanceof Response) return ctx;
  try {
    const url = new URL(req.url);
    const saved = await ctx.db((tx) => getLabelSettings(tx));
    const asked = url.searchParams.get("format");
    let format: LabelFormat = isFormat(asked) ? asked : saved.format;
    if (!allowed.includes(format)) format = allowed[0];
    const sym = url.searchParams.get("symbology");
    const symbology = isSymbology(sym) ? sym : saved.symbology;
    const labels = await load(ctx, url);
    const out = await renderLabels(labels, { format, symbology });
    return new Response(Buffer.from(out.pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${filename}-${format}.pdf"`,
        "Cache-Control": "private, no-store",
        "X-Label-Count": String(out.labels), "X-Label-Paper": FORMATS[format].paper,
      },
    });
  } catch (e) { return failure(e); }
}
