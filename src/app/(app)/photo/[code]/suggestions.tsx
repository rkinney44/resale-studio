"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Sparkles } from "lucide-react";
import { Badge, Button, Card, Input, Notice, SectionTitle, Select } from "@/components/ui";
import { acceptSuggested, dismissSuggestion, suggestFromPhotos } from "../actions";

export type SuggestedField = { field: string; label: string; value: string; confidence: "high" | "medium" | "low"; accepted: string | null; canApply: boolean };

const CONDITION_NAMES: Record<string, string> = { new_with_tags: "New with tags", new_without_tags: "New without tags", like_new: "Like new", good: "Good", fair: "Fair", poor: "Poor", for_parts: "For parts" };
const CONF = { high: { tone: "sage", text: "High confidence" }, medium: { tone: "amber", text: "Medium confidence" }, low: { tone: "rose", text: "Low confidence" } } as const;

function FieldRow({ f, suggestionId, canUse }: { f: SuggestedField; suggestionId: string; canUse: boolean }) {
  const router = useRouter();
  const [value, setValue] = useState(f.accepted ?? f.value);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(f.accepted);
  const [note, setNote] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const low = f.confidence === "low";
  const c = CONF[f.confidence];
  const id = `ai-${f.field}`;
  return (
    <div className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className="font-medium">{f.label}</label>
        <Badge tone={c.tone}>{c.text}</Badge>
      </div>
      {!f.canApply ? (
        <p className="text-charcoal-soft">{f.value}<span className="mt-1 block text-sm">Kept with this suggestion for when the listing is written. Nothing to accept here.</span></p>
      ) : saved !== null ? (
        <p className="flex items-center gap-1.5 text-sage-deep"><Check className="h-4 w-4 shrink-0" aria-hidden /><span><span className="font-medium">Accepted:</span> {f.field === "condition" ? CONDITION_NAMES[saved] ?? saved : saved}</span></p>
      ) : (
        <div className="space-y-2">
          {f.field === "condition"
            ? <Select id={id} value={value} onChange={(e) => setValue(e.target.value)} disabled={!canUse}>{!(value in CONDITION_NAMES) && <option value={value}>{value}</option>}{Object.entries(CONDITION_NAMES).map(([k, n]) => <option key={k} value={k}>{n}</option>)}</Select>
            : <Input id={id} value={value} onChange={(e) => setValue(e.target.value)} disabled={!canUse} />}
          {low && canUse && (
            <label className="flex min-h-11 items-center gap-2.5 text-sm">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} className="h-5 w-5 accent-[var(--color-sage-deep)]" />
              I checked this myself and it&rsquo;s right
            </label>
          )}
          {canUse && <Button variant="secondary" className="w-full" disabled={pending || !value.trim() || (low && !checked)} onClick={() => {
            setError(null);
            start(async () => {
              const r = await acceptSuggested(suggestionId, f.field as never, value.trim(), checked);
              if (!r.ok) { setError(r.error); return; }
              if (r.data.kept.includes(f.field as never)) setNote(f.field === "possible_product" ? "This item already has a product, so its name was left as it is." : "Other items share this product and it already says something different, so it was left as it is. Change it on the product page if it's wrong.");
              else setSaved(value.trim());
              router.refresh();
            });
          }}>{pending ? "Saving…" : low ? "Accept after checking" : "Accept"}</Button>}
          {low && <p className="text-sm text-charcoal-soft">The AI wasn&rsquo;t sure about this one. Look at the item before accepting.</p>}
          {note && <Notice tone="amber">{note}</Notice>}
          {error && <Notice tone="rose">{error}</Notice>}
        </div>
      )}
    </div>
  );
}

export function Suggestions({ itemId, suggestionId, fields, configured, photoCount, canUse, madeAt }: {
  itemId: string; suggestionId: string | null; fields: SuggestedField[]; configured: boolean; photoCount: number; canUse: boolean; madeAt: string | null;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const ask = () => { setError(null); setInfo(null); start(async () => {
    const r = await suggestFromPhotos(itemId);
    if (!r.ok) { setError(r.error); return; }
    setInfo(`Read ${r.data.used} ${r.data.used === 1 ? "photo" : "photos"}.${r.data.skipped ? ` ${r.data.skipped} couldn't be used (too large, or more than 8).` : ""}`);
    router.refresh();
  }); };

  return (
    <section>
      <SectionTitle>Details from the photos</SectionTitle>
      {!configured ? (
        <Card><p className="font-medium">AI help isn&rsquo;t set up yet</p><p className="mt-1 text-charcoal-soft">That&rsquo;s fine. Photos save normally, and you can type the brand, size and condition on the item&rsquo;s page.</p></Card>
      ) : (
        <Card className="space-y-3">
          {canUse && <Button className="w-full" variant={suggestionId ? "secondary" : "primary"} disabled={pending || photoCount === 0} onClick={ask}><Sparkles className="h-5 w-5" aria-hidden /> {pending ? "Reading the photos…" : suggestionId ? "Ask again with the current photos" : "Suggest details from photos"}</Button>}
          {photoCount === 0 && <p className="text-sm text-charcoal-soft">Take at least one photo first. Label and tag photos help the most.</p>}
          {info && <Notice tone="sage">{info}</Notice>}
          {error && <Notice tone="rose">{error}</Notice>}
          {suggestionId && fields.length === 0 && <p className="text-charcoal-soft">The AI couldn&rsquo;t make out any details from these photos. A clear photo of the brand and size labels usually helps.</p>}
          {suggestionId && fields.length > 0 && (
            <>
              <p className="text-sm text-charcoal-soft">These are suggestions{madeAt ? ` from ${madeAt}` : ""}, not facts. Nothing is saved until you accept it, one detail at a time. You can fix the wording first.</p>
              <div className="space-y-2">{fields.map((f) => <FieldRow key={`${suggestionId}-${f.field}`} f={f} suggestionId={suggestionId} canUse={canUse} />)}</div>
              {canUse && fields.every((f) => f.accepted === null) && (
                <Button variant="ghost" className="w-full" disabled={pending} onClick={() => { setError(null); start(async () => { const r = await dismissSuggestion(suggestionId); if (!r.ok) setError(r.error); else router.refresh(); }); }}>None of these are right. Dismiss</Button>
              )}
            </>
          )}
        </Card>
      )}
    </section>
  );
}
