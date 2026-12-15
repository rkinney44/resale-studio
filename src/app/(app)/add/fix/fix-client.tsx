"use client";
import { useCallback, useRef, useState } from "react";
import Link from "next/link";
import { Camera, ImagePlus, MapPin } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button, Card, EmptyState, Input, LinkButton, Thumb, buttonClass } from "@/components/ui";
import { Scanner, scanFeedback } from "@/components/scanner";
import type { ProductPick } from "@/server/inventory";
import { linkProductAction, moveItemsAction } from "../../inventory/actions";
import { COMMON_SIZES } from "../../inventory/shared";
import { Chips, ErrorNote, ProductChooser, uploadPhotosFor, type ProductChoice } from "../../inventory/ui";
import { nextMissingAction, setSizeAction, type FixCard } from "../actions";

type Kind = "bin" | "photos" | "product" | "size";
type Counts = Record<Kind, number>;
const TAB: Record<Kind, string> = { bin: "No shelf", photos: "No photo", product: "No product", size: "No size" };
const ASK: Record<Kind, string> = { bin: "Where does it live? Scan the bin.", photos: "Take one photo of it.", product: "Which product is it?", size: "What size is it?" };

/**
 * The fix-up queue. One item on screen, one thing to do, and the next item arrives by itself.
 * Skip moves on without changing anything, so a hard one never blocks the easy ones behind it.
 */
