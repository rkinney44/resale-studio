"use client";
import Link from "next/link";
import { useState } from "react";
import { Field, Input, Notice, Textarea } from "@/components/ui";
import { cn } from "@/lib/cn";
import { fmtCents, parseCents } from "@/lib/money";
import type { Result } from "@/lib/action";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import type { DupWarning } from "../actions";

export type PurchaseValues = {
  supplier: string; purchase_date: string; cost_basis: "verified" | "estimated" | "unknown";
  merchandise: string; shipping: string; tax: string; discount: string; qty: string; payment_method: string;
  return_eligible: boolean; return_deadline: string; notes: string;
};

const BASIS = [
  { key: "verified", title: "I know what I paid", sub: "From a receipt or my records" },
  { key: "estimated", title: "This is my best guess", sub: "Close enough for now, marked as an estimate" },
  { key: "unknown", title: "I don't know what I paid", sub: "That's okay. It stays Unknown, never $0" },
] as const;

export function CostBasisPicker({ value, onChange }: { value: string; onChange: (v: PurchaseValues["cost_basis"]) => void }) {
  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-medium text-charcoal-soft">What did it cost?</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {BASIS.map((b) => (
          <label key={b.key} className={cn("flex min-h-14 cursor-pointer items-start gap-3 rounded-2xl border p-3 transition", value === b.key ? "border-charcoal bg-blush-soft" : "border-taupe-soft bg-paper hover:border-taupe")}>
            <input type="radio" name="cost_basis" value={b.key} checked={value === b.key} onChange={() => onChange(b.key)} className="mt-1 h-4 w-4 accent-[#33302d]" />
            <span><span className="block font-medium">{b.title}</span><span className="block text-sm text-charcoal-soft">{b.sub}</span></span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Live "does it add up" line while typing. Uses the same cents parser as the server; the server still has the final say. */
export function useTotal(v: { merchandise: string; shipping: string; tax: string; discount: string }) {
  const m = parseCents(v.merchandise), s = parseCents(v.shipping) ?? 0, t = parseCents(v.tax) ?? 0, d = parseCents(v.discount) ?? 0;
  return m === null ? null : m + s + t - d;
}

export function PurchaseForm({ action, suppliers, initial, submitLabel, askReason = false }: {
  action: (fd: FormData) => Promise<Result<DupWarning>>; suppliers: string[]; initial: PurchaseValues; submitLabel: string; /** editing an existing purchase: ask why, for the change history */ askReason?: boolean;
}) {
  const [v, setV] = useState(initial);
  const [dups, setDups] = useState<DupWarning["duplicates"]>([]);
  const set = <K extends keyof PurchaseValues>(k: K, val: PurchaseValues[K]) => { setV((p) => ({ ...p, [k]: val })); setDups([]); };
  const total = useTotal(v);
  const unknown = v.cost_basis === "unknown";
  return (
    <ActionForm action={action} className="space-y-4" onResult={(r) => { if (r.ok) setDups(r.data.duplicates ?? []); }}>
      <Field label="Where did you buy it?" hint="Start typing. A new supplier is added automatically.">
        <Input name="supplier" list="supplier-list" value={v.supplier} onChange={(e) => set("supplier", e.target.value)} placeholder="Nordstrom Rack, estate sale, a friend…" autoComplete="off" />
        <datalist id="supplier-list">{suppliers.map((s) => <option key={s} value={s} />)}</datalist>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Date bought"><Input type="date" name="purchase_date" value={v.purchase_date} onChange={(e) => set("purchase_date", e.target.value)} /></Field>
        <Field label="How many items" hint="A rough count is fine"><Input name="qty" inputMode="numeric" value={v.qty} onChange={(e) => set("qty", e.target.value)} /></Field>
      </div>

      <CostBasisPicker value={v.cost_basis} onChange={(b) => set("cost_basis", b)} />

      {unknown ? (
        <Notice tone="blush">No problem. This purchase and its items will show the cost as <em>Unknown</em>. Nothing is counted as $0, and you can fill it in whenever you find out.</Notice>
      ) : (
        <div className="rounded-2xl border border-taupe-soft bg-paper p-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Items" hint="Before shipping and tax"><Input name="merchandise" inputMode="decimal" placeholder="0.00" value={v.merchandise} onChange={(e) => set("merchandise", e.target.value)} /></Field>
            <Field label="Shipping"><Input name="shipping" inputMode="decimal" placeholder="0.00" value={v.shipping} onChange={(e) => set("shipping", e.target.value)} /></Field>
            <Field label="Tax"><Input name="tax" inputMode="decimal" placeholder="0.00" value={v.tax} onChange={(e) => set("tax", e.target.value)} /></Field>
            <Field label="Discounts" hint="Coupons, rewards"><Input name="discount" inputMode="decimal" placeholder="0.00" value={v.discount} onChange={(e) => set("discount", e.target.value)} /></Field>
          </div>
          <div className="mt-3 flex items-baseline justify-between border-t border-taupe-soft pt-3" aria-live="polite">
            <span className="text-sm text-charcoal-soft">Total paid{v.cost_basis === "estimated" ? " (best guess)" : ""}</span>
            <span className="font-display text-2xl tabular-nums">{total === null ? <span className="text-base italic text-taupe-deep">Enter the items amount</span> : total < 0 ? <span className="text-base text-rose">Discount is too large</span> : fmtCents(total)}</span>
          </div>
        </div>
      )}

      <Field label="Paid with" hint="Optional"><Input name="payment_method" list="pay-list" value={v.payment_method} onChange={(e) => set("payment_method", e.target.value)} placeholder="Business card, cash…" />
        <datalist id="pay-list">{["Business card", "Personal card", "Cash", "PayPal", "Venmo", "Check"].map((s) => <option key={s} value={s} />)}</datalist>
      </Field>

      <div className="rounded-2xl border border-taupe-soft bg-paper p-3">
        <label className="flex min-h-11 cursor-pointer items-center gap-3">
          <input type="checkbox" name="return_eligible" checked={v.return_eligible} onChange={(e) => set("return_eligible", e.target.checked)} className="h-5 w-5 accent-[#33302d]" />
          <span>These can be returned</span>
        </label>
        {v.return_eligible && <Field label="Return by" className="mt-2"><Input type="date" name="return_deadline" value={v.return_deadline} onChange={(e) => set("return_deadline", e.target.value)} /></Field>}
      </div>

      <Field label="Notes" hint="Optional"><Textarea name="notes" value={v.notes} onChange={(e) => set("notes", e.target.value)} /></Field>

      {dups.length > 0 && (
        <div role="alert">
          <Notice tone="amber" title="This looks like a purchase you already recorded">
            <p>Same supplier, date and total as:</p>
            <ul className="mt-1 space-y-1">{dups.map((d) => <li key={d.id}><Link className="font-medium underline" href={`/purchases/${d.id}`}>{d.lot_code} · {d.supplier_name} · {d.purchase_date} · {fmtCents(Number(d.total_landed_cents))}</Link></li>)}</ul>
            <p className="mt-2">If it really is a separate purchase, save it anyway.</p>
          </Notice>
          <input type="hidden" name="confirm_duplicate" value="1" />
        </div>
      )}
      {askReason && (
        <label className="block text-sm font-medium">Why are you changing this purchase?
          <input name="reason" required minLength={2} maxLength={500} className="mt-1 block h-12 w-full rounded-2xl border border-taupe-soft bg-paper px-3 font-normal" placeholder="For example: found the receipt, shipping was wrong" />
          <span className="mt-1 block text-xs font-normal text-taupe-deep">A few words. Kept with the change history, next to the before and after amounts.</span>
        </label>
      )}
      <Submit size="lg" className="w-full">{dups.length ? "It's a separate purchase. Save anyway" : submitLabel}</Submit>
    </ActionForm>
  );
}
