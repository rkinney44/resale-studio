"use client";
// Small client pieces shared by the inventory, add, scan and Get Organized screens.
import { enqueuePhoto, getQueue, settled } from "@/lib/offline";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { Camera, Check, ImagePlus, MapPin, Search, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { classifyScan } from "@/lib/codes";
import { Button, Input, Textarea } from "@/components/ui";
import { fmtCents, parseCents } from "@/lib/money";
import { Scanner } from "@/components/scanner";
import type { ProductPick } from "@/server/inventory";
import { checkBinAction, productPickAction, searchProductsAction, type NewProductDraft } from "./actions";
import { PHOTO_TEMPLATES } from "./shared";
import { LabeledOnline, OnlineNote, type OnlineState } from "./online";

export type Variant = { id: string; size: string; color: string };
export type PickedProduct = ProductPick & { variants: Variant[] };
export type ProductChoice = { existing: PickedProduct; draft?: undefined } | { draft: NewProductDraft; existing?: undefined };

/** Tap-to-choose chips. Tapping the chosen one again clears it when `clearable`. */
export function Chips<T extends string>({ options, value, onChange, label, clearable = true, className }: {
  options: readonly { value: T; label: string }[] | readonly T[]; value: T | null | ""; onChange: (v: T | null) => void; label: string; clearable?: boolean; className?: string;
}) {
  const opts = (options as readonly (T | { value: T; label: string })[]).map((o) => (typeof o === "string" ? { value: o, label: o } : o));
  return (
    <div role="group" aria-label={label} className={cn("flex flex-wrap gap-2", className)}>
      {opts.map((o) => {
        const on = o.value === value;
        return (
          <button key={o.value} type="button" aria-pressed={on} onClick={() => onChange(on && clearable ? null : o.value)}
            className={cn("inline-flex min-h-11 items-center gap-1.5 rounded-full border px-4 text-[15px] transition active:scale-[0.97]",
              on ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper text-charcoal hover:border-taupe")}>
            {on && <Check className="h-4 w-4" aria-hidden />}{o.label}
          </button>
        );
      })}
    </div>
  );
}

export function ErrorNote({ children }: { children: React.ReactNode }) {
  if (!children) return null;
  return <p role="alert" className="rounded-2xl bg-rose-soft px-4 py-3 text-sm text-rose">{children}</p>;
}

/**
 * Choose a shelf or bin by scanning its label or typing its code. Once chosen it stays put until changed,
 * so a run of items can go into the same bin without scanning it every time.
 */
export function BinPicker({ value, onChange, onOtherCode, optionalNote = true }: {
  value: { code: string } | null; onChange: (bin: { id: string; code: string } | null) => void;
  /** called when something that isn't a bin is scanned here (an item label, a barcode) */
  onOtherCode?: (code: string) => void; optionalNote?: boolean;
}) {
  const [err, setErr] = useState<{ text: string; missing?: string } | null>(null);
  const [busy, start] = useTransition();
  const scan = (raw: string) => {
    const c = classifyScan(raw);
    if (c.kind !== "location" && c.kind !== "unknown" && onOtherCode) { onOtherCode(raw); return; }
    setErr(null);
    start(async () => {
      const r = await checkBinAction(raw);
      if (r.ok) onChange({ id: r.data.id, code: r.data.code });
      else setErr({ text: r.error, missing: /no bin called/i.test(r.error) ? c.value.toUpperCase() : undefined });
    });
  };
  if (value) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-2xl border border-sage bg-sage-soft px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <MapPin className="h-5 w-5 shrink-0 text-sage-deep" aria-hidden />
          <div className="min-w-0"><div className="text-xs text-sage-deep">Going into</div><div className="truncate font-display text-2xl leading-tight">{value.code}</div></div>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => onChange(null)}>Change</Button>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <Scanner onScan={scan} placeholder="Scan or type a shelf or bin" paused={busy} />
      {busy && <p className="text-sm text-charcoal-soft">Checking…</p>}
      {err && (
        <ErrorNote>
          {err.text}{" "}
          {err.missing && <Link className="font-semibold underline" href={`/locations?new=${encodeURIComponent(err.missing)}`}>Add {err.missing}</Link>}
        </ErrorNote>
      )}
      {optionalNote && !err && <p className="text-sm text-taupe-deep">You can skip this and shelve it later from Scan.</p>}
    </div>
  );
}

/** Take or choose photos. They are held here until the item is saved, then uploaded untouched. */
export function PhotoInput({ files, onChange, max = 8 }: { files: File[]; onChange: (f: File[]) => void; max?: number }) {
  const urls = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  const add = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (picked.length) onChange([...files, ...picked].slice(0, max));
  };
  const tile = "flex min-h-14 flex-1 cursor-pointer items-center justify-center gap-2 rounded-2xl border border-taupe-soft bg-paper px-4 text-[15px] font-medium transition hover:border-taupe active:scale-[0.98] focus-within:outline focus-within:outline-2 focus-within:outline-sage-deep";
  return (
    <div className="space-y-3">
      {files.length > 0 && (
        <ul className="grid grid-cols-4 gap-2">
          {files.map((f, i) => (
            <li key={urls[i]} className="relative aspect-square overflow-hidden rounded-2xl bg-ivory-deep">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={urls[i]} alt={`Photo ${i + 1} to save`} className="h-full w-full object-cover" />
              <button type="button" aria-label={`Remove photo ${i + 1}`} onClick={() => onChange(files.filter((_, j) => j !== i))}
                className="absolute right-1 top-1 flex h-8 w-8 items-center justify-center rounded-full bg-charcoal/80 text-ivory"><X className="h-4 w-4" /></button>
            </li>
          ))}
        </ul>
      )}
      {files.length < max && (
        <div className="flex gap-2">
          <label className={tile}><Camera className="h-5 w-5" aria-hidden />Take a photo
            <input type="file" accept="image/*" capture="environment" className="sr-only" onChange={add} /></label>
          <label className={tile}><ImagePlus className="h-5 w-5" aria-hidden />Choose
            <input type="file" accept="image/*" multiple className="sr-only" onChange={add} /></label>
        </div>
      )}
    </div>
  );
}

