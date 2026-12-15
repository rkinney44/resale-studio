"use client";
import Link from "next/link";
import { useState } from "react";
import { Badge, Button, Field, Input, Notice, Select } from "@/components/ui";
import { fmtCents, parseCents } from "@/lib/money";
import type { Result } from "@/lib/action";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import { CostBasisPicker } from "./purchase-form";
import type { VerifyState } from "../actions";

type Conf = "high" | "medium" | "low" | null;
export type ReviewInitial = {
  kind: string; supplier: string; purchase_date: string; total: string; merchandise: string; shipping: string; tax: string; discount: string; payment_method: string;
  lines: { description: string; quantity: string; price: string; confidence: Conf }[];
  confidence: Partial<Record<"supplier" | "purchase_date" | "total" | "merchandise" | "shipping" | "tax" | "discount" | "payment_method", Conf>>;
};

const CONF: Record<string, { label: string; tone: "sage" | "amber" | "rose" }> = {
  high: { label: "AI is fairly sure", tone: "sage" }, medium: { label: "AI is unsure. Please check", tone: "amber" }, low: { label: "AI is guessing. Please check", tone: "rose" },
};
function Suggested({ c, touched }: { c: Conf | undefined; touched: boolean }) {
  if (!c) return null;
  if (touched) return <Badge tone="neutral">Changed by you</Badge>;
  return <Badge tone={CONF[c].tone}>Suggestion · {CONF[c].label}</Badge>;
}

