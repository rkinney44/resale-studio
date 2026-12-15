"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Card, CardTitle, Field, Input, Money, Notice } from "@/components/ui";
import { fmtCents } from "@/lib/money";
import { fmtDate } from "@/lib/time";
import type { Comp, PriceSuggestion } from "@/server/listings";
import { addCompAction, deleteCompAction } from "../actions";
import { USE_PRICE_EVENT, type UsePrice } from "./editor";

const dollars = (c: number) => (c / 100).toFixed(2);

/** Price ideas (only from her comps, own sales and rules), and the list of sold examples she has entered. */
export function PricingPanel({ listingId, suggestion, comps, productId, itemId, canWrite, canUse }: {
  listingId: string; suggestion: PriceSuggestion; comps: Comp[]; productId: string | null; itemId: string | null; canWrite: boolean; canUse: boolean;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [c, setC] = useState({ source: "", price: "", soldOn: "", url: "" });
  // The editor on this page owns the text she is typing. Hand it the price instead of saving from here, so whatever
  // she has typed and not saved yet is kept, and saved together with the price.
  const use = (price: number | null, min: number | null, basis: "comps" | "owner_rule") => {
    const detail: UsePrice = { price: price != null ? dollars(price) : null, minPrice: min != null ? dollars(min) : null, basis };
    window.dispatchEvent(new CustomEvent(USE_PRICE_EVENT, { detail }));
    setMsg({ ok: true, text: "Price put into the listing and saved, along with anything you were typing." });
  };
  const s = suggestion;
  return (
    <Card className="space-y-4">
      <CardTitle>Price ideas</CardTitle>
      {!s.comps && !(s.rule && (s.rule.askingCents != null || s.rule.minimumCents != null)) && (
        <Notice tone="blush" title="No price suggestion">
          {s.why.join(" ")} Suggestions only ever come from sold prices you enter, your own past sales, or your own pricing rules. Nothing is guessed.
        </Notice>
      )}
      {s.comps && (
        <div className="rounded-2xl border border-taupe-soft p-3">
          <div className="text-sm font-medium text-charcoal-soft">From {s.comps.count} sold {s.comps.count === 1 ? "example" : "examples"}{s.comps.ownSales ? ` (${s.comps.ownSales} your own past ${s.comps.ownSales === 1 ? "sale" : "sales"}, ${s.comps.entered} entered by you)` : ""}</div>
          <div className="mt-1 grid grid-cols-3 gap-2 text-center">
            <div><div className="text-xs uppercase tracking-wide text-taupe-deep">Low</div><Money cents={s.comps.lowCents} className="font-display text-xl" /></div>
            <div><div className="text-xs uppercase tracking-wide text-taupe-deep">Middle</div><Money cents={s.comps.medianCents} className="font-display text-2xl" /></div>
            <div><div className="text-xs uppercase tracking-wide text-taupe-deep">High</div><Money cents={s.comps.highCents} className="font-display text-xl" /></div>
          </div>
          {s.comps.count < 3 && <p className="mt-2 text-sm text-[#8a6420]">Only {s.comps.count} to go on, so treat this as a rough guide.</p>}
          {canUse && <Button type="button" variant="secondary" className="mt-3 w-full" disabled={pending} onClick={() => use(s.comps!.medianCents, null, "comps")}>Use {fmtCents(s.comps.medianCents)} as the asking price</Button>}
        </div>
      )}
      {s.rule && (
        <div className="rounded-2xl border border-taupe-soft p-3">
          <div className="text-sm font-medium text-charcoal-soft">From your rule “{s.rule.name}”</div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">{s.rule.lines.map((l) => <li key={l}>{l}</li>)}</ul>
          {(s.rule.askingCents != null || s.rule.minimumCents != null) && canUse && (
            <Button type="button" variant="secondary" className="mt-3 w-full" disabled={pending} onClick={() => use(s.rule!.askingCents, s.rule!.minimumCents, "owner_rule")}>
              Use {[s.rule.askingCents != null && `${fmtCents(s.rule.askingCents)} asking`, s.rule.minimumCents != null && `${fmtCents(s.rule.minimumCents)} lowest`].filter(Boolean).join(" and ")}
            </Button>
          )}
        </div>
      )}
      {canUse && (s.comps || s.rule) && <p className="text-xs text-taupe-deep">Using a suggestion saves it to the listing straight away, together with any text you&apos;re in the middle of editing.</p>}
      {msg && <p role={msg.ok ? "status" : "alert"} className={`rounded-2xl px-4 py-2 text-sm ${msg.ok ? "bg-sage-soft text-sage-deep" : "bg-rose-soft text-rose"}`}>{msg.text}</p>}

      <div>
        <h3 className="font-medium">Sold examples you&apos;ve entered</h3>
        <p className="text-sm text-charcoal-soft">When you see what one like this actually sold for, note it here. Use sold prices, not asking prices.</p>
        {comps.length === 0 ? <p className="mt-2 text-sm text-charcoal-soft">None yet.</p> : (
          <ul className="mt-2 space-y-1.5">
            {comps.map((x) => (
              <li key={x.id} className="flex items-center gap-2 rounded-xl bg-ivory-deep px-3 py-2 text-sm">
                <Money cents={x.sold_price_cents} className="font-medium" />
                <span className="min-w-0 flex-1 truncate">{x.source}{x.sold_on ? ` · ${fmtDate(x.sold_on)}` : ""}{x.url && /^https?:\/\//i.test(x.url) ? <> · <a className="underline" href={x.url} target="_blank" rel="noreferrer noopener">link</a></> : null}</span>
                {canWrite && <button type="button" className="shrink-0 underline" disabled={pending} aria-label={`Remove the ${fmtCents(x.sold_price_cents)} example`}
                  onClick={() => start(async () => { const r = await deleteCompAction(listingId, x.id); if (!r.ok) setMsg({ ok: false, text: r.error }); else router.refresh(); })}>Remove</button>}
              </li>
            ))}
          </ul>
        )}
        {canWrite && (
          <form className="mt-3 grid grid-cols-2 gap-2" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => {
            const r = await addCompAction({ listingId, productId, itemId, ...c });
            if (!r.ok) setMsg({ ok: false, text: r.error }); else { setC({ source: "", price: "", soldOn: "", url: "" }); router.refresh(); }
          }); }}>
            <Field label="Where you saw it"><Input value={c.source} onChange={(e) => setC({ ...c, source: e.target.value })} placeholder="e.g. eBay sold" required /></Field>
            <Field label="Sold for"><Input value={c.price} onChange={(e) => setC({ ...c, price: e.target.value })} inputMode="decimal" placeholder="0.00" required /></Field>
            <Field label="Date sold"><Input type="date" value={c.soldOn} onChange={(e) => setC({ ...c, soldOn: e.target.value })} /></Field>
            <Field label="Link"><Input value={c.url} onChange={(e) => setC({ ...c, url: e.target.value })} inputMode="url" placeholder="https://" autoCapitalize="none" autoCorrect="off" /></Field>
            <Button type="submit" variant="secondary" className="col-span-2" disabled={pending}>Add sold example</Button>
          </form>
        )}
      </div>
    </Card>
  );
}