/**
 * Save photos for an item through the waiting-work queue: each one is first kept on this device, then uploaded, so a slow
 * or dropped connection never loses a photo and nothing has to be added again. Returns how many reached the server now;
 * `failed` counts the ones still waiting (they finish by themselves) or refused, with the reason in `error`.
 */
export async function uploadPhotosFor(code: string, files: File[], onProgress?: (done: number, total: number) => void): Promise<{ saved: number; failed: number; error: string | null }> {
  let saved = 0, failed = 0, error: string | null = null;
  for (let i = 0; i < files.length; i++) {
    onProgress?.(i, files.length);
    try {
      const job = await enqueuePhoto({ file: files[i], itemCode: code, shot: "other", shotLabel: "Photo", source: "inventory" });
      const state = await settled(job.id, 60_000);
      if (state === "sent") saved++;
      else if (state === "failed") { failed++; error = `${getQueue().snapshot().jobs.find((j) => j.id === job.id)?.lastError ?? "A photo couldn't be saved."} It's still on this device: open Photos to see the waiting list.`; }
      else { failed++; error = "No connection right now. The photo is kept on this device and will upload by itself when you're back online. You don't need to add it again."; }
    } catch (e) { failed++; error = e instanceof Error && e.name === "QueueFullError" ? `${e.message} This photo was NOT saved.` : "A photo couldn't be kept on this device, so it wasn't saved. Please add it again from the item's page."; }
  }
  onProgress?.(files.length, files.length);
  return { saved, failed, error };
}

const blankDraft = (upc?: string): NewProductDraft => ({ name: "", brand: "", category: "", photoTemplate: "apparel", upc: upc ?? "" });

/**
 * Pick the product once: search what's already here, or describe a new one with just a name, brand, category and photo style.
 * A new product is only created when the item is saved.
 */
