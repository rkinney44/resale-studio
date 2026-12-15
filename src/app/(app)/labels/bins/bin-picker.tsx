"use client";
import { useMemo, useState } from "react";
import { Check } from "lucide-react";
import { Card, Notice } from "@/components/ui";
import { cn } from "@/lib/cn";
import { TrackedPrint, type FormatOption } from "../print-panel";

export type PickGroup = { title: string; spots: { code: string; name: string | null }[] };

export function BinPicker({ groups, preselected, formats, defaults }: { groups: PickGroup[]; preselected: string[]; formats: FormatOption[]; defaults: { format: string; symbology: string } }) {
  const all = useMemo(() => groups.flatMap((g) => g.spots.map((s) => s.code)), [groups]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(preselected.filter((c) => all.includes(c))));
  const toggle = (codes: string[], on: boolean) => setPicked((prev) => { const next = new Set(prev); for (const c of codes) if (on) next.add(c); else next.delete(c); return next; });
  const codes = all.filter((c) => picked.has(c));
  const tooMany = codes.join(",").length > 6000;
  return (
    <div className="space-y-4">
      {groups.map((g) => {
        const mine = g.spots.map((s) => s.code), allOn = mine.every((c) => picked.has(c));
        return (
          <Card key={g.title}>
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="font-display text-lg">{g.title}</h2>
              <button type="button" onClick={() => toggle(mine, !allOn)} className="min-h-11 rounded-full px-3 text-sm font-medium text-sage-deep underline underline-offset-4">{allOn ? "Clear" : `Select all ${mine.length}`}</button>
            </div>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
              {g.spots.map((s) => {
                const on = picked.has(s.code);
                return (
                  <button key={s.code} type="button" role="checkbox" aria-checked={on} onClick={() => toggle([s.code], !on)} title={s.name ?? undefined}
                    className={cn("relative flex min-h-12 items-center justify-center rounded-2xl border px-2 text-sm font-medium tabular-nums transition active:scale-[0.98]", on ? "border-sage-deep bg-sage-soft text-sage-deep" : "border-taupe-soft bg-paper")}>
                    {on && <Check className="mr-1 h-4 w-4" aria-hidden />}{s.code}
                  </button>
                );
              })}
            </div>
          </Card>
        );
      })}
      <div className="sticky bottom-24 z-10 lg:bottom-4">
        <Card className="border-taupe">
          {codes.length === 0 ? <p className="text-center text-charcoal-soft">Tap the shelves and bins you need labels for.</p>
            : tooMany ? <Notice tone="amber">That&rsquo;s a lot at once. Print one shelving unit at a time.</Notice>
            : <TrackedPrint request={{ kind: "location", codes }} formats={formats} defaults={defaults} count={codes.length} noun="shelf and bin label" />}
        </Card>
      </div>
    </div>
  );
}