export function ReviewReceipt({ action, initial, suppliers, purchases, hasAi }: {
  action: (fd: FormData) => Promise<Result<VerifyState>>; initial: ReviewInitial; suppliers: string[]; purchases: { id: string; label: string }[]; hasAi: boolean;
}) {
  const [v, setV] = useState({ supplier: initial.supplier, purchase_date: initial.purchase_date, total: initial.total, merchandise: initial.merchandise, shipping: initial.shipping, tax: initial.tax, discount: initial.discount, payment_method: initial.payment_method });
  const [basis, setBasis] = useState<"verified" | "estimated" | "unknown">("verified");
  const [lines, setLines] = useState(initial.lines.length ? initial.lines : []);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [matches, setMatches] = useState<NonNullable<VerifyState["matches"]>>([]);
  const set = (k: keyof typeof v, val: string) => { setV((p) => ({ ...p, [k]: val })); setTouched((t) => ({ ...t, [k]: true })); setMatches([]); };
  const setLine = (i: number, k: "description" | "quantity" | "price", val: string) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, [k]: val, confidence: null } : l)));

  const ship = parseCents(v.shipping) ?? 0, tax = parseCents(v.tax) ?? 0, disc = parseCents(v.discount) ?? 0;
  const merch = parseCents(v.merchandise), total = parseCents(v.total);
  const computed = merch !== null ? merch + ship + tax - disc : null;
  const derivedMerch = merch === null && total !== null ? total - ship - tax + disc : null;
  const mismatch = computed !== null && total !== null && computed !== total;
  const lineSum = lines.reduce((s, l) => { const q = l.quantity.trim() === "" ? 1 : Number(l.quantity), p = parseCents(l.price); return p === null || !Number.isFinite(q) ? s : s + Math.round(q) * p; }, 0);
  const label = (k: keyof ReviewInitial["confidence"], text: string) => <span className="flex flex-wrap items-center gap-2">{text}<Suggested c={initial.confidence[k]} touched={!!touched[k]} /></span>;

  return (
    <ActionForm action={action} className="space-y-4" onResult={(r) => { if (r.ok) setMatches(r.data.matches ?? []); }}>
      {hasAi && <Notice tone="blush" title="These are AI suggestions, not facts">Compare each one with the receipt and fix anything that&apos;s off. Nothing is saved as a purchase until you confirm at the bottom.</Notice>}
      <Field label="What is it?"><Select name="kind" defaultValue={initial.kind}><option value="receipt">Receipt</option><option value="invoice">Supplier invoice</option><option value="order_confirmation">Order confirmation</option></Select></Field>
      <label className="block"><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{label("supplier", "Supplier")}</span>
        <Input name="supplier" list="rv-suppliers" value={v.supplier} onChange={(e) => set("supplier", e.target.value)} autoComplete="off" />
        <datalist id="rv-suppliers">{suppliers.map((s) => <option key={s} value={s} />)}</datalist></label>
      <label className="block"><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{label("purchase_date", "Date on the receipt")}</span>
        <Input type="date" name="purchase_date" value={v.purchase_date} onChange={(e) => set("purchase_date", e.target.value)} /></label>

      <CostBasisPicker value={basis} onChange={setBasis} />

      {basis !== "unknown" && (
        <div className="rounded-2xl border border-taupe-soft bg-paper p-3">
          <div className="grid grid-cols-2 gap-3">
            {([["total", "Total paid"], ["merchandise", "Items"], ["shipping", "Shipping"], ["tax", "Tax"], ["discount", "Discounts"]] as const).map(([k, text]) => (
              <label key={k} className={k === "total" ? "col-span-2 block" : "block"}><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{label(k, text)}</span>
                <Input name={k} inputMode="decimal" placeholder={k === "merchandise" && derivedMerch !== null && derivedMerch >= 0 ? `${fmtCents(derivedMerch)} (worked out)` : "0.00"} value={v[k]} onChange={(e) => set(k, e.target.value)} /></label>
            ))}
          </div>
          <div className="mt-3 border-t border-taupe-soft pt-3 text-sm" aria-live="polite">
            {mismatch ? <span className="font-medium text-rose">Items + shipping + tax - discounts comes to {fmtCents(computed)}, but the total says {fmtCents(total)}. Off by {fmtCents(Math.abs((total as number) - (computed as number)))}. Fix one of them, or clear &quot;Items&quot; to have it worked out from the total.</span>
              : computed !== null || derivedMerch !== null ? <span className="text-sage-deep">✓ Adds up: items {fmtCents(merch ?? derivedMerch)} + shipping {fmtCents(ship)} + tax {fmtCents(tax)} - discounts {fmtCents(disc)} = {fmtCents(computed ?? total)}</span>
              : <span className="text-charcoal-soft">Enter the total paid. If you leave &quot;Items&quot; empty it is worked out from the total.</span>}
          </div>
        </div>
      )}
      <label className="block"><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{label("payment_method", "Paid with (optional)")}</span>
        <Input name="payment_method" value={v.payment_method} onChange={(e) => set("payment_method", e.target.value)} /></label>

      <fieldset className="rounded-2xl border border-taupe-soft bg-paper p-3">
        <legend className="px-1 text-sm font-medium text-charcoal-soft">What was on it (optional)</legend>
        <input type="hidden" name="line_count" value={lines.length} />
        {lines.length === 0 && <p className="text-sm text-charcoal-soft">List the lines if it helps you later. You can skip this.</p>}
        <ul className="space-y-3">
          {lines.map((l, i) => (
            <li key={i} className="border-b border-taupe-soft/60 pb-3 last:border-0">
              <div className="mb-1 flex items-center justify-between gap-2">{l.confidence ? <Badge tone={CONF[l.confidence].tone}>Suggestion · {CONF[l.confidence].label}</Badge> : <span />}
                <button type="button" className="min-h-11 px-2 text-sm text-charcoal-soft underline" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>Remove</button></div>
              <Input name={`line_desc_${i}`} aria-label={`Line ${i + 1} description`} placeholder="Description" value={l.description} onChange={(e) => setLine(i, "description", e.target.value)} />
              <div className="mt-2 grid grid-cols-2 gap-2">
                <Input name={`line_qty_${i}`} aria-label={`Line ${i + 1} quantity`} inputMode="numeric" placeholder="Qty" value={l.quantity} onChange={(e) => setLine(i, "quantity", e.target.value)} />
                <Input name={`line_price_${i}`} aria-label={`Line ${i + 1} price each`} inputMode="decimal" placeholder="Price each" value={l.price} onChange={(e) => setLine(i, "price", e.target.value)} />
              </div>
            </li>
          ))}
        </ul>
        <div className="mt-2 flex items-center justify-between gap-3">
          <Button type="button" variant="secondary" size="sm" onClick={() => setLines((ls) => [...ls, { description: "", quantity: "", price: "", confidence: null }])}>Add a line</Button>
          {lines.length > 0 && <span className="text-sm text-charcoal-soft">Lines come to {fmtCents(lineSum)}</span>}
        </div>
        <Field label="How many items in total (optional)" className="mt-3" hint="Left empty, the line quantities are added up."><Input name="qty" inputMode="numeric" /></Field>
      </fieldset>

      {matches.length > 0 && (
        <div role="alert" className="space-y-2">
          <Notice tone="amber" title="This might be a purchase you've already recorded">
            Same supplier, date and total. Take a look, then tell me which it is.
          </Notice>
          {matches.map((m) => (
            <div key={m.id} className="rounded-2xl border border-taupe-soft bg-paper p-3">
              <Link className="font-medium underline" href={`/purchases/${m.id}`} target="_blank">{m.lot_code} · {m.supplier_name} · {m.purchase_date} · {fmtCents(Number(m.total_landed_cents))}</Link>
              <Submit name="intent" value={`same:${m.id}`} variant="secondary" className="mt-2 w-full">It&apos;s this purchase. Attach the receipt to it</Submit>
            </div>
          ))}
          <Submit name="intent" value="new" variant="secondary" className="w-full">It&apos;s a different purchase. Create it anyway</Submit>
        </div>
      )}

      <label className="flex min-h-12 cursor-pointer items-start gap-3 rounded-2xl border border-taupe-soft bg-paper p-3">
        <input type="checkbox" name="checked" className="mt-0.5 h-5 w-5 accent-[#33302d]" />
        <span>I&apos;ve checked these details against the receipt.</span>
      </label>
      <Submit name="intent" value="verify" size="lg" className="w-full" disabled={mismatch}>Create the purchase</Submit>

      <details className="rounded-2xl border border-taupe-soft bg-paper p-3">
        <summary className="flex min-h-11 cursor-pointer items-center font-medium">Other options</summary>
        <div className="mt-2 space-y-3">
          {purchases.length > 0 && (
            <div>
              <Field label="This receipt belongs to a purchase I already recorded"><Select name="attach_to" defaultValue=""><option value="">Choose a purchase…</option>{purchases.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</Select></Field>
              <Submit name="intent" value="attach" variant="secondary" className="mt-2 w-full">Attach to that purchase</Submit>
            </div>
          )}
          <Submit name="intent" value="discard" variant="ghost" confirm="Remove this receipt? It hasn't been turned into a purchase.">Remove this receipt</Submit>
        </div>
      </details>
    </ActionForm>
  );
}
