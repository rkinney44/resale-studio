"use client";
import Link from "next/link";
import { useState } from "react";
import { Badge, Field, Input, Notice, Select, Textarea } from "@/components/ui";
import { cn } from "@/lib/cn";
import { fmtCents, parseCents } from "@/lib/money";
import type { Result } from "@/lib/action";
import { newKey } from "@/lib/offline";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import { CostBasisPicker } from "../../purchases/_ui/purchase-form";
import type { SaveResult } from "@/server/inbox";

type Conf = "high" | "medium" | "low";
type RecordKind = "purchase" | "expense" | "sale" | "refund" | "payout" | "owner_money" | "tax_payment";
export type EntryValues = {
  date: string; counterparty: string; total: string; merchandise: string; shipping: string; tax: string; fees: string; discount: string; fees_printed: boolean;
  order_number: string; item_number: string; item_title: string; payment_method: string; direction: string; category: string; channel_id: string;
  cost_basis: "verified" | "estimated" | "unknown"; restock: boolean; already_sent: boolean; note: string; period_note: string;
  lines: { description: string; quantity: string; price: string }[];
};
export type EntryView = { id: string; seq: number; kind: string; source: "ai" | "sniff" | "manual"; values: EntryValues; confidence: Partial<Record<string, Conf>> };

const KINDS: { key: RecordKind; label: string }[] = [
  { key: "purchase", label: "A purchase of stock (a haul)" }, { key: "expense", label: "A business expense" }, { key: "sale", label: "A sale" },
  { key: "refund", label: "A refund to a buyer" }, { key: "payout", label: "A payout from a marketplace" }, { key: "owner_money", label: "My own money in or out" },
  { key: "tax_payment", label: "A sales tax payment" },
];
const CONF: Record<Conf, { label: string; tone: "sage" | "amber" | "rose" }> = {
  high: { label: "AI: fairly sure", tone: "sage" }, medium: { label: "AI: unsure, check", tone: "amber" }, low: { label: "AI: guessing, check", tone: "rose" },
};
// which form field carries which stored field, for the confidence badges
const FIELD_OF: Record<string, string> = { total: "total_cents", merchandise: "merchandise_cents", shipping: "shipping_cents", tax: "tax_cents", fees: "fees_cents", discount: "discount_cents" };

