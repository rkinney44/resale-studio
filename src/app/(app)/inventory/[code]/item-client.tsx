"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Plus, X } from "lucide-react";
import { Button, Field, Input, Notice, Select, Textarea } from "@/components/ui";
import { Scanner } from "@/components/scanner";
import type { ProductPick } from "@/server/inventory";
import { changeStatusAction, linkProductAction, moveItemsAction, setCostAction, updateItemAction } from "../actions";
import { CONDITIONS, COMMON_SIZES, MANUAL_STATUS_ACTION, type ManualStatus } from "../shared";
import { Chips, ErrorNote, PhotoInput, ProductChooser, VariantPicker, uploadPhotosFor, type ProductChoice } from "../ui";

/** Move this item: scan the bin's label, type its code, or pick it from the list. */
export function MoveItem({ itemId, hasLocation, locations }: { itemId: string; hasLocation: boolean; locations: { id: string; code: string; name: string | null }[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const move = (code: string) => {
    if (!code) return;
    setErr(null); setDone(null);
    start(async () => {
      const r = await moveItemsAction([itemId], code);
      if (!r.ok) { setErr(r.error); return; }
      setDone(r.data.moved ? `Moved to ${r.data.locationCode}.` : `It's already in ${r.data.locationCode}.`);
      setOpen(false); router.refresh();
    });
  };
  return (
    <div className="space-y-3">
      {done && <Notice tone="sage">{done}</Notice>}
      {!open ? (
        <Button type="button" variant={hasLocation ? "secondary" : "primary"} className="w-full" onClick={() => { setOpen(true); setDone(null); }}>{hasLocation ? "Move it" : "Put it on a shelf"}</Button>
      ) : (
        <div className="space-y-3 rounded-2xl bg-ivory-deep p-3">
          <Scanner onScan={move} placeholder="Scan or type the shelf or bin" paused={busy} />
          {locations.length > 0 && (
            <Field label="Or pick it">
              <Select defaultValue="" disabled={busy} onChange={(e) => move(e.target.value)}>
                <option value="" disabled>Choose a shelf or bin</option>
                {locations.map((l) => <option key={l.id} value={l.code}>{l.code}{l.name ? ` · ${l.name}` : ""}</option>)}
              </Select>
            </Field>
          )}
          {busy && <p className="text-sm text-charcoal-soft">Moving…</p>}
          <ErrorNote>{err}</ErrorNote>
          <Button type="button" variant="ghost" size="sm" onClick={() => { setOpen(false); setErr(null); }}>Cancel</Button>
        </div>
      )}
    </div>
  );
}

type Pair = { key: string; value: string };

export function EditDetails({ itemId, code, initial, hints }: {
  itemId: string; code: string; hints: string[];
  initial: { condition: string | null; defects: string | null; notes: string | null; measurements: Record<string, string> };
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [condition, setCondition] = useState<string | null>(initial.condition);
  const [defects, setDefects] = useState(initial.defects ?? "");
  const [notes, setNotes] = useState(initial.notes ?? "");
  const [pairs, setPairs] = useState<Pair[]>(Object.entries(initial.measurements).map(([key, value]) => ({ key, value })));
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const unused = hints.filter((h) => !pairs.some((p) => p.key.toLowerCase() === h.toLowerCase()));
  const save = () => {
    setErr(null);
    start(async () => {
      const measurements: Record<string, string> = {};
      for (const p of pairs) if (p.key.trim() && p.value.trim()) measurements[p.key.trim()] = p.value.trim();
      const r = await updateItemAction(itemId, code, { condition, defects, notes, measurements });
      if (!r.ok) { setErr(r.error); return; }
      setOpen(false); router.refresh();
    });
  };
  if (!open) return <Button type="button" variant="secondary" className="w-full" onClick={() => setOpen(true)}>Edit condition and details</Button>;
  return (
    <div className="space-y-4 rounded-2xl bg-ivory-deep p-3">
      <div>
        <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Condition</span>
        <Chips label="Condition" options={CONDITIONS} value={condition as (typeof CONDITIONS)[number]["value"] | null} onChange={setCondition} />
      </div>
      <Field label="Flaws" hint="Anything a buyer should know: a snag, a mark, a missing button."><Textarea value={defects} onChange={(e) => setDefects(e.target.value)} rows={2} /></Field>
      <div>
        <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Measurements</span>
        <div className="space-y-2">
          {pairs.map((p, i) => (
            <div key={i} className="flex gap-2">
              <Input aria-label={`Measurement ${i + 1} name`} value={p.key} placeholder="Waist" onChange={(e) => setPairs(pairs.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} className="flex-1" />
              <Input aria-label={`${p.key || `Measurement ${i + 1}`} value`} value={p.value} placeholder="30 in" onChange={(e) => setPairs(pairs.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} className="w-28" />
              <button type="button" aria-label={`Remove ${p.key || "measurement"}`} onClick={() => setPairs(pairs.filter((_, j) => j !== i))} className="flex h-12 w-11 shrink-0 items-center justify-center rounded-full text-charcoal-soft hover:bg-taupe-soft"><X className="h-5 w-5" /></button>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          {unused.map((h) => (
            <button key={h} type="button" onClick={() => setPairs([...pairs, { key: h, value: "" }])} className="inline-flex min-h-11 items-center gap-1 rounded-full border border-taupe-soft bg-paper px-3 text-sm"><Plus className="h-4 w-4" aria-hidden />{h}</button>
          ))}
          <button type="button" onClick={() => setPairs([...pairs, { key: "", value: "" }])} className="inline-flex min-h-11 items-center gap-1 rounded-full border border-taupe-soft bg-paper px-3 text-sm"><Plus className="h-4 w-4" aria-hidden />Other</button>
        </div>
      </div>
      <Field label="Notes"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} /></Field>
      <ErrorNote>{err}</ErrorNote>
      <div className="flex gap-2">
        <Button type="button" onClick={save} disabled={busy} className="flex-1">{busy ? "Saving…" : "Save"}</Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
      </div>
    </div>
  );
}

const CONFIRM: Record<ManualStatus, string> = {
  in_stock: "Put this item back in stock?",
  missing: "Mark this item as missing? It keeps its last shelf so you know where it was. Scanning it into a bin later brings it back.",
  donated: "Mark this item as donated? It comes off its shelf. Its record and number are kept.",
  disposed: "Mark this item as disposed? It comes off its shelf. Its record and number are kept.",
};

export function StatusActions({ itemId, code, options }: { itemId: string; code: string; options: ManualStatus[] }) {
  const router = useRouter();
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const go = (to: ManualStatus) => {
    if (!window.confirm(CONFIRM[to])) return;
    setErr(null); setNote(null);
    start(async () => {
      const r = await changeStatusAction(itemId, code, to);
      if (!r.ok) { setErr(r.error); return; }
      if (r.data.delistTasks) setNote("It's still listed for sale somewhere. A reminder to take that listing down was added to your to-dos.");
      router.refresh();
    });
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {options.map((o) => <Button key={o} type="button" variant={o === "in_stock" ? "primary" : "secondary"} disabled={busy} onClick={() => go(o)}>{MANUAL_STATUS_ACTION[o]}</Button>)}
      </div>
      {note && <Notice tone="amber">{note}</Notice>}
      <ErrorNote>{err}</ErrorNote>
    </div>
  );
}

export function CostForm({ itemId, code, cents, status }: { itemId: string; code: string; cents: number | null; status: "verified" | "estimated" | "unknown" }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(cents === null ? "" : (cents / 100).toFixed(2));
  const [how, setHow] = useState<"verified" | "estimated" | "unknown">(status === "unknown" ? "verified" : status);
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const save = () => {
    setErr(null);
    start(async () => {
      const r = await setCostAction(itemId, code, amount, how);
      if (!r.ok) { setErr(r.error); return; }
      setOpen(false); router.refresh();
    });
  };
  if (!open) return <Button type="button" variant="secondary" className="w-full" onClick={() => setOpen(true)}>{status === "unknown" ? "Enter what it cost" : "Change cost"}</Button>;
  return (
    <div className="space-y-3 rounded-2xl bg-ivory-deep p-3">
      <Chips label="How sure are you" clearable={false} value={how} onChange={(v) => setHow(v ?? "verified")}
        options={[{ value: "verified", label: "I have the receipt" }, { value: "estimated", label: "My best guess" }, { value: "unknown", label: "I don't know yet" }] as const} />
      {how !== "unknown" && (
        <Field label="What this one item cost" hint="Include its share of shipping and tax if you know it.">
          <Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="12.50" autoComplete="off" />
        </Field>
      )}
      {how === "unknown" && <p className="text-sm text-charcoal-soft">That&apos;s fine. It will show as unknown, never as $0, and profit for this item stays blank until you know.</p>}
      <ErrorNote>{err}</ErrorNote>
      <div className="flex gap-2">
        <Button type="button" onClick={save} disabled={busy} className="flex-1">{busy ? "Saving…" : "Save cost"}</Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
      </div>
    </div>
  );
}

/** Give an item that only has a quick name a real product, plus size and color. */
export function LinkProduct({ itemId, code, recent, brands, categories, quick }: {
  itemId: string; code: string; recent: ProductPick[]; brands: string[]; categories: string[]; quick: { name?: string; brand?: string; category?: string; size?: string };
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<ProductChoice | null>(null);
  const [variant, setVariant] = useState({ variantId: null as string | null, size: quick.size ?? "", color: "" });
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const save = () => {
    setErr(null);
    if (!choice) { setErr("Pick a product, or create a new one."); return; }
    start(async () => {
      const r = await linkProductAction(itemId, code, { productId: choice.existing?.id ?? null, newProduct: choice.draft ?? null, ...variant });
      if (!r.ok) { setErr(r.error); return; }
      setOpen(false); router.refresh();
    });
  };
  if (!open) return <Button type="button" variant="secondary" className="w-full" onClick={() => { setOpen(true); if (quick.name || quick.brand) setChoice({ draft: { name: quick.name ?? "", brand: quick.brand ?? "", category: quick.category ?? "", photoTemplate: "apparel" } }); }}>Match it to a product</Button>;
  return (
    <div className="space-y-4 rounded-2xl bg-ivory-deep p-3">
      <ProductChooser value={choice} onChange={(c) => { setChoice(c); setVariant({ variantId: null, size: quick.size ?? "", color: "" }); }} recent={recent} brands={brands} categories={categories} />
      {choice && <VariantPicker variants={choice.existing?.variants ?? []} value={variant} onChange={setVariant} sizes={COMMON_SIZES} />}
      <ErrorNote>{err}</ErrorNote>
      <div className="flex gap-2">
        <Button type="button" onClick={save} disabled={busy} className="flex-1">{busy ? "Saving…" : "Save"}</Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
      </div>
    </div>
  );
}

export function AddPhotos({ code }: { code: string }) {
  const router = useRouter();
  const [files, setFiles] = useState<File[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setErr(null); setBusy(true);
    const r = await uploadPhotosFor(code, files, (d, t) => setProgress(d < t ? `Saving photo ${d + 1} of ${t}…` : null));
    setBusy(false); setProgress(null);
    if (r.failed) setErr(r.error ?? "A photo didn't save. Please try again.");
    if (r.saved) { setFiles([]); router.refresh(); }
  };
  return (
    <div className="space-y-3">
      <PhotoInput files={files} onChange={setFiles} />
      {files.length > 0 && <Button type="button" onClick={save} disabled={busy} className="w-full">{busy ? progress ?? "Saving…" : `Save ${files.length} ${files.length === 1 ? "photo" : "photos"}`}</Button>}
      <ErrorNote>{err}</ErrorNote>
    </div>
  );
}

/** For an item that has a product but no size yet: pick one of the product's sizes and colors, or type a new one. One tap from the "things left" card. */
export function SetSize({ itemId, code, productId, variants }: { itemId: string; code: string; productId: string; variants: { id: string; size: string; color: string }[] }) {
  const router = useRouter();
  const [variant, setVariant] = useState({ variantId: null as string | null, size: "", color: "" });
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const save = () => {
    setErr(null);
    if (!variant.variantId && !variant.size.trim()) { setErr("Pick a size, or type one."); return; }
    start(async () => {
      const r = await linkProductAction(itemId, code, { productId, ...variant });
      if (!r.ok) { setErr(r.error); return; }
      router.refresh();
    });
  };
  return (
    <div className="space-y-3 rounded-2xl bg-ivory-deep p-3">
      <VariantPicker variants={variants} value={variant} onChange={setVariant} sizes={COMMON_SIZES} />
      <ErrorNote>{err}</ErrorNote>
      <Button type="button" onClick={save} disabled={busy} className="w-full">{busy ? "Saving…" : "Save size"}</Button>
    </div>
  );
}
