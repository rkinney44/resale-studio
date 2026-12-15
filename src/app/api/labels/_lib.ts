import { getCtx, type Ctx } from "@/lib/auth";
import { UserError } from "@/server/core";
import { FORMATS, MAX_LABELS, getLabelSettings, isFormat, isSymbology, partsFor, renderLabels, type Label, type LabelFormat, type Symbology } from "@/server/labels";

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

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** A run too big for one file: a small page of "Part 1 of 4" links, each a PDF of at most 500 labels. */
function partsPage(url: URL, total: number) {
  const parts = partsFor(total);
  const links = parts.map((p) => {
    const q = new URLSearchParams(url.searchParams); q.set("part", String(p.part));
    return `<li><a href="${esc(`${url.pathname}?${q}`)}">Part ${p.part} of ${p.of}</a><span>labels ${(p.from + 1).toLocaleString("en-US")} to ${p.to.toLocaleString("en-US")}</span></li>`;
  }).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Labels in ${parts.length} parts</title>
<style>body{font:17px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#faf7f2;color:#2f2b28}main{max-width:32rem;margin:0 auto}h1{font-size:1.5rem;margin:0 0 .5rem}ul{list-style:none;padding:0;margin:1.25rem 0}li{margin:.6rem 0}a{display:flex;align-items:center;justify-content:center;min-height:56px;border-radius:16px;background:#2f2b28;color:#faf7f2;font-weight:600;text-decoration:none}li span{display:block;text-align:center;font-size:.9rem;color:#6b635c;margin-top:.2rem}</style>
</head><body><main><h1>${total.toLocaleString("en-US")} labels, in ${parts.length} parts</h1>
<p>That is more than fits in one file, so it is split into parts of up to 500. Open and print each part in turn. Wait for one part to finish printing before starting the next.</p>
<ul>${links}</ul><p>Paper size and scale are the same for every part: the label size you chose, at 100%.</p></main></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "X-Label-Count": String(total), "X-Label-Parts": String(parts.length) } });
}

export async function pdfResponse(labels: Label[], opts: { format: LabelFormat; symbology: Symbology }, filename: string, extra: Record<string, string> = {}) {
  const out = await renderLabels(labels, opts);
  return new Response(Buffer.from(out.pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${filename}-${opts.format}.pdf"`,
      "Cache-Control": "private, no-store",
      "X-Label-Count": String(out.labels), "X-Label-Paper": FORMATS[opts.format].paper, ...extra,
    },
  });
}

/**
 * Shared body of every label PDF link: check sign-in, read the label size and barcode style from the link
 * (or the saved default), load the labels as the signed-in user, and send the PDF to open in the browser.
 * Up to 1,000 labels come as one file, as before. More than that comes as a page of part links; ?part=N is one part of 500.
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
    let labels = await load(ctx, url);
    const partRaw = url.searchParams.get("part");
    if (partRaw === null && labels.length > MAX_LABELS) return partsPage(url, labels.length);
    const extra: Record<string, string> = {};
    if (partRaw !== null) {
      const parts = partsFor(labels.length), p = parts[Number(partRaw) - 1];
      if (!p || !Number.isInteger(Number(partRaw))) throw new UserError(`These labels come in ${parts.length} ${parts.length === 1 ? "part" : "parts"}. Go back and pick one of them.`);
      labels = labels.slice(p.from, p.to); filename = `${filename}-part-${p.part}-of-${p.of}`;
      extra["X-Label-Part"] = `${p.part}/${p.of}`;
    }
    return await pdfResponse(labels, { format, symbology }, filename, extra);
  } catch (e) { return failure(e); }
}