export function EntryForm({ entry, save, reject, categories, channels, readOnly }: {
  entry: EntryView;
  save: (fd: FormData) => Promise<Result<SaveResult>>;
  reject: (fd: FormData) => Promise<Result<{ message: string }>>;
  categories: { key: string; label: string }[]; channels: { id: string; name: string }[]; readOnly: boolean;
}) {
  const [kind, setKind] = useState<string>(entry.kind);
  const [v, setV] = useState<EntryValues>(entry.values);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [matches, setMatches] = useState<{ id: string; label: string; href: string }[]>([]);
  const [idem, setIdem] = useState(() => newKey());
  const [saved, setSaved] = useState<Extract<SaveResult, { status: "saved" }> | null>(null);
  const set = <K extends keyof EntryValues>(k: K, val: EntryValues[K]) => { setV((p) => ({ ...p, [k]: val })); setTouched((t) => ({ ...t, [k]: true })); setMatches([]); };
  const ai = entry.source === "ai";

  const label = (k: string, text: string) => {
    const c = entry.confidence[FIELD_OF[k] ?? k];
    return <span className="flex flex-wrap items-center gap-2">{text}{ai && c && (touched[k] ? <Badge tone="neutral">Changed by you</Badge> : <Badge tone={CONF[c].tone}>{CONF[c].label}</Badge>)}</span>;
  };
  const text = (k: keyof EntryValues, t: string, o: { type?: string; placeholder?: string; full?: boolean; list?: string } = {}) => (
    <label className={cn("block", o.full && "col-span-2")}><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{label(k, t)}</span>
      <Input name={k} type={o.type ?? "text"} list={o.list} placeholder={o.placeholder} value={v[k] as string} onChange={(e) => set(k, e.target.value as never)} autoComplete="off" /></label>
  );
  const amount = (k: "total" | "merchandise" | "shipping" | "tax" | "fees" | "discount", t: string, full = false) => (
    <label className={cn("block", full && "col-span-2")}><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{label(k, t)}</span>
      <Input name={k} inputMode="decimal" placeholder="Not known" value={v[k]} onChange={(e) => set(k, e.target.value)} /></label>
  );
  const check = (k: "fees_printed" | "restock" | "already_sent", t: string, hint?: string) => (
    <label className="flex min-h-12 cursor-pointer items-start gap-3 rounded-2xl border border-taupe-soft bg-paper p-3">
      <input type="checkbox" name={k} checked={v[k]} onChange={(e) => set(k, e.target.checked)} className="mt-1 h-5 w-5 shrink-0 accent-[#33302d]" />
      <span><span className="block font-medium">{t}</span>{hint && <span className="block text-sm text-charcoal-soft">{hint}</span>}</span>
    </label>
  );
  const channel = (t: string) => (
    <Field label={t}><Select name="channel_id" value={v.channel_id} onChange={(e) => set("channel_id", e.target.value)}>
      <option value="">Not sure, or none</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
  );
  const note = <Field label="Note (optional)"><Textarea name="note" rows={2} value={v.note} onChange={(e) => set("note", e.target.value)} /></Field>;

  // purchase arithmetic, same rule as the receipt screen: items + shipping + tax - discounts = total
  const ship = parseCents(v.shipping) ?? 0, tax = parseCents(v.tax) ?? 0, disc = parseCents(v.discount) ?? 0;
  const merch = parseCents(v.merchandise), total = parseCents(v.total);
  const computed = merch !== null ? merch + ship + tax - disc : null;
  const mismatch = kind === "purchase" && v.cost_basis !== "unknown" && computed !== null && total !== null && computed !== total;

  if (saved) {
    return (
      <div className="animate-pop rounded-2xl border border-sage bg-sage-soft/60 p-3">
        <p className="font-medium">Saved</p>
        <p className="mt-0.5 text-sm"><Link className="underline" href={saved.href}>{saved.label}</Link></p>
      </div>
    );
  }

  return (
    <ActionForm action={save} className="space-y-3" onResult={(r) => {
      if (!r.ok) { setIdem(newKey()); return; }
      if (r.data.status === "probable_duplicate") { setMatches(r.data.matches); setIdem(newKey()); } else setSaved(r.data);
    }}>
      <input type="hidden" name="idem" value={idem} />
      {ai && <div className="flex flex-wrap items-center gap-2"><Badge tone="amber">AI suggestion, please check</Badge><span className="text-sm text-charcoal-soft">Compare each value with the file.</span></div>}
      <Field label="What is this?">
        <Select name="kind" value={kind} onChange={(e) => { setKind(e.target.value); setMatches([]); }} disabled={readOnly}>
          {kind === "unknown" && <option value="unknown">Choose one…</option>}
          {KINDS.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
        </Select>
      </Field>
      {readOnly && <input type="hidden" name="kind" value={kind} />}

      {kind === "unknown" && <p className="text-sm text-charcoal-soft">Pick what this file shows and the right boxes appear. If it isn&apos;t money for the business, tap &ldquo;Not this&rdquo;.</p>}

      {kind === "purchase" && <>
        {text("counterparty", "Bought from")}
        {text("date", "Date bought", { type: "date" })}
        <CostBasisPicker value={v.cost_basis} onChange={(b) => set("cost_basis", b)} />
        {v.cost_basis !== "unknown" ? (
          <div className="rounded-2xl border border-taupe-soft bg-paper p-3">
            <div className="grid grid-cols-2 gap-3">{amount("total", "Total paid", true)}{amount("merchandise", "Items")}{amount("shipping", "Shipping")}{amount("tax", "Tax")}{amount("discount", "Discounts")}</div>
            <p className={cn("mt-3 border-t border-taupe-soft pt-3 text-sm", mismatch ? "font-medium text-rose" : "text-charcoal-soft")} aria-live="polite">
              {mismatch ? `Items plus shipping plus tax, minus discounts, comes to ${fmtCents(computed)}, but the total says ${fmtCents(total)}. Fix one of them, or clear "Items" to have it worked out from the total.`
                : "Leave \"Items\" empty to have it worked out from the total."}
            </p>
          </div>
        ) : <p className="rounded-2xl bg-ivory-deep p-3 text-sm">The cost stays unknown (not $0). You can fill it in later on the purchase.</p>}
        {text("payment_method", "Paid with (optional)")}
        {v.lines.length > 0 && (
          <fieldset className="rounded-2xl border border-taupe-soft bg-paper p-3">
            <legend className="px-1 text-sm font-medium text-charcoal-soft">What was on it</legend>
            <input type="hidden" name="line_count" value={v.lines.length} />
            <div className="mb-1 grid grid-cols-[1fr_4rem_6rem] gap-2 px-1 text-xs uppercase tracking-wide text-taupe-deep" aria-hidden><span>What</span><span>How many</span><span>Each</span></div>
            <ul className="space-y-2">{v.lines.map((l, i) => (
              <li key={i} className="grid grid-cols-[1fr_4rem_6rem] gap-2">
                <Input aria-label={`Line ${i + 1} description`} name={`line_desc_${i}`} value={l.description} onChange={(e) => set("lines", v.lines.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} />
                <Input aria-label={`Line ${i + 1} quantity`} name={`line_qty_${i}`} inputMode="numeric" value={l.quantity} placeholder="Qty" onChange={(e) => set("lines", v.lines.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))} />
                <Input aria-label={`Line ${i + 1} price`} name={`line_price_${i}`} inputMode="decimal" value={l.price} placeholder="Price" onChange={(e) => set("lines", v.lines.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))} />
              </li>))}</ul>
          </fieldset>
        )}
      </>}

      {kind === "expense" && <>
        {text("counterparty", "Paid to")}
        <div className="grid grid-cols-2 gap-3">{text("date", "Date paid", { type: "date" })}{amount("total", "Amount")}</div>
        <Field label="What kind of expense?"><Select name="category" value={v.category} onChange={(e) => set("category", e.target.value)} required>
          <option value="">Choose one…</option>{categories.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</Select></Field>
        {note}
      </>}

      {kind === "sale" && <>
        <div className="grid grid-cols-2 gap-3">{text("item_number", "Item number", { placeholder: "ITM-000123" })}{text("date", "Date sold", { type: "date" })}</div>
        {text("item_title", "What sold (title)")}
        {channel("Where it sold")}
        <div className="grid grid-cols-2 gap-3">{amount("merchandise", "Sale price")}{amount("shipping", "Shipping the buyer paid")}{amount("tax", "Sales tax collected")}{amount("discount", "Discount you gave")}{amount("fees", "Fees", true)}</div>
        {v.fees.trim() !== "" && check("fees_printed", "These fees are printed on the document", "Leave this off and the fees are worked out from your fee settings and marked as an estimate.")}
        {text("order_number", "Order number")}
        {check("already_sent", "Already shipped or handed over", "Leave this off and it goes into the packing list.")}
        <p className="text-sm text-charcoal-soft">The app looks for the item by its number or exact title. One match: it is marked sold. Several identical ones: you scan the one you send at packing. None: it goes to Needs Review, nothing is guessed.</p>
      </>}

      {kind === "refund" && <>
        <div className="grid grid-cols-2 gap-3">{text("date", "Date refunded", { type: "date" })}{amount("total", "Amount refunded")}</div>
        {text("order_number", "Order number")}
        {check("restock", "The item came back and goes back on the shelf", "Only for a full refund where you have the item back.")}
        {note}
        <p className="text-sm text-charcoal-soft">The app finds the sale by order number, then by amount and date. If it can&apos;t tell which sale, it goes to Needs Review instead of guessing.</p>
      </>}

      {kind === "payout" && <>
        {channel("From which marketplace")}
        <div className="grid grid-cols-2 gap-3">{text("date", "Date it arrived", { type: "date" })}{amount("total", "Amount")}</div>
        {text("order_number", "Reference (optional)")}
        {note}
      </>}

      {kind === "owner_money" && <>
        <fieldset><legend className="mb-1.5 text-sm font-medium text-charcoal-soft">{label("direction", "Which way?")}</legend>
          <div className="grid grid-cols-2 gap-2">{[["in", "I put money in"], ["out", "I took money out"]].map(([k, t]) => (
            <label key={k} className={cn("flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl border p-3", v.direction === k ? "border-charcoal bg-blush-soft" : "border-taupe-soft bg-paper")}>
              <input type="radio" name="direction" value={k} checked={v.direction === k} onChange={() => set("direction", k)} className="h-4 w-4 accent-[#33302d]" />{t}</label>))}</div></fieldset>
        <div className="grid grid-cols-2 gap-3">{text("date", "Date", { type: "date" })}{amount("total", "Amount")}</div>
        {note}
      </>}

      {kind === "tax_payment" && <>
        <div className="grid grid-cols-2 gap-3">{text("date", "Date paid", { type: "date" })}{amount("total", "Amount")}</div>
        {text("period_note", "Which months it covered (optional)")}
        {note}
      </>}

      {/* values for kinds not on screen still travel, so switching back and forth loses nothing typed */}
      {Object.entries(v).filter(([k]) => !shown(kind).has(k) && k !== "lines").map(([k, val]) => typeof val === "boolean" ? (val ? <input key={k} type="hidden" name={k} value="on" /> : null) : <input key={k} type="hidden" name={k} value={val as string} />)}

      {matches.length > 0 && (
        <div role="alert"><Notice tone="amber" title="This looks like something already in your books">
          <ul className="mt-1 list-disc pl-5">{matches.map((m) => <li key={m.id}><Link className="underline" href={m.href}>{m.label}</Link></li>)}</ul>
          <p className="mt-2">Same who, date and amount. Is it the same one?</p>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            {matches.map((m) => <Submit key={m.id} name="intent" value={`same:${m.id}`} variant="secondary" pendingText="Linking…">It&apos;s the same one{matches.length > 1 ? ` (${m.label.slice(0, 24)}…)` : ""}</Submit>)}
            <Submit name="intent" value="new" variant="secondary" pendingText="Saving…">Save anyway</Submit>
          </div>
        </Notice></div>
      )}
      {!readOnly && (
        <div className="flex flex-col gap-2 pt-1 sm:flex-row">
          <Submit name="intent" value="save" size="lg" className="w-full sm:w-auto" disabled={kind === "unknown"} pendingText="Saving…">Looks right, save</Submit>
          <RejectButton reject={reject} />
        </div>
      )}
    </ActionForm>
  );
}

function shown(kind: string): Set<string> {
  const by: Record<string, string[]> = {
    purchase: ["counterparty", "date", "cost_basis", "total", "merchandise", "shipping", "tax", "discount", "payment_method"],
    expense: ["counterparty", "date", "total", "category", "note"],
    sale: ["item_number", "date", "item_title", "channel_id", "merchandise", "shipping", "tax", "discount", "fees", "fees_printed", "order_number", "already_sent"],
    refund: ["date", "total", "order_number", "restock", "note"],
    payout: ["channel_id", "date", "total", "order_number", "note"],
    owner_money: ["direction", "date", "total", "note"],
    tax_payment: ["date", "total", "period_note", "note"],
  };
  // a purchase whose cost is unknown has no amount boxes on screen; their values must not travel either
  return new Set(by[kind] ?? []);
}

function RejectButton({ reject }: { reject: (fd: FormData) => Promise<Result<{ message: string }>> }) {
  const [pending, setPending] = useState(false);
  return (
    <button type="button" disabled={pending} className="inline-flex h-12 items-center justify-center rounded-full border border-taupe-soft bg-paper px-5 font-medium hover:bg-ivory-deep disabled:opacity-50"
      onClick={async () => { setPending(true); try { await reject(new FormData()); } finally { setPending(false); } }}>
      {pending ? "One moment…" : "Not this"}
    </button>
  );
}