export function ProductChooser({ value, onChange, recent, brands, categories, initialUpc, startNew, online }: {
  value: ProductChoice | null; onChange: (v: ProductChoice | null) => void; recent: ProductPick[]; brands: string[]; categories: string[]; initialUpc?: string; startNew?: boolean;
  /** what an online barcode lookup found, for the "Found online, please check" marks */
  online?: OnlineState | null;
}) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<ProductPick[] | null>(null);
  const [creating, setCreating] = useState(!!startNew);
  const [retailEdit, setRetailEdit] = useState<string | null>(null); // what she typed in the retail price, once she types
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const seq = useRef(0);

  useEffect(() => {
    const text = q.trim();
    if (!text) return;
    const mine = ++seq.current;
    const timer = setTimeout(async () => {
      const r = await searchProductsAction(text);
      if (mine === seq.current) setResults(r.ok ? r.data : []);
    }, 220);
    return () => clearTimeout(timer);
  }, [q]);

  const pick = (p: ProductPick) => {
    setErr(null);
    start(async () => {
      const r = await productPickAction(p.id);
      if (r.ok) onChange({ existing: r.data }); else setErr(r.error);
    });
  };

  if (value?.existing) {
    const p = value.existing;
    return (
      <div className="flex items-center justify-between gap-3 rounded-2xl border border-taupe-soft bg-paper px-4 py-3">
        <div className="min-w-0">
          <div className="truncate font-medium">{p.name}</div>
          <div className="truncate text-sm text-charcoal-soft">{[p.brand, p.category, p.product_code].filter(Boolean).join(" · ")}</div>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => { onChange(null); setCreating(false); setQ(""); }}>Change</Button>
      </div>
    );
  }

  if (creating || value?.draft) {
    const d = value?.draft ?? blankDraft(initialUpc);
    const set = (patch: Partial<NewProductDraft>) => onChange({ draft: { ...d, ...patch } });
    const onlineHere = !!online && !!d.upc && online.upc === d.upc;
    const found = onlineHere && online.state === "found" ? online.prefill : null;
    // the mark stays while the value is still exactly what was found; once she changes it, it's hers
    const is = (k: "name" | "brand" | "category" | "model" | "description", v: string | undefined | null) => !!found?.[k] && (v ?? "") === found[k];
    return (
      <div className="space-y-3 rounded-2xl border border-taupe-soft bg-paper p-4">
        <div className="flex items-center justify-between">
          <span className="font-medium">New product</span>
          <button type="button" className="min-h-11 px-2 text-sm text-charcoal-soft underline" onClick={() => { setCreating(false); onChange(null); }}>Pick an existing one instead</button>
        </div>
        {onlineHere && <OnlineNote online={online} />}
        <LabeledOnline label="Name" found={is("name", d.name)}><Input value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder="Floral wrap dress" autoComplete="off" /></LabeledOnline>
        <div className={cn("grid gap-3", found ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-2")}>
          <LabeledOnline label="Brand" found={is("brand", d.brand)}><Input value={d.brand ?? ""} onChange={(e) => set({ brand: e.target.value })} list="rs-brands" autoComplete="off" /></LabeledOnline>
          <LabeledOnline label="Category" found={is("category", d.category)}><Input value={d.category ?? ""} onChange={(e) => set({ category: e.target.value })} list="rs-categories" autoComplete="off" /></LabeledOnline>
        </div>
        {(found?.model || d.model) && (
          <LabeledOnline label="Model or style number" found={is("model", d.model)}><Input value={d.model ?? ""} onChange={(e) => set({ model: e.target.value })} autoComplete="off" /></LabeledOnline>
        )}
        {(found?.description || d.description) && (
          <LabeledOnline label="Description" found={is("description", d.description)}><Textarea value={d.description ?? ""} onChange={(e) => set({ description: e.target.value })} rows={3} /></LabeledOnline>
        )}
        {(found?.retailCents != null || d.retailCents != null) && (
          <LabeledOnline label="Original retail price" found={found?.retailCents != null && d.retailCents === found.retailCents}>
            <Input value={retailEdit ?? (d.retailCents != null ? fmtCents(d.retailCents) : "")} inputMode="decimal" autoComplete="off" className="w-40"
              onChange={(e) => { setRetailEdit(e.target.value); const c = parseCents(e.target.value); set({ retailCents: c !== null && c >= 0 ? c : null }); }} />
          </LabeledOnline>
        )}
        <datalist id="rs-brands">{brands.map((b) => <option key={b} value={b} />)}</datalist>
        <datalist id="rs-categories">{categories.map((c) => <option key={c} value={c} />)}</datalist>
        <div>
          <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Photo style</span>
          <Chips label="Photo style" options={PHOTO_TEMPLATES} value={(d.photoTemplate ?? "apparel") as (typeof PHOTO_TEMPLATES)[number]["value"]} clearable={false} onChange={(v) => set({ photoTemplate: v ?? "apparel" })} />
        </div>
        {d.upc ? <p className="text-sm text-charcoal-soft">Barcode {d.upc} will be saved with it, so next time a scan finds it.</p> : null}
      </div>
    );
  }

  const list = results ?? recent;
  return (
    <div className="space-y-3">
      <div className="relative">
        <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-taupe" aria-hidden />
        <Input value={q} onChange={(e) => { setQ(e.target.value); if (!e.target.value.trim()) { seq.current++; setResults(null); } }} placeholder="Search your products" aria-label="Search your products" className="pl-12" autoComplete="off" />
      </div>
      <ErrorNote>{err}</ErrorNote>
      {list.length > 0 && (
        <ul className="space-y-2" aria-label={results ? "Matching products" : "Recently used products"}>
          {!results && <li className="text-sm text-taupe-deep">Recent</li>}
          {list.map((p) => (
            <li key={p.id}>
              <button type="button" disabled={busy} onClick={() => pick(p)} className="flex min-h-14 w-full items-center justify-between gap-3 rounded-2xl border border-taupe-soft bg-paper px-4 py-2 text-left transition hover:border-taupe active:scale-[0.99] disabled:opacity-60">
                <span className="min-w-0"><span className="block truncate font-medium">{p.name}</span><span className="block truncate text-sm text-charcoal-soft">{[p.brand, p.category].filter(Boolean).join(" · ") || p.product_code}</span></span>
                <span className="shrink-0 text-sm text-sage-deep">Use</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {results && results.length === 0 && <p className="text-sm text-charcoal-soft">Nothing matches &ldquo;{q.trim()}&rdquo; yet.</p>}
      <Button type="button" variant="secondary" className="w-full" onClick={() => { setCreating(true); onChange({ draft: { ...blankDraft(initialUpc), name: results && results.length === 0 ? q.trim() : "" } }); }}>
        New product
      </Button>
    </div>
  );
}

/** Size and color for one item: tap one the product already has, or type a new one. */
export function VariantPicker({ variants, value, onChange, sizes, found }: {
  variants: Variant[]; value: { variantId: string | null; size: string; color: string }; onChange: (v: { variantId: string | null; size: string; color: string }) => void; sizes: readonly string[];
  /** size and color an online barcode lookup found, marked "Found online, please check" while unchanged */
  found?: { size: string | null; color: string | null } | null;
}) {
  const label = (v: Variant) => [v.size, v.color].filter(Boolean).join(" · ") || "No size or color";
  return (
    <div className="space-y-3">
      {variants.length > 0 && (
        <Chips label={variants.length > 40 ? `Sizes and colors this product already has (first 40 of ${variants.length}; type below for the others)` : "Sizes and colors this product already has"} options={variants.slice(0, 40).map((v) => ({ value: v.id, label: label(v) }))} value={value.variantId}
          onChange={(id) => { const v = variants.find((x) => x.id === id); onChange(v ? { variantId: v.id, size: v.size, color: v.color } : { variantId: null, size: "", color: "" }); }} />
      )}
      <div className={cn("grid gap-3", found?.size || found?.color ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-2")}>
        <LabeledOnline label={variants.length ? "Or a new size" : "Size"} found={!value.variantId && !!found?.size && value.size === found.size}>
          <Input value={value.variantId ? "" : value.size} onChange={(e) => onChange({ variantId: null, size: e.target.value, color: value.variantId ? "" : value.color })} list="rs-sizes" autoComplete="off" autoCapitalize="characters" placeholder="M" />
        </LabeledOnline>
        <LabeledOnline label={variants.length ? "and color" : "Color"} found={!value.variantId && !!found?.color && value.color === found.color}>
          <Input value={value.variantId ? "" : value.color} onChange={(e) => onChange({ variantId: null, size: value.variantId ? "" : value.size, color: e.target.value })} autoComplete="off" placeholder="Sage" />
        </LabeledOnline>
      </div>
      <datalist id="rs-sizes">{sizes.map((s) => <option key={s} value={s} />)}</datalist>
    </div>
  );
}
