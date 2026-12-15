"use client";
import { useState, useTransition } from "react";
import { Scanner } from "@/components/scanner";
import { Button, Card, Notice } from "@/components/ui";
import { lookupForReprint } from "../actions";
import { PrintPanel, type FormatOption } from "../print-panel";

type Hit = { kind: "item" | "location"; code: string; label: string };

export function Reprint({ itemFormats, binFormats, defaults }: { itemFormats: FormatOption[]; binFormats: FormatOption[]; defaults: { format: string; symbology: string } }) {
  const [hit, setHit] = useState<Hit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const onScan = (raw: string) => { setError(null); start(async () => { const r = await lookupForReprint(raw); if (r.ok) setHit(r.data); else { setHit(null); setError(r.error); } }); };
  return (
    <div className="space-y-4">
      {!hit && <Scanner onScan={onScan} placeholder="Scan or type the number" paused={pending} />}
      {pending && <p className="text-charcoal-soft" role="status">Looking that up…</p>}
      {error && <Notice tone="rose">{error}</Notice>}
      {hit && (
        <Card className="space-y-4 animate-rise">
          <div>
            <div className="text-sm text-charcoal-soft">{hit.kind === "item" ? "Item" : "Shelf or bin"}</div>
            <div className="font-display text-2xl tabular-nums">{hit.code}</div>
            <div className="text-charcoal-soft">{hit.label}</div>
          </div>
          {hit.kind === "item"
            ? <PrintPanel path="/api/labels/items" params={{ items: hit.code }} formats={itemFormats} defaults={defaults} count={1} />
            : <PrintPanel path="/api/labels/locations" params={{ codes: hit.code }} formats={binFormats} defaults={defaults} count={1} />}
          <p className="text-sm text-charcoal-soft">The new label carries the same number, so nothing else changes. Throw the damaged one away.</p>
          <Button variant="secondary" className="w-full" onClick={() => { setHit(null); setError(null); }}>Reprint another</Button>
        </Card>
      )}
    </div>
  );
}
