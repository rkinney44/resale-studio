"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Scanner } from "@/components/scanner";
import { Notice } from "@/components/ui";
import { classifyScan } from "@/lib/codes";

export function PhotoStart() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [going, setGoing] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <Scanner placeholder="Scan an item label" paused={!!going} onScan={(raw) => {
        const c = classifyScan(raw);
        if (c.kind !== "item") { setError(c.kind === "location" ? "That's a shelf or bin label. Scan the label on the item." : `"${raw}" isn't an item label. Item numbers look like ITM-000123.`); return; }
        setError(null); setGoing(c.value); router.push(`/photo/${c.value}`);
      }} />
      {going && <p className="text-charcoal-soft" role="status">Opening {going}…</p>}
      {error && <Notice tone="rose">{error}</Notice>}
    </div>
  );
}
