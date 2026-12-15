"use client";
// The guided floor screen: Scan item, Photograph, Confirm details, Apply label, Scan bin, Done.
// One screen, no page changes between steps, big targets for one hand, and it moves itself along.
// Used on Add Item (starting from a product) and on Get Organized (starting from a preprinted label).
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Camera, Check, ImagePlus, MapPin, Package, RotateCcw, Tag } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button, Card, Field, Input, buttonClass } from "@/components/ui";
import { Scanner, scanFeedback } from "@/components/scanner";
import type { ProductPick } from "@/server/inventory";
import { moveItemsAction } from "../inventory/actions";
import { COMMON_SIZES, CONDITIONS } from "../inventory/shared";
import { Chips, ErrorNote, PhotoInput, ProductChooser, VariantPicker, uploadPhotosFor, type PickedProduct, type ProductChoice } from "../inventory/ui";
import { applyPrefill, useOnlineLookup } from "../inventory/online";
import { floorSaveAction, floorScanAction, undoLastAction } from "./actions";

type Step = "scan" | "photo" | "details" | "label" | "bin" | "done";
const STEPS: { key: Step; label: string }[] = [
  { key: "scan", label: "Scan" }, { key: "photo", label: "Photo" }, { key: "details", label: "Details" },
  { key: "label", label: "Label" }, { key: "bin", label: "Bin" }, { key: "done", label: "Done" },
];
type Condition = (typeof CONDITIONS)[number]["value"];
type Note = { tone: "amber" | "rose" | "sage"; text: string; href?: string; link?: string };
type Saved = { id: string; code: string; name: string; bin: string | null; fresh: boolean; photos: number; photoError: string | null; uploading: boolean };
const TONE = { sage: "bg-sage-soft text-sage-deep", amber: "bg-amber-soft text-[#8a6420]", rose: "bg-rose-soft text-rose" };
const CHEERS = ["Nice.", "Got it.", "On the shelf.", "One more done.", "Lovely."];
const ADVANCE_MS = 1800;

export type FloorFlowProps = {
  mode: "add" | "recovery";
  initialLabel?: string | null; initialProduct?: PickedProduct | null; newUpc?: string;
  recent: ProductPick[]; brands: string[]; categories: string[];
  labelsWaiting: number; canPhoto: boolean;
};

/** The strip that never leaves the screen: where you are in the six steps. */
function ProgressStrip({ step, skipped }: { step: Step; skipped: Step[] }) {
  const at = STEPS.findIndex((s) => s.key === step);
  return (
    <ol aria-label="Steps for this item" className="sticky top-0 z-20 -mx-4 flex gap-1 border-b border-taupe-soft/70 bg-ivory/95 px-4 py-2 backdrop-blur">
      {STEPS.map((s, i) => {
        const state = i < at ? "done" : i === at ? "now" : "todo";
        const skip = skipped.includes(s.key) && state !== "now";
        return (
          <li key={s.key} aria-current={state === "now" ? "step" : undefined}
            className={cn("flex min-h-9 flex-1 flex-col items-center justify-center rounded-xl px-0.5 text-[11px] font-medium leading-tight transition sm:text-xs",
              state === "now" ? "bg-charcoal text-ivory" : state === "done" ? "bg-sage-soft text-sage-deep" : "bg-paper text-taupe-deep", skip && "opacity-50")}>
            <span className="flex items-center gap-0.5">{state === "done" && !skip && <Check className="h-3 w-3" aria-hidden />}{s.label}</span>
            <span className="sr-only">{state === "done" ? (skip ? ", skipped" : ", done") : state === "now" ? ", current step" : ", coming up"}</span>
          </li>
        );
      })}
    </ol>
  );
}