export function FixQueue({ initialKind, allowed, initialCounts, initialItem, recent, brands, categories }: {
  initialKind: Kind; allowed: Kind[]; initialCounts: Counts; initialItem: FixCard | null; recent: ProductPick[]; brands: string[]; categories: string[];
}) {
  const [kind, setKind] = useState<Kind>(initialKind);
  const [counts, setCounts] = useState<Counts>(initialCounts);
  const [item, setItem] = useState<FixCard | null>(initialItem);
  const [choice, setChoice] = useState<ProductChoice | null>(null);
  const [otherSize, setOtherSize] = useState("");
  const [bin, setBin] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [fixed, setFixed] = useState(0);
  const [flash, setFlash] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null);

  /** Load the next item of this kind after the given number. Passing 0 starts from the oldest. */
  const load = useCallback(async (k: Kind, after: number) => {
    setErr(null);
    try {
      const r = await nextMissingAction(k, after);
      if (!r.ok) { setErr(r.error); return; }
      setCounts(r.data.counts); setItem(r.data.item); setChoice(null); setOtherSize("");
      top.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    } catch { setErr("That didn't load. Check your connection and try again."); }
  }, []);

  const switchKind = (k: Kind) => { setKind(k); setFlash(null); setBusy("Loading…"); void load(k, 0).finally(() => setBusy(null)); };
  const done = async (text: string) => { if (!item) return; setFixed((n) => n + 1); setFlash(text); await load(kind, item.item_seq); };
  const skip = () => { if (!item) return; setFlash(null); setBusy("Loading…"); void load(kind, item.item_seq).finally(() => setBusy(null)); };
  const act = async (what: string, fn: () => Promise<{ ok: true } | { ok: false; error: string }>, okText: string) => {
    setBusy(what); setErr(null);
    try {
      const r = await fn();
      if (!r.ok) { scanFeedback("error"); setErr(r.error); return; }
      await done(okText);
    } catch { setErr("That didn't go through. Check your connection and try again."); }
    finally { setBusy(null); }
  };

  const onPhoto = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!files.length || !item) return;
    const code = item.item_code;
    void act("Saving the photo…", async () => {
      const up = await uploadPhotosFor(code, files.slice(0, 4));
      return up.saved > 0 ? { ok: true as const } : { ok: false as const, error: up.error ?? "The photo didn't save." };
    }, `${code} has a photo now.`);
  };
  const putInBin = (raw: string) => {
    if (!item) return;
    const code = item.item_code;
    void act("Putting it away…", async () => {
      const r = await moveItemsAction([item.id], raw);
      if (r.ok) setBin(r.data.locationCode);
      return r.ok ? { ok: true as const } : r;
    }, `${code} is on a shelf now.`);
  };
  const saveSize = (size: string) => { if (item) void act("Saving…", () => setSizeAction(item.id, size), `${item.item_code} is size ${size}.`); };
  const saveProduct = () => {
    if (!item || !choice) { setErr("Pick a product, or describe a new one."); return; }
    if (choice.draft && !choice.draft.name.trim()) { setErr("Give the new product a name."); return; }
    void act("Saving…", () => linkProductAction(item.id, item.item_code, { productId: choice.existing?.id ?? null, newProduct: choice.draft ?? null }), `${item.item_code} is matched.`);
  };

  const total = allowed.reduce((n, k) => n + counts[k], 0);
  return (
    <div className="space-y-4" ref={top}>
      <div role="tablist" aria-label="What to fix" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1">
        {allowed.map((k) => (
          <button key={k} type="button" role="tab" aria-selected={kind === k} onClick={() => switchKind(k)} disabled={!!busy}
            className={cn("flex min-h-12 shrink-0 items-center gap-2 rounded-full border px-4 text-[15px] font-medium transition", kind === k ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>
            {TAB[k]}<span className={cn("rounded-full px-2 py-0.5 text-xs tabular-nums", kind === k ? "bg-ivory/20" : "bg-ivory-deep text-charcoal-soft")}>{counts[k].toLocaleString()}</span>
          </button>
        ))}
      </div>

      {flash && <div role="status" aria-live="polite" className="animate-pop rounded-2xl bg-sage-soft px-4 py-3 text-[15px] font-medium text-sage-deep">{flash} {fixed > 1 ? `${fixed} fixed this session.` : ""}</div>}
      <ErrorNote>{err}</ErrorNote>

      {!item ? (
        <EmptyState title={counts[kind] === 0 ? `Nothing is waiting under "${TAB[kind]}"` : "That's the end of this list"}
          body={total === 0 ? "Every item on hand has a shelf, a photo, a product and a size. Lovely." : counts[kind] === 0 ? "Pick another list above, or carry on labeling." : "You skipped the rest. Start the list again, or pick another one above."}
          action={counts[kind] > 0 ? <Button type="button" onClick={() => switchKind(kind)}>Start this list again</Button> : <LinkButton href="/recovery">Back to Get Organized</LinkButton>} />
      ) : (
        <Card className="animate-rise space-y-4">
          <div className="flex gap-4">
            <Thumb src={item.photoUrl} alt="" className="h-24 w-24 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-display text-2xl leading-tight tabular-nums">{item.item_code}</div>
              <div className="truncate font-medium">{item.display_name}</div>
              <div className="truncate text-sm text-charcoal-soft">{[item.brand, item.size ? `size ${item.size}` : null, item.color].filter(Boolean).join(" · ") || "No details yet"}</div>
              <div className="mt-1 flex items-center gap-1 text-sm text-charcoal-soft"><MapPin className="h-4 w-4" aria-hidden />{item.location_code ?? "No shelf yet"}</div>
            </div>
          </div>
          <h2 className="font-display text-xl">{ASK[kind]}</h2>

          {kind === "bin" && (
            <>
              <Scanner onScan={putInBin} placeholder="Scan or type a bin, like A-03-02" paused={!!busy} />
              {bin && <Button type="button" variant="secondary" size="lg" className="w-full" disabled={!!busy} onClick={() => putInBin(bin)}>Same as the last one: {bin}</Button>}
            </>
          )}
          {kind === "photos" && (
            <div className="grid gap-2">
              <label className={cn(buttonClass("primary", "lg", "w-full"), "min-h-24 cursor-pointer flex-col gap-1 text-lg focus-within:outline focus-within:outline-2 focus-within:outline-sage-deep")}>
                <Camera className="h-8 w-8" aria-hidden />Open the camera
                <input type="file" accept="image/*" capture="environment" className="sr-only" onChange={onPhoto} disabled={!!busy} />
              </label>
              <label className={cn(buttonClass("secondary", "lg", "w-full"), "cursor-pointer focus-within:outline focus-within:outline-2 focus-within:outline-sage-deep")}>
                <ImagePlus className="h-5 w-5" aria-hidden />Choose from the library
                <input type="file" accept="image/*" multiple className="sr-only" onChange={onPhoto} disabled={!!busy} />
              </label>
              <p className="text-sm text-charcoal-soft">Find it at {item.location_code ?? "its spot"} first. For a full set of photos later, use Photos.</p>
            </div>
          )}
          {kind === "size" && (
            <>
              <Chips label="Size" options={[...new Set([...item.sizes, ...COMMON_SIZES])].slice(0, 24)} value={null} onChange={(s) => { if (s) saveSize(s); }} clearable={false} />
              <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (otherSize.trim()) saveSize(otherSize.trim()); }}>
                <Input value={otherSize} onChange={(e) => setOtherSize(e.target.value)} placeholder="Another size, like 8 or 32x30" aria-label="Another size" autoComplete="off" autoCapitalize="characters" className="flex-1" />
                <Button type="submit" variant="secondary" disabled={!!busy || !otherSize.trim()}>Save</Button>
              </form>
            </>
          )}
          {kind === "product" && (
            <>
              <ProductChooser value={choice} onChange={setChoice} recent={recent} brands={brands} categories={categories} />
              {choice && <Button type="button" size="lg" className="w-full" onClick={saveProduct} disabled={!!busy}>{busy ?? "This is the one"}</Button>}
              <p className="text-sm text-charcoal-soft">Matching fills in the brand and kind for you. Size and color can be set on the item afterward.</p>
            </>
          )}

          {busy && <p className="text-sm text-charcoal-soft" aria-live="polite">{busy}</p>}
          <div className="grid grid-cols-2 gap-2 border-t border-taupe-soft/70 pt-3">
            <Button type="button" variant="secondary" size="lg" onClick={skip} disabled={!!busy}>Skip for now</Button>
            <Link href={`/inventory/${item.item_code}`} target="_blank" className={buttonClass("ghost", "lg")}>Open the item</Link>
          </div>
        </Card>
      )}
    </div>
  );
}
