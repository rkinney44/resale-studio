"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Sparkles } from "lucide-react";
import { Badge, Button, Card, Input, Notice, SectionTitle, Select } from "@/components/ui";
import { acceptSearchWords, acceptSuggested, dismissSuggestion, shareWithIdentical, suggestFromPhotos } from "../actions";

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
              if (f.field === "keywords") { // search words are kept on the item for listing time
                const k = await acceptSearchWords(suggestionId, value, checked);
                if (!k.ok) { setError(k.error); return; }
                setSaved(k.data.join(", ")); router.refresh(); return;
              }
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

export type IdenticalItem = { id: string; code: string; name: string | null; where: string | null; reason: "same_name" | "same_product" };

/** "These look like the same thing": copy this item's product details to the others she ticks. Never condition or flaws. */
function ShareIdentical({ itemId, items, hasVariant }: { itemId: string; items: IdenticalItem[]; hasVariant: boolean }) {
  const router = useRouter();
  const [picked, setPicked] = useState<string[]>([]);
  const [same, setSame] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  if (!items.length) return null;
  const all = picked.length === items.length;
  return (
    <Card className="mt-3 space-y-3">
      <div>
        <p className="font-medium">{items.length} other {items.length === 1 ? "item looks" : "items look"} like the same thing</p>
        <p className="mt-1 text-sm text-charcoal-soft">Tick the ones that really are identical and they get this item&rsquo;s brand, category and product details in one step. Condition and flaws are never copied: each item keeps its own.</p>
      </div>
      <button type="button" className="min-h-11 text-sm font-medium text-sage-deep underline underline-offset-4" onClick={() => setPicked(all ? [] : items.map((i) => i.id))}>{all ? "Untick all" : "Tick all"}</button>
      <ul className="max-h-72 space-y-1 overflow-y-auto">
        {items.map((i) => (
          <li key={i.id}>
            <label className="flex min-h-11 items-center gap-3 rounded-xl px-1">
              <input type="checkbox" className="h-5 w-5 accent-[var(--color-sage-deep)]" checked={picked.includes(i.id)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, i.id] : p.filter((x) => x !== i.id)))} />
              <span className="min-w-0 flex-1"><span className="font-medium tabular-nums">{i.code}</span>{i.name ? <span className="text-charcoal-soft"> · {i.name}</span> : null}{i.where ? <span className="text-charcoal-soft"> · in {i.where}</span> : null}
                <span className="block text-xs text-charcoal-soft">{i.reason === "same_name" ? "Same name, no details yet" : "Same product, no size or color yet"}</span></span>
            </label>
          </li>
        ))}
      </ul>
      {hasVariant && (
        <label className="flex min-h-11 items-center gap-2.5 text-sm">
          <input type="checkbox" checked={same} onChange={(e) => setSame(e.target.checked)} className="h-5 w-5 accent-[var(--color-sage-deep)]" />
          They are the same size and color too
        </label>
      )}
      <Button className="w-full" variant="secondary" disabled={pending || picked.length === 0} onClick={() => { setMsg(null); start(async () => {
        const r = await shareWithIdentical(itemId, picked, same);
        if (!r.ok) { setMsg({ ok: false, text: r.error }); return; }
        const skipped = r.data.skipped.length ? ` ${r.data.skipped.length} left as they were (${r.data.skipped.slice(0, 3).map((x) => `${x.item_code} ${x.why}`).join("; ")}${r.data.skipped.length > 3 ? "…" : ""}).` : "";
        setMsg({ ok: true, text: `${r.data.updated.length} ${r.data.updated.length === 1 ? "item" : "items"} updated.${skipped}` }); setPicked([]); router.refresh();
      }); }}>{pending ? "Saving…" : `Use these details for ${picked.length || "the ticked"} ${picked.length === 1 ? "item" : "items"}`}</Button>
      {msg && <Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice>}
    </Card>
  );
}

export function Suggestions({ itemId, suggestionId, fields, configured, photoCount, canUse, madeAt, savedWords = [], identical = [], hasVariant = false }: {
  itemId: string; suggestionId: string | null; fields: SuggestedField[]; configured: boolean; photoCount: number; canUse: boolean; madeAt: string | null;
  savedWords?: string[]; identical?: IdenticalItem[]; hasVariant?: boolean;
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
        <Card><p className="font-medium">AI help isn&rsquo;t set up yet</p><p className="mt-1 text-charcoal-soft">That&rsquo;s fine. Photos save normally, and you can type the brand, size and condition on the item&rsquo;s page.</p>
          <p className="mt-2"><Link href="/ai" className="inline-flex min-h-11 items-center text-sm font-medium text-sage-deep underline underline-offset-4">AI help: status and limits</Link></p></Card>
      ) : (
        <Card className="space-y-3">
          {canUse && <Button className="w-full" variant={suggestionId ? "secondary" : "primary"} disabled={pending || photoCount === 0} onClick={ask}><Sparkles className="h-5 w-5" aria-hidden /> {pending ? "Reading the photos…" : suggestionId ? "Ask again with the current photos" : "Suggest details from photos"}</Button>}
          {photoCount === 0 && <p className="text-sm text-charcoal-soft">Take at least one photo first. Label and tag photos help the most.</p>}
          {info && <Notice tone="sage">{info}</Notice>}
          {error && <Notice tone="rose">{error}</Notice>}
          {error && /limit reached/i.test(error) && <p className="text-sm"><Link href="/ai" className="inline-flex min-h-11 items-center font-medium text-sage-deep underline underline-offset-4">See AI usage and limits</Link></p>}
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
      {savedWords.length > 0 && <p className="mt-3 text-sm text-charcoal-soft"><span className="font-medium text-charcoal">Search words saved on this item:</span> {savedWords.join(", ")}</p>}
      {canUse && <ShareIdentical itemId={itemId} items={identical} hasVariant={hasVariant} />}
    </section>
  );
}