export function FloorFlow({ mode, initialLabel, initialProduct, newUpc, recent, brands, categories, labelsWaiting, canPhoto }: FloorFlowProps) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("scan");
  // null = nothing scanned yet; "new" = the app makes a number when she saves; otherwise the scanned preprinted label
  const [label, setLabel] = useState<string | "new" | null>(null);
  const [choice, setChoice] = useState<ProductChoice | null>(initialProduct ? { existing: initialProduct } : newUpc ? { draft: { name: "", brand: "", category: "", photoTemplate: "apparel", upc: newUpc } } : null);
  const [useProduct, setUseProduct] = useState(mode === "add");
  const [variant, setVariant] = useState({ variantId: null as string | null, size: "", color: "" });
  const [condition, setCondition] = useState<Condition | null>(mode === "add" ? "new_with_tags" : null);
  const [defects, setDefects] = useState("");
  const [name, setName] = useState("");
  const [brand, setBrand] = useState<string | null>(null);
  const [otherBrand, setOtherBrand] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [size, setSize] = useState<string | null>(null);
  const [otherSize, setOtherSize] = useState("");
  const [sameNext, setSameNext] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [bin, setBin] = useState<{ id?: string; code: string } | null>(null);     // stays chosen for the next items
  const [lot, setLot] = useState<{ id: string; code: string } | null>(null);     // stays chosen for the next items
  const [saved, setSaved] = useState<Saved | null>(null);                        // the item being finished right now
  const [last, setLast] = useState<Saved | null>(null);                          // the most recent finished item, for Undo
  const [note, setNote] = useState<Note | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [count, setCount] = useState(0);
  const [waiting, setWaiting] = useState(labelsWaiting);
  const booted = useRef(false);
  const uploads = useRef<Promise<void>>(Promise.resolve());
  // mirrors of the latest state, for scans that finish after the screen has already moved on
  const stepRef = useRef(step), labelRef = useRef(label), savedRef = useRef(saved);
  useEffect(() => { stepRef.current = step; labelRef.current = label; savedRef.current = saved; });
  const top = useRef<HTMLDivElement>(null);

  // a new store barcode: look it up online once and fill what is still empty (she checks it before saving)
  const online = useOnlineLookup(choice?.draft?.upc || null, (v, upc) => {
    if (v.state === "own") { setChoice((c) => (c?.draft?.upc === upc ? { existing: v.product } : c)); return; }
    if (v.state !== "found") return;
    setChoice((c) => (c?.draft && c.draft.upc === upc ? { draft: applyPrefill(c.draft, v.prefill) } : c));
    setVariant((x) => (x.variantId || x.size || x.color ? x : { variantId: null, size: v.prefill.size ?? "", color: v.prefill.color ?? "" }));
  });
  const onlineFound = online?.state === "found" ? online.prefill : null;

  const go = useCallback((s: Step) => { setStep(s); setErr(null); top.current?.scrollIntoView({ block: "start", behavior: "smooth" }); }, []);
  const skipped: Step[] = [...(canPhoto ? [] : ["photo" as Step]), ...(label && label !== "new" ? ["label" as Step] : []), ...(bin && step !== "bin" ? ["bin" as Step] : [])];

  const afterScanStep = useCallback(() => go(canPhoto ? "photo" : "details"), [canPhoto, go]);

  /** Clear what belongs to one item. The product, the bin and the purchase stay for the next one. */
  const nextItem = useCallback(() => {
    setLabel(null); setFiles([]); setSaved(null); setErr(null); setNote(null); setDefects(""); setVariant({ variantId: null, size: "", color: "" });
    if (mode === "recovery" && !sameNext) { setChoice(null); setUseProduct(false); setName(""); setBrand(null); setOtherBrand(""); setCategory(null); setSize(null); setOtherSize(""); setCondition(null); }
    go("scan");
  }, [mode, sameNext, go]);

  const place = async (item: Saved, raw: string) => {
    setBusy("Putting it away…"); setErr(null);
    try {
      const r = await moveItemsAction([item.id], raw);
      if (!r.ok) { scanFeedback("error"); setErr(r.error); return; }
      setBin({ id: r.data.locationId, code: r.data.locationCode });
      const done = { ...item, bin: r.data.locationCode };
      setSaved(done); setLast(done); go("done");
    } catch { setErr("That didn't go through. Check your connection and scan the bin again."); }
    finally { setBusy(null); }
  };

  const scan = async (raw: string) => {
    setNote(null); setErr(null); setBusy("Checking…");
    try {
      const r = await floorScanAction(raw);
      if (!r.ok) { scanFeedback("error"); setNote({ tone: "rose", text: r.error }); return; }
      const d = r.data, at = stepRef.current, item = savedRef.current;
      if (d.kind === "bin") {
        if (at === "bin" && item) { setBusy(null); await place(item, d.bin.code); return; }
        setBin(d.bin); setNote({ tone: "sage", text: `Everything you save now goes into ${d.bin.code}.` });
      } else if (d.kind === "purchase") {
        setLot({ id: d.id, code: d.code }); setNote({ tone: "sage", text: `Items you save now are tied to purchase ${d.code}.` });
      } else if (d.kind === "product" || d.kind === "new_barcode") {
        if (d.kind === "product") {
          setChoice({ existing: d.product });
          if (d.lastCondition && CONDITIONS.some((c) => c.value === d.lastCondition)) setCondition(d.lastCondition as Condition);
        } else setChoice({ draft: { name: "", brand: "", category: "", photoTemplate: "apparel", upc: d.upc } });
        setUseProduct(true);
        if (at !== "scan") return;
        // with printed labels waiting she still needs to scan one; without, the app makes the number and we move on
        if (labelRef.current || waiting === 0) { if (!labelRef.current) setLabel("new"); afterScanStep(); }
        else setNote({ tone: "sage", text: d.kind === "product" ? `${d.product.name}: everything known is filled in. Now scan a blank label, or tap "No label yet".` : "New barcode. You'll name it once. Now scan a blank label, or tap \"No label yet\"." });
      } else if (d.kind === "label") {
        if (at !== "scan") { setNote({ tone: "amber", text: "Finish this item first, then scan the next label." }); return; }
        if (d.state === "ready") { setLabel(d.code); afterScanStep(); }
        else if (d.state === "in_use") { scanFeedback("error"); setNote({ tone: "amber", text: `${d.code} is already on ${d.label ? `"${d.label}"` : "another item"}. Grab the next label.`, href: `/inventory/${d.code}`, link: "Open it" }); }
        else { scanFeedback("error"); setNote({ tone: "amber", text: `${d.code} hasn't been made in this app yet, so it can't be used.`, href: "/labels/blank", link: "Print a roll of labels" }); }
      } else { scanFeedback("error"); setNote({ tone: "amber", text: at === "bin" ? "That isn't a shelf or bin label. Scan the label on the bin." : d.message }); }
    } catch { setNote({ tone: "rose", text: "That scan didn't go through. Check your connection and scan it again." }); }
    finally { setBusy(null); }
  };

  // arriving with a label already scanned somewhere else in the app
  useEffect(() => {
    if (initialLabel && !booted.current) { booted.current = true; void scan(initialLabel); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialLabel]);

  // the done card moves on by itself
  useEffect(() => {
    if (step !== "done") return;
    const t = setTimeout(nextItem, ADVANCE_MS);
    return () => clearTimeout(t);
  }, [step, nextItem]);

  const onPhoto = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!picked.length) return;
    setFiles((f) => [...f, ...picked].slice(0, 8));
    go("details"); // straight on; more photos can be added on the next step
  };

  const save = async () => {
    if (!label) return;
    setErr(null);
    if (useProduct) {
      if (!choice) { setErr("Pick a product, or describe a new one."); return; }
      if (choice.draft && !choice.draft.name.trim()) { setErr("Give the new product a name."); return; }
    }
    setBusy("Saving…");
    try {
      const r = await floorSaveAction({
        labelCode: label === "new" ? null : label,
        ...(useProduct && choice ? { productId: choice.existing?.id ?? null, newProduct: choice.draft ?? null, ...variant } : { quick: { name, brand: otherBrand.trim() || brand || "", category: category ?? "", size: otherSize.trim() || size || "" } }),
        condition, defects, lotId: lot?.id ?? null, binCode: bin?.code ?? null,
      });
      if (!r.ok) { scanFeedback("error"); setErr(r.error); return; }
      const item: Saved = { id: r.data.id, code: r.data.item_code, name: r.data.name, bin: r.data.locationCode, fresh: !r.data.activated, photos: 0, photoError: null, uploading: files.length > 0 };
      setSaved(item); setLast(item); setCount((c) => c + 1);
      if (r.data.activated) setWaiting((w) => Math.max(0, w - 1));
      if (r.data.product) setChoice({ existing: r.data.product }); // a product made just now is known from here on
      // photos go up in the background through the app's normal upload path; the next steps don't wait for them
      if (files.length) {
        const mine = files;
        uploads.current = uploads.current.then(async () => {
          const up = await uploadPhotosFor(item.code, mine);
          const patch = (s: Saved | null) => (s && s.id === item.id ? { ...s, photos: up.saved, photoError: up.failed ? up.error : null, uploading: false } : s);
          setSaved(patch); setLast(patch);
        });
      }
      go(item.fresh ? "label" : item.bin ? "done" : "bin");
      router.refresh(); // progress numbers elsewhere on the page
    } catch { setErr("That didn't go through. Check your connection and try again. Nothing was saved twice."); }
    finally { setBusy(null); }
  };

  const undo = async () => {
    if (!last) return;
    setBusy("Undoing…"); setErr(null);
    try {
      await uploads.current; // let a photo that is still on its way land first, so it is removed too
      const r = await undoLastAction(last.id);
      if (!r.ok) { setNote({ tone: "rose", text: r.error }); return; }
      setNote({ tone: "sage", text: r.data.mode === "label_released" ? `${r.data.itemCode} is undone. That label is unused again, so you can scan it onto the right item.` : `${r.data.itemCode} is undone. That number is retired and won't be used again.` });
      if (r.data.mode === "label_released") setWaiting((w) => w + 1);
      setCount((c) => Math.max(0, c - 1)); setLast(null);
      if (saved?.id === last.id) { setSaved(null); setLabel(null); setFiles([]); go("scan"); }
      router.refresh();
    } catch { setNote({ tone: "rose", text: "Undo didn't go through. Check your connection and try again." }); }
    finally { setBusy(null); }
  };

  const noteBox = note && (
    <div role="status" aria-live="assertive" className={cn("animate-pop rounded-2xl px-4 py-3 text-[15px] font-medium", TONE[note.tone])}>
      {note.text} {note.href && <Link href={note.href} target="_blank" className="font-semibold underline">{note.link}</Link>}
    </div>
  );
  const sticky = (bin || lot) && (
    <div className="flex flex-wrap gap-2 text-sm">
      {bin && <span className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-sage-soft pl-3 pr-1 text-sage-deep"><MapPin className="h-4 w-4" aria-hidden />Going into <strong className="font-semibold">{bin.code}</strong>
        <button type="button" className="min-h-11 rounded-full px-3 font-medium underline" onClick={() => setBin(null)}>Change</button></span>}
      {lot && <span className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-blush-soft pl-3 pr-1 text-blush-deep"><Package className="h-4 w-4" aria-hidden />Purchase <strong className="font-semibold">{lot.code}</strong>
        <button type="button" className="min-h-11 rounded-full px-3 font-medium underline" onClick={() => setLot(null)}>Clear</button></span>}
    </div>
  );
  const lastCard = last && step === "scan" && (
    <Card className="flex items-center justify-between gap-3 border-sage bg-sage-soft py-3" role="status">
      <div className="min-w-0">
        <div className="text-sm text-sage-deep">{CHEERS[count % CHEERS.length]} {count > 1 ? `${count} done this session.` : ""}</div>
        <div className="truncate font-medium"><span className="tabular-nums" data-testid="floor-saved-code">{last.code}</span> · {last.name}{last.bin ? ` · in ${last.bin}` : " · no shelf yet"}</div>
        {last.uploading && <div className="text-sm text-charcoal-soft">Saving its photo…</div>}
        {last.photoError && <div className="text-sm text-[#8a6420]">Saved, but a photo didn&rsquo;t make it: {last.photoError}</div>}
      </div>
      <Button type="button" variant="secondary" size="sm" onClick={undo} disabled={!!busy}><RotateCcw className="h-4 w-4" aria-hidden />Undo</Button>
    </Card>
  );

  return (
    <div className="space-y-4" ref={top}>
      <ProgressStrip step={step} skipped={skipped} />

      {step === "scan" && (
        <>
          {lastCard}
          <Card className="space-y-3">
            <h3 className="font-display text-2xl leading-tight">{mode === "recovery" ? (count ? "Next one: stick a label on it and scan it" : "Stick a label on something, then scan it") : choice?.existing ? "Scan a blank label for the next one" : "Scan the tag's barcode, or a blank label"}</h3>
            <p className="text-charcoal-soft">
              {waiting > 0 ? `${waiting.toLocaleString()} printed ${waiting === 1 ? "label is" : "labels are"} ready to use.` : "No printed labels are waiting, so the app will make a number for each item."}
              {mode === "add" && choice?.existing ? ` Adding more of ${choice.existing.name}.` : ""}
            </p>
            <Scanner onScan={(c) => void scan(c)} placeholder={mode === "recovery" ? "Scan the item's label" : "Scan a label or a tag barcode"} paused={!!busy} />
            {busy && <p className="text-sm text-charcoal-soft" aria-live="polite">{busy}</p>}
            {noteBox}
            <Button type="button" variant="secondary" size="lg" className="w-full" disabled={!!busy} onClick={() => { setLabel("new"); setNote(null); afterScanStep(); }}>
              <Tag className="h-5 w-5" aria-hidden />No label yet: make a new number
            </Button>
            {sticky}
            {mode === "add" && choice?.existing && <button type="button" className="min-h-11 text-sm font-medium text-charcoal-soft underline" onClick={() => setChoice(null)}>Add a different product instead</button>}
          </Card>
        </>
      )}

      {step === "photo" && (
        <Card className="animate-rise space-y-3">
          <h3 className="font-display text-2xl leading-tight">Take a photo</h3>
          <p className="text-charcoal-soft">One clear photo is plenty for now. It is saved exactly as taken.</p>
          <label className={cn(buttonClass("primary", "lg", "w-full"), "min-h-28 cursor-pointer flex-col gap-2 text-lg focus-within:outline focus-within:outline-2 focus-within:outline-sage-deep")}>
            <Camera className="h-9 w-9" aria-hidden />Open the camera
            <input type="file" accept="image/*" capture="environment" className="sr-only" onChange={onPhoto} />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className={cn(buttonClass("secondary", "lg"), "cursor-pointer focus-within:outline focus-within:outline-2 focus-within:outline-sage-deep")}>
              <ImagePlus className="h-5 w-5" aria-hidden />Choose one
              <input type="file" accept="image/*" multiple className="sr-only" onChange={onPhoto} />
            </label>
            <Button type="button" variant="secondary" size="lg" onClick={() => go("details")}>Skip photo</Button>
          </div>
          <button type="button" className="min-h-11 text-sm font-medium text-charcoal-soft underline" onClick={nextItem}>Cancel this item</button>
        </Card>
      )}

      {step === "details" && (
        <Card className="animate-rise space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-sm text-charcoal-soft">{label === "new" ? "New item" : "Label"}</div>
              <div className="font-display text-3xl leading-tight tabular-nums">{label === "new" ? "Number comes when you save" : label}</div>
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={nextItem} disabled={!!busy}>Cancel</Button>
          </div>

          {useProduct ? (
            <>
              {choice?.existing ? (
                <div className="rounded-2xl bg-ivory-deep px-4 py-3">
                  <div className="text-sm text-charcoal-soft">Already known, nothing to retype</div>
                  <div className="font-medium">{[choice.existing.brand, choice.existing.name].filter(Boolean).join(" · ")}</div>
                  <div className="text-sm text-charcoal-soft">{[choice.existing.category, choice.existing.product_code].filter(Boolean).join(" · ")}</div>
                  <button type="button" className="mt-1 min-h-11 text-sm font-medium underline" onClick={() => setChoice(null)}>Not this product</button>
                </div>
              ) : (
                <ProductChooser value={choice} onChange={setChoice} recent={recent} brands={brands} categories={categories} initialUpc={newUpc} online={online} />
              )}
              {choice && (
                <div><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Size and color of this one</span>
                  <VariantPicker variants={choice.existing?.variants ?? []} value={variant} onChange={setVariant} sizes={COMMON_SIZES} found={choice.draft ? onlineFound : null} /></div>
              )}
              {mode === "recovery" && <button type="button" className="min-h-11 text-sm font-medium text-charcoal-soft underline" onClick={() => { setUseProduct(false); setChoice(null); }}>Just a few words instead</button>}
            </>
          ) : (
            <>
              <Field label="What is it?" hint="A few words is plenty. You can leave anything blank.">
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Floral maxi dress" autoComplete="off" enterKeyHint="done" />
              </Field>
              {categories.length > 0 && <div><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Kind of thing</span><Chips label="Kind of thing" options={categories} value={category} onChange={setCategory} /></div>}
              <div>
                <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Brand</span>
                {brands.length > 0 && <Chips label="Brand" options={brands} value={otherBrand ? null : brand} onChange={(b) => { setBrand(b); setOtherBrand(""); }} className="mb-2" />}
                <Input value={otherBrand} onChange={(e) => { setOtherBrand(e.target.value); if (e.target.value) setBrand(null); }} placeholder={brands.length ? "Another brand" : "Brand, if you know it"} aria-label="Another brand" autoComplete="off" />
              </div>
              <div>
                <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Size</span>
                <Chips label="Size" options={COMMON_SIZES} value={otherSize ? null : size} onChange={(s) => { setSize(s); setOtherSize(""); }} className="mb-2" />
                <Input value={otherSize} onChange={(e) => { setOtherSize(e.target.value); if (e.target.value) setSize(null); }} placeholder="Another size, like 8 or 32x30" aria-label="Another size" autoComplete="off" autoCapitalize="characters" className="w-56" />
              </div>
              <button type="button" className="min-h-11 text-sm font-medium text-charcoal-soft underline" onClick={() => setUseProduct(true)}>It&rsquo;s a product I already have (or scan its tag)</button>
            </>
          )}

          <div><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Condition{mode === "recovery" ? " (optional)" : ""}</span><Chips label="Condition" options={CONDITIONS} value={condition} onChange={setCondition} /></div>
          <Field label="Anything wrong with this one? (optional)"><Input value={defects} onChange={(e) => setDefects(e.target.value)} placeholder="Small snag at the hem" autoComplete="off" maxLength={300} /></Field>

          {canPhoto && <div><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{files.length ? "Photos" : "No photo yet. Add one if it's easy."}</span><PhotoInput files={files} onChange={setFiles} max={8} /></div>}
          {sticky}
          {mode === "recovery" && (
            <label className="flex min-h-11 items-center gap-3 text-[15px]"><input type="checkbox" checked={sameNext} onChange={(e) => setSameNext(e.target.checked)} className="h-5 w-5 accent-[var(--color-sage-deep)]" />The next one is the same kind of thing (keep these details)</label>
          )}

          <ErrorNote>{err}</ErrorNote>
          <Button type="button" size="lg" className="min-h-14 w-full text-lg" onClick={save} disabled={!!busy}>{busy ?? "Save"}</Button>
          <p className="text-center text-sm text-taupe-deep">Cost, receipts and listings can all wait. Nothing here is required.</p>
        </Card>
      )}

      {step === "label" && saved && (
        <Card className="animate-pop space-y-3 border-sage bg-sage-soft" role="status" aria-live="polite">
          <p className="text-sm font-medium text-sage-deep">Saved. Now put this number on it.</p>
          <p className="font-display text-5xl leading-tight tracking-tight tabular-nums" data-testid="new-item-code">{saved.code}</p>
          <p className="text-charcoal-soft">{saved.name}. Write the number on a tag, or print its label.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <a href={`/labels?items=${saved.code}`} target="_blank" rel="noopener" className={buttonClass("secondary", "lg")}>Print its label</a>
            <Button type="button" size="lg" onClick={() => go(saved.bin ? "done" : "bin")}>The label is on it</Button>
          </div>
          <button type="button" className="min-h-11 text-sm font-medium text-charcoal-soft underline" onClick={undo} disabled={!!busy}>That was a mistake: undo it</button>
        </Card>
      )}

      {step === "bin" && saved && (
        <Card className="animate-rise space-y-3">
          <div className="text-sm text-charcoal-soft"><span className="font-medium tabular-nums text-charcoal">{saved.code}</span> · {saved.name}</div>
          <h3 className="font-display text-2xl leading-tight">Scan the shelf or bin it&rsquo;s going in</h3>
          <Scanner onScan={(c) => void scan(c)} placeholder="Scan or type a bin, like A-03-02" paused={!!busy} />
          {busy && <p className="text-sm text-charcoal-soft" aria-live="polite">{busy}</p>}
          {noteBox}
          <ErrorNote>{err}</ErrorNote>
          <p className="text-sm text-charcoal-soft">It stays chosen for the next items, so you only scan a bin when you move to a new one.</p>
          <Button type="button" variant="secondary" size="lg" className="w-full" disabled={!!busy} onClick={() => go("done")}>Skip, shelve it later</Button>
        </Card>
      )}

      {step === "done" && saved && (
        <Card className="animate-pop space-y-2 border-sage bg-sage-soft" role="status" aria-live="polite">
          <p className="flex items-center gap-2 text-sm font-medium text-sage-deep"><Check className="h-5 w-5" aria-hidden />{CHEERS[count % CHEERS.length]} {count > 1 ? `${count} done this session.` : "Your first one this session."}</p>
          <p className="font-display text-4xl leading-tight tabular-nums" data-testid="floor-done-code">{saved.code}</p>
          <p className="text-charcoal-soft">{saved.name}{saved.bin ? ` · in ${saved.bin}` : " · no shelf yet"}{saved.uploading ? " · saving its photo…" : saved.photos ? ` · ${saved.photos} ${saved.photos === 1 ? "photo" : "photos"}` : ""}</p>
          {saved.photoError && <p className="rounded-xl bg-amber-soft px-3 py-2 text-sm text-[#8a6420]">It&rsquo;s saved, but a photo didn&rsquo;t make it: {saved.photoError}</p>}
          <div className="grid grid-cols-2 gap-2 pt-1">
            <Button type="button" size="lg" onClick={nextItem}>Next item</Button>
            <Button type="button" variant="secondary" size="lg" onClick={undo} disabled={!!busy}><RotateCcw className="h-4 w-4" aria-hidden />Undo</Button>
          </div>
        </Card>
      )}
    </div>
  );
}
