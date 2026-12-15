"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Scanner } from "@/components/scanner";
import { Badge, Progress, Thumb } from "@/components/ui";
import { cn } from "@/lib/cn";
import { scanPickAction } from "../actions";
import { alarm, chime, Deadline } from "../_components/client";
import { bannerFor, ScanBanner, type Banner } from "../_components/scan-banner";

export type PickRow = {
  saleId: string; orderId: string; itemCode: string; name: string; detail: string; location: string | null; photoUrl: string | null;
  orderLabel: string; shipBy: string | null; picked: boolean;
};

export function PickClient({ rows, canScan }: { rows: PickRow[]; canScan: boolean }) {
  const router = useRouter();
  const [picked, setPicked] = useState<Set<string>>(() => new Set(rows.filter((r) => r.picked).map((r) => r.itemCode)));
  const [banner, setBanner] = useState<Banner>(null);
  const [busy, setBusy] = useState(false);

  async function onScan(code: string) {
    setBusy(true);
    const r = await scanPickAction(code);
    setBusy(false);
    if (!r.ok) { setBanner({ tone: "warn", title: r.error }); alarm(); return; }
    const out = r.data;
    setBanner(bannerFor(out, (o) => o.orderComplete ? `Picked ${o.itemCode}. That order is fully picked.` : `Picked ${o.itemCode}`));
    if (out.result === "ok") { chime(); setPicked((p) => new Set(p).add(out.itemCode)); router.refresh(); }
    else if (out.result === "wrong") alarm();
  }

  const shelved = rows.filter((r) => r.location), loose = rows.filter((r) => !r.location);
  const done = rows.filter((r) => picked.has(r.itemCode)).length;
  const next = shelved.find((r) => !picked.has(r.itemCode)) ?? loose.find((r) => !picked.has(r.itemCode));

  const item = (r: PickRow) => {
    const isDone = picked.has(r.itemCode), isNext = next?.itemCode === r.itemCode;
    return (
      <li key={r.saleId} className={cn("flex items-center gap-3 rounded-2xl border bg-paper p-3 transition", isDone ? "border-sage/60 opacity-60" : isNext ? "border-charcoal" : "border-taupe-soft/70")}>
        <Thumb src={r.photoUrl} alt={r.name} className="h-16 w-16 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{r.name}</div>
          <div className="text-sm text-charcoal-soft">{r.itemCode}{r.detail ? ` · ${r.detail}` : ""}</div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-charcoal-soft"><span>{r.orderLabel}</span><Deadline iso={r.shipBy} className="!px-2 !py-0.5 !text-xs" /></div>
        </div>
        <div className="shrink-0 text-right">
          {isDone ? <Badge tone="sage">✓ Picked</Badge> : isNext ? <Badge tone="neutral">Next</Badge> : null}
        </div>
      </li>
    );
  };
  const groups = [...new Set(shelved.map((r) => r.location as string))];

  return (
    <div className="space-y-4">
      {canScan && <div className="sticky top-2 z-10 space-y-3 rounded-[var(--radius-card)] bg-ivory/95 pb-1 backdrop-blur">
        <Scanner onScan={onScan} paused={busy} placeholder="Scan each item as you pull it" />
        <ScanBanner banner={banner} expectedLabel="Next on the list" />
      </div>}
      <Progress value={done} max={rows.length} label="Picked" />
      {groups.map((loc) => (
        <section key={loc} aria-label={`Shelf or bin ${loc}`}>
          <div className="mb-2 flex items-baseline gap-2"><span className="text-xs uppercase tracking-wide text-taupe-deep">Shelf/bin</span><span className="font-display text-3xl leading-none">{loc}</span></div>
          <ul className="space-y-2">{shelved.filter((r) => r.location === loc).map(item)}</ul>
        </section>
      ))}
      {loose.length > 0 && (
        <section aria-label="Items with no shelf">
          <div className="mb-2 mt-6 rounded-2xl bg-amber-soft px-4 py-3 text-sm text-[#8a6420]"><span className="font-semibold">No shelf on file.</span> These have never been scanned onto a shelf, so they may take some looking for.</div>
          <ul className="space-y-2">{loose.map(item)}</ul>
        </section>
      )}
    </div>
  );
}
