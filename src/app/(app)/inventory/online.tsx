"use client";
// "Found online, please check": a new store barcode is looked up in an outside product database (on the server),
// and what it found is put into the new product form for her to check. Nothing is saved until she saves.
import { useEffect, useRef, useState } from "react";
import { Globe } from "lucide-react";
import { Badge } from "@/components/ui";
import { fmtCents } from "@/lib/money";
import type { OnlinePrefill } from "@/server/barcode-lookup";
import { lookupBarcodeAction, type OnlineView } from "../add/actions";
import type { NewProductDraft } from "./actions";

export type OnlineState = { upc: string } & (OnlineView | { state: "looking" });

// one answer per barcode per visit: going back and forth between steps never asks twice
const answers = new Map<string, OnlineView>();

/**
 * Look a new barcode up online once. `onResult` runs when the answer arrives (and only then), so the caller can fill
 * empty fields. Never blocks anything: the form is usable the whole time.
 */
export function useOnlineLookup(upc: string | null | undefined, onResult?: (v: OnlineView, upc: string) => void): OnlineState | null {
  const [state, setState] = useState<OnlineState | null>(null);
  const cb = useRef(onResult);
  useEffect(() => { cb.current = onResult; });
  useEffect(() => {
    if (!upc) return;
    let live = true;
    const done = (v: OnlineView) => { if (!live) return; setState({ upc, ...v }); cb.current?.(v, upc); };
    const known = answers.get(upc);
    if (known) { void Promise.resolve().then(() => done(known)); return () => { live = false; }; }
    void Promise.resolve().then(() => { if (live) setState({ upc, state: "looking" }); });
    lookupBarcodeAction(upc)
      .then((r) => { const v: OnlineView = r.ok ? r.data : { state: "failed" }; if (r.ok) answers.set(upc, v); done(v); })
      .catch(() => done({ state: "failed" }));
    return () => { live = false; };
  }, [upc]);
  return state && upc && state.upc === upc ? state : null;
}

/** Fill only what is still empty. Her own typing always wins. */
export function applyPrefill(d: NewProductDraft, p: OnlinePrefill): NewProductDraft {
  const empty = (v: string | undefined | null) => !v || !v.trim();
  return {
    ...d,
    name: empty(d.name) && p.name ? p.name : d.name,
    brand: empty(d.brand) && p.brand ? p.brand : d.brand,
    category: empty(d.category) && p.category ? p.category : d.category,
    model: empty(d.model) && p.model ? p.model : d.model,
    description: empty(d.description) && p.description ? p.description : d.description,
    retailCents: d.retailCents == null && p.retailCents != null ? p.retailCents : d.retailCents,
  };
}

export const FOUND_ONLINE = "Found online, please check";
export function FoundBadge({ show }: { show: boolean }) {
  return show ? <Badge tone="amber" className="whitespace-nowrap">{FOUND_ONLINE}</Badge> : null;
}

/** A label with the "Found online" badge beside it, for fields filled from the web. */
export function LabeledOnline({ label, found, children }: { label: string; found: boolean; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-charcoal-soft">{label}<FoundBadge show={found} /></span>
      {children}
    </label>
  );
}

/** The line at the top of the new product form: looking, found (with a small reference picture), or not found. */
export function OnlineNote({ online }: { online: OnlineState | null }) {
  if (!online || online.state === "own" || online.state === "off") return null;
  if (online.state === "looking") return <p className="text-sm text-charcoal-soft" aria-live="polite" data-testid="online-looking">Looking this barcode up online…</p>;
  if (online.state === "used_up") return <p className="rounded-2xl bg-ivory-deep px-4 py-3 text-sm text-charcoal-soft" data-testid="online-used-up">Online lookup is used up for today. Fill it in once and the next scan of this barcode fills itself.</p>;
  if (online.state === "not_found") return <p className="rounded-2xl bg-ivory-deep px-4 py-3 text-sm text-charcoal-soft" data-testid="online-not-found">Not found online. Fill it in once and the next scan of this barcode fills itself.</p>;
  if (online.state === "failed") return <p className="rounded-2xl bg-ivory-deep px-4 py-3 text-sm text-charcoal-soft" data-testid="online-not-found">Couldn&rsquo;t check online just now. Fill it in once and the next scan of this barcode fills itself.</p>;
  if (online.state !== "found") return null;
  const p = online.prefill;
  const seen = p.seenLowCents != null || p.seenHighCents != null
    ? (p.seenLowCents != null && p.seenHighCents != null && p.seenLowCents !== p.seenHighCents ? `${fmtCents(p.seenLowCents)} to ${fmtCents(p.seenHighCents)}` : fmtCents((p.seenLowCents ?? p.seenHighCents)!))
    : null;
  return (
    <div className="space-y-2 rounded-2xl bg-amber-soft px-4 py-3 text-sm text-[#6f5119]" role="status" data-testid="online-found">
      <div className="flex items-start gap-3">
        {p.image && (
          <figure className="w-16 shrink-0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={p.image} alt="Picture from the web" referrerPolicy="no-referrer" loading="lazy" className="h-16 w-16 rounded-xl bg-paper object-contain" />
          </figure>
        )}
        <div className="min-w-0 space-y-1">
          <p className="flex items-center gap-1.5 font-semibold"><Globe className="h-4 w-4 shrink-0" aria-hidden />Found this barcode online</p>
          <p>The details below came from a product database on the web. Check each one and change anything that&rsquo;s off. Nothing is saved until you save.</p>
          {p.image && <p className="text-xs">Picture from the web, not your photo. It won&rsquo;t be saved.</p>}
        </div>
      </div>
      {p.categoryHint && <p>Listed online under &ldquo;{p.categoryHint}&rdquo;. Pick your own category.</p>}
      {seen && <p>Sold online for {seen}. Those are marketplace prices, not the original retail price.</p>}
      {(p.size || p.color) && <p>Online it says {[p.size && `size ${p.size}`, p.color && `color ${p.color}`].filter(Boolean).join(", ")}. Check the tag on this one.</p>}
    </div>
  );
}
