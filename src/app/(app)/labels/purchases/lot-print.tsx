"use client";
import { useState } from "react";
import { Field, Input } from "@/components/ui";
import { TrackedPrint, type FormatOption } from "../print-panel";

export function LotPrint({ lotId, formats, defaults }: { lotId: string; formats: FormatOption[]; defaults: { format: string; symbology: string } }) {
  const [copies, setCopies] = useState("1");
  const n = Math.min(Math.max(Number(copies) || 1, 1), 100);
  return (
    <div className="space-y-4">
      <Field label="How many boxes or bags?" hint="One label each. Up to 100.">
        <Input inputMode="numeric" pattern="[0-9]*" value={copies} onChange={(e) => setCopies(e.target.value.replace(/\D/g, "").slice(0, 3))} className="w-32" />
      </Field>
      <TrackedPrint request={{ kind: "lot", lots: [lotId], copies: n }} formats={formats} defaults={defaults} count={n} noun="purchase label" />
    </div>
  );
}
