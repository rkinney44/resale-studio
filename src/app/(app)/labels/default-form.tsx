"use client";
import { useState, useTransition } from "react";
import { Button, Field, Notice, Select } from "@/components/ui";
import { saveDefaultLabel } from "./actions";
import type { FormatOption } from "./print-panel";

export function DefaultLabelForm({ formats, current, canEdit }: { formats: FormatOption[]; current: { format: string; symbology: string }; canEdit: boolean }) {
  const [format, setFormat] = useState(current.format);
  const [symbology, setSymbology] = useState(current.symbology);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const name = formats.find((f) => f.key === current.format)?.name ?? current.format;
  if (!canEdit) return <p className="text-charcoal-soft">Labels start on <strong className="font-semibold text-charcoal">{name}</strong> with {current.symbology === "qr" ? "square codes" : "bars"}. You can pick a different size each time you print. The owner sets the usual one.</p>;
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => { const r = await saveDefaultLabel(format, symbology); setMsg(r.ok ? { ok: true, text: "Saved. New print jobs start with this." } : { ok: false, text: r.error }); }); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Label size I usually print on">
          <Select value={format} onChange={(e) => setFormat(e.target.value)}>{formats.map((f) => <option key={f.key} value={f.key}>{f.name}</option>)}</Select>
        </Field>
        <Field label="Code style">
          <Select value={symbology} onChange={(e) => setSymbology(e.target.value)}><option value="code128">Bars (Code 128)</option><option value="qr">Square (QR code)</option></Select>
        </Field>
      </div>
      <Button type="submit" variant="secondary" disabled={pending}>{pending ? "Saving…" : "Save as my usual"}</Button>
      {msg && <Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice>}
    </form>
  );
}
