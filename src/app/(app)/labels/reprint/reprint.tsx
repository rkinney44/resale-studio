"use client";
import { useState, useTransition } from "react";
import { Scanner } from "@/components/scanner";
import { Button, Card, Notice } from "@/components/ui";
import { cn } from "@/lib/cn";
import { lookupForReprint } from "../actions";
import { TrackedPrint, type FormatOption } from "../print-panel";

type Hit = { kind: "item" | "location"; code: string; label: string; blank: boolean; prints: number; lastPrinted: string | null };
const REASONS = [{ value: "damaged", label: "It got damaged" }, { value: "lost", label: "It got lost" }, { value: "wrong_size", label: "It printed the wrong size" }, { value: "other", label: "Something else" }];

export function Reprint({ itemFormats, binFormats, defaults }: { itemFormats: FormatOption[]; binFormats: FormatOption[]; defaults: { format: string; symbology: string } }) {
  const [hit, setHit] = useState<Hit | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const onScan = (raw: string) => { setError(null); setReason(null); start(async () => { const r = await lookupForReprint(raw); if (r.ok) setHit(r.data); else { setHit(null); setError(r.error); } }); };
  return (
    <div className="space-y-4">
      {!hit && <Scanner onScan={onScan} placeholder="Scan or type the number" paused={pending} />}
      {pending && <p className="text-charcoal-soft" role="status">Looking that up…</p>}
      {error && <Notice tone="rose">{error}</Notice>}
      {hit && (
        <Card className="animate-rise space-y-4">
          <div>
            <div className="text-sm text-charcoal-soft">{hit.kind === "item" ? (hit.blank ? "Blank numbered label" : "Item") : "Shelf or bin"}</div>
            <div className="font-display text-2xl tabular-nums">{hit.code}</div>
            <div className="text-charcoal-soft">{hit.label}</div>
            {hit.kind === "item" && <div className="mt-1 text-sm text-charcoal-soft">{hit.prints === 0 ? "No print has been recorded for this one yet." : `Printed ${hit.prints} ${hit.prints === 1 ? "time" : "times"} so far.`}</div>}
          </div>
          <div>
            <div className="mb-1.5 text-sm font-medium text-charcoal-soft">Why is it being printed again?</div>
            <div role="radiogroup" aria-label="Why is it being printed again" className="grid gap-2 sm:grid-cols-2">
              {REASONS.map((r) => (
                <button key={r.value} type="button" role="radio" aria-checked={reason === r.value} onClick={() => setReason(r.value)}
                  className={cn("min-h-12 rounded-2xl border px-4 text-left text-[15px] font-medium transition active:scale-[0.98]", reason === r.value ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{r.label}</button>
              ))}
            </div>
          </div>
          {hit.kind === "item"
            ? <TrackedPrint request={{ kind: "item", params: { items: hit.code } }} formats={itemFormats} defaults={defaults} count={1} reprint={{ reason }} source="Reprint" />
            : <TrackedPrint request={{ kind: "location", codes: [hit.code] }} formats={binFormats} defaults={defaults} count={1} reprint={{ reason }} source="Reprint" />}
          <p className="text-sm text-charcoal-soft">The new label carries the same number, so nothing else changes. Throw the old one away. The reason is kept in the item&rsquo;s label history.</p>
          <Button variant="secondary" className="w-full" onClick={() => { setHit(null); setError(null); setReason(null); }}>Reprint another</Button>
        </Card>
      )}
    </div>
  );
}
