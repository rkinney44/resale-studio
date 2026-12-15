import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { fileUrl } from "@/lib/storage";
import { Card, LinkButton, Notice, PageHeader } from "@/components/ui";
import { aiConfigured, type ReceiptExtract } from "@/server/ai";
import { dollars } from "@/server/accounting";
import { getDocument, isIsoDate, listSuppliers, purchaseOptions } from "@/server/purchases";
import { rereadReceiptAction, verifyReceiptAction } from "../../actions";
import { ReviewReceipt, type ReviewInitial } from "../../_ui/review-receipt";
import { ActionForm, Submit } from "../../../money/_ui/action-form";
import { fmtMoment } from "../../../money/_ui/format";

export const metadata = { title: "Check a receipt" };

type Conf = "high" | "medium" | "low" | null;
const conf = (c: unknown): Conf => (c === "high" || c === "medium" || c === "low" ? c : null);
const amount = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? dollars(v) : "");

/** Turn the stored AI reading into starting values for the form. Anything malformed is simply left blank for her to type. */
function initialFrom(kind: string, ai: ReceiptExtract | undefined): ReviewInitial {
  const init: ReviewInitial = { kind, supplier: "", purchase_date: "", total: "", merchandise: "", shipping: "", tax: "", discount: "", payment_method: "", lines: [], confidence: {} };
  if (!ai) return init;
  const text = (k: "supplier" | "payment_method") => { const f = ai[k]; if (f && typeof f.value === "string" && f.value.trim()) { init[k] = f.value.trim().slice(0, 120); init.confidence[k] = conf(f.confidence); } };
  text("supplier"); text("payment_method");
  if (ai.purchase_date && typeof ai.purchase_date.value === "string" && isIsoDate(ai.purchase_date.value)) { init.purchase_date = ai.purchase_date.value; init.confidence.purchase_date = conf(ai.purchase_date.confidence); }
  for (const [k, f] of [["total", ai.total_cents], ["merchandise", ai.merchandise_cents], ["shipping", ai.shipping_cents], ["tax", ai.tax_cents], ["discount", ai.discount_cents]] as const) {
    const a = amount(f?.value); if (a !== "") { init[k] = a; init.confidence[k] = conf(f?.confidence); }
  }
  if (Array.isArray(ai.lines)) init.lines = ai.lines.slice(0, 100).map((l) => ({
    description: typeof l?.description === "string" ? l.description.slice(0, 200) : "", quantity: typeof l?.quantity === "number" && Number.isInteger(l.quantity) && l.quantity >= 0 ? String(l.quantity) : "",
    price: amount(l?.unit_price_cents), confidence: conf(l?.confidence) }));
  return init;
}

export default async function ReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireFin();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const got = await ctx.db(async (tx) => { const doc = await getDocument(tx, id); return doc ? { doc, suppliers: await listSuppliers(tx), purchases: await purchaseOptions(tx) } : null; });
  if (!got) notFound();
  const { doc, suppliers, purchases } = got;
  const url = await fileUrl(doc.storage_path);
  const write = can(ctx, "finance"); const ai = aiConfigured();
  const isPdf = doc.mime === "application/pdf";
  const extract = doc.extract_status === "extracted" ? doc.extracted?.ai : undefined;

  const viewer = (
    <Card className="lg:sticky lg:top-6">
      {url ? (isPdf ? (
        <object data={url} type="application/pdf" className="h-[70vh] w-full rounded-2xl" aria-label="Receipt PDF">
          <p className="p-4 text-center text-charcoal-soft">The PDF can&apos;t be shown inside this page on this device.</p>
        </object>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt={`Receipt ${doc.filename ?? ""}`} className="max-h-[75vh] w-full rounded-2xl object-contain" />
      )) : <p className="text-charcoal-soft">The file couldn&apos;t be loaded.</p>}
      {url && <a href={url} target="_blank" rel="noreferrer" className="mt-3 flex h-12 items-center justify-center rounded-full border border-taupe-soft font-medium hover:bg-ivory-deep">Open the receipt full size</a>}
      <p className="mt-2 text-center text-xs text-taupe-deep">{doc.filename ?? "Receipt"} · added {fmtMoment(doc.created_at)}. The original file is kept untouched.</p>
    </Card>
  );

  return (
    <div>
      <PageHeader title="Check this receipt" subtitle="The receipt on one side, the details on the other" back="/purchases/receipts" />
      {doc.duplicate_of ? (
        <Notice tone="amber" title="This is a copy of a receipt you already uploaded">It can&apos;t become a second purchase. <Link className="font-medium underline" href={`/purchases/receipts/${doc.duplicate_of}`}>Go to the original</Link>.</Notice>
      ) : doc.lot_id ? (
        <div className="grid gap-4 lg:grid-cols-2">{viewer}
          <div><Notice tone="sage" title="Checked and attached">This receipt belongs to purchase {doc.lot_code}{doc.verified_at ? `, confirmed ${fmtMoment(doc.verified_at)}` : ""}.</Notice>
            <div className="mt-3"><LinkButton href={`/purchases/${doc.lot_id}`} className="w-full">Open the purchase</LinkButton></div></div>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {viewer}
          <div>
            {!ai && <div className="mb-4"><Notice tone="blush" title="AI help isn't set up">Type the details from the receipt. Everything else works the same.</Notice></div>}
            {ai && doc.extract_status !== "extracted" && (
              <div className="mb-4"><Notice tone="amber" title={doc.extract_status === "failed" ? "The receipt couldn't be read automatically" : "This receipt hasn't been read yet"}>You can type the details yourself, or try again.</Notice>
                {write && <ActionForm action={rereadReceiptAction.bind(null, id)} className="mt-2"><Submit variant="secondary" pendingText="Reading…">Try reading it again</Submit></ActionForm>}</div>
            )}
            {write ? (
              <ReviewReceipt key={`${doc.extract_status}:${doc.extracted?.model ?? ""}`} action={verifyReceiptAction.bind(null, id)} initial={initialFrom(doc.kind, extract)} suppliers={suppliers.map((s) => s.name)}
                purchases={purchases.map((p) => ({ id: p.id, label: p.label }))} hasAi={!!extract} />
            ) : <Notice tone="blush">This receipt is waiting for the owner to check it.</Notice>}
          </div>
        </div>
      )}
    </div>
  );
}
