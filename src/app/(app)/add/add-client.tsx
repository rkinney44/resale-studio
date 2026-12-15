"use client";
import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { Layers, Plus, Shirt, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button, Card, Field, Input, LinkButton, Notice, Select, buttonClass } from "@/components/ui";
import { Scanner } from "@/components/scanner";
import type { ProductPick } from "@/server/inventory";
import { moveItemsAction } from "../inventory/actions";
import { COMMON_SIZES, CONDITIONS } from "../inventory/shared";
import { BinPicker, Chips, ErrorNote, PhotoInput, ProductChooser, VariantPicker, uploadPhotosFor, type PickedProduct, type ProductChoice } from "../inventory/ui";
import { addBatchAction, addSingleAction, scanForAddAction } from "./actions";

type Purchase = { id: string; lot_code: string; purchase_date: string | null; supplier_name: string | null };
type Condition = (typeof CONDITIONS)[number]["value"];
type Shared = { recent: ProductPick[]; purchases: Purchase[]; brands: string[]; categories: string[] };

function Step({ n, title, hint, children }: { n: number; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="flex items-baseline gap-2 font-display text-xl">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center self-center rounded-full bg-blush-soft text-sm font-semibold text-blush-deep" aria-hidden>{n}</span>
        {title}{hint && <span className="font-sans text-sm font-normal text-taupe-deep">{hint}</span>}
      </h2>
      {children}
    </section>
  );
}

function PurchaseSelect({ purchases, value, onChange }: { purchases: Purchase[]; value: string; onChange: (v: string) => void }) {
  if (!purchases.length) return <p className="text-sm text-taupe-deep">No purchases have been entered yet. You can tie this to one later.</p>;
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Which purchase it came from">
      <option value="">Not sure, or decide later</option>
      {purchases.map((p) => <option key={p.id} value={p.id}>{[p.lot_code, p.supplier_name, p.purchase_date].filter(Boolean).join(" · ")}</option>)}
    </Select>
  );
}

export function AddFlow({ initialMode, initialProduct, newUpc, ...shared }: Shared & { initialMode: "single" | "batch"; initialProduct: PickedProduct | null; newUpc: string }) {
  const [mode, setMode] = useState<"single" | "batch">(initialMode);
  // the product is shared between the two tabs, so switching doesn't lose it
  const [choice, setChoice] = useState<ProductChoice | null>(initialProduct ? { existing: initialProduct } : newUpc ? { draft: { name: "", brand: "", category: "", photoTemplate: "apparel", upc: newUpc } } : null);
  const tab = (m: "single" | "batch", Icon: typeof Shirt, title: string, sub: string) => (
    <button type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)}
      className={cn("flex min-h-[4.5rem] flex-1 items-center gap-3 rounded-[var(--radius-card)] border px-4 py-3 text-left transition active:scale-[0.99]",
        mode === m ? "border-charcoal bg-charcoal text-ivory shadow-[var(--shadow-soft)]" : "border-taupe-soft bg-paper hover:border-taupe")}>
      <Icon className="h-7 w-7 shrink-0" strokeWidth={1.5} aria-hidden />
      <span><span className="block font-medium leading-tight">{title}</span><span className={cn("block text-sm", mode === m ? "text-ivory/80" : "text-charcoal-soft")}>{sub}</span></span>
    </button>
  );
  return (
    <div className="space-y-5">
      <div role="tablist" aria-label="How many are you adding" className="flex gap-3">
        {tab("single", Shirt, "One item", "A single piece")}
        {tab("batch", Layers, "A batch of the same thing", "Many sizes or colors")}
      </div>
      {mode === "single"
        ? <SingleFlow choice={choice} setChoice={setChoice} newUpc={newUpc} {...shared} />
        : <BatchFlow choice={choice} setChoice={setChoice} newUpc={newUpc} {...shared} />}
    </div>
  );
}

type FlowProps = Shared & { choice: ProductChoice | null; setChoice: (c: ProductChoice | null) => void; newUpc: string };

/** Shared "what is it" step: scan the tag, search, or describe a new product. Also understands a bin or purchase label scanned here. */
function ProductStep({ choice, setChoice, newUpc, recent, brands, categories, onBin, onPurchase }: FlowProps & { onBin?: (b: { id: string; code: string }) => void; onPurchase?: (id: string) => void }) {
  const [msg, setMsg] = useState<{ tone: "rose" | "sage" | "amber"; text: string; href?: string; link?: string } | null>(null);
  const [upc, setUpc] = useState(newUpc);
  const [busy, start] = useTransition();
  const scan = (raw: string) => {
    setMsg(null);
    start(async () => {
      const r = await scanForAddAction(raw);
      if (!r.ok) { setMsg({ tone: "rose", text: r.error }); return; }
      const d = r.data;
      if (d.kind === "product") setChoice({ existing: d.product });
      else if (d.kind === "new_barcode") { setUpc(d.upc); setChoice({ draft: { name: "", brand: "", category: "", photoTemplate: "apparel", upc: d.upc } }); setMsg({ tone: "sage", text: "New barcode. Give it a name once and every future scan will know it." }); }
      else if (d.kind === "bin") { if (onBin) { onBin(d.bin); setMsg({ tone: "sage", text: `Bin ${d.bin.code} is set.` }); } else setMsg({ tone: "amber", text: "That's a bin label. Scan the item's tag here." }); }
      else if (d.kind === "purchase") { if (onPurchase) { onPurchase(d.id); setMsg({ tone: "sage", text: `Purchase ${d.code} is set.` }); } }
      else if (d.kind === "item") setMsg(d.unused
        ? { tone: "amber", text: `${d.code} is a printed label that isn't on anything yet.`, href: `/recovery?label=${d.code}`, link: "Use it in Get Organized" }
        : { tone: "amber", text: `${d.code} is already an item${d.label ? `: ${d.label}` : ""}.`, href: `/inventory/${d.code}`, link: "Open it" });
      else setMsg({ tone: "rose", text: d.message });
    });
  };
  return (
    <div className="space-y-3">
      {!choice && <Scanner onScan={scan} placeholder="Scan the tag's barcode" paused={busy} />}
      {msg && (
        <div role="status" className={cn("rounded-2xl px-4 py-3 text-sm", msg.tone === "rose" ? "bg-rose-soft text-rose" : msg.tone === "sage" ? "bg-sage-soft text-sage-deep" : "bg-amber-soft text-[#8a6420]")}>
          {msg.text} {msg.href && <Link href={msg.href} className="font-semibold underline">{msg.link}</Link>}
        </div>
      )}
      <ProductChooser value={choice} onChange={(c) => { setChoice(c); if (!c) setMsg(null); }} recent={recent} brands={brands} categories={categories} initialUpc={upc} />
    </div>
  );
}

function productPayload(choice: ProductChoice | null): { productId: string | null; newProduct: ProductChoice["draft"] | null } | string {
  if (!choice) return "Pick a product, or create a new one.";
  if (choice.draft && !choice.draft.name.trim()) return "Give the new product a name.";
  return { productId: choice.existing?.id ?? null, newProduct: choice.draft ?? null };
}

// ---------------------------------------------------------------- one item

function SingleFlow(props: FlowProps) {
  const { choice, setChoice, purchases } = props;
  const [variant, setVariant] = useState({ variantId: null as string | null, size: "", color: "" });
  const [condition, setCondition] = useState<Condition | null>("new_with_tags");
  const [files, setFiles] = useState<File[]>([]);
  const [lotId, setLotId] = useState("");
  const [bin, setBin] = useState<{ id: string; code: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ code: string; locationCode: string | null; name: string; photos: number; photoError: string | null } | null>(null);
  const [count, setCount] = useState(0);
  const top = useRef<HTMLDivElement>(null);

  const save = async () => {
    setErr(null);
    const p = productPayload(choice);
    if (typeof p === "string") { setErr(p); return; }
    setBusy("Saving…");
    try {
      const r = await addSingleAction({ ...p, ...variant, condition, lotId: lotId || null, binCode: bin?.code ?? null });
      if (!r.ok) { setErr(r.error); return; }
      let photos = 0, photoError: string | null = null;
      if (files.length) {
        const up = await uploadPhotosFor(r.data.code, files, (d, t) => setBusy(d < t ? `Saving photo ${d + 1} of ${t}…` : "Finishing…"));
        photos = up.saved; photoError = up.failed ? up.error : null;
      }
      setSaved({ code: r.data.code, locationCode: r.data.locationCode, name: r.data.product.name, photos, photoError });
      setCount((c) => c + 1);
      // ready for the next one: same product, condition, purchase and bin. Size, color and photos start fresh.
      setChoice({ existing: r.data.product });
      setVariant({ variantId: null, size: "", color: "" });
      setFiles([]);
      top.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch {
      setErr("That didn't go through. Check your connection and try again. Nothing was saved twice.");
    } finally { setBusy(null); }
  };

  return (
    <div className="space-y-6" ref={top}>
      {saved && (
        <Card className="animate-pop border-sage bg-sage-soft" role="status" aria-live="polite">
          <p className="text-sm font-medium text-sage-deep">Saved{saved.locationCode ? ` to ${saved.locationCode}` : ""}. {count > 1 ? `That's ${count} this session.` : ""}</p>
          <p className="font-display text-5xl leading-tight tracking-tight tabular-nums" data-testid="new-item-code">{saved.code}</p>
          <p className="text-charcoal-soft">{saved.name}{saved.photos ? ` · ${saved.photos} ${saved.photos === 1 ? "photo" : "photos"}` : ""}</p>
          {saved.photoError && <p className="mt-2 rounded-xl bg-amber-soft px-3 py-2 text-sm text-[#8a6420]">The item is saved, but a photo didn&apos;t make it: {saved.photoError}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <LinkButton href={`/labels?items=${saved.code}`}>Print label</LinkButton>
            <LinkButton href={`/inventory/${saved.code}`} variant="secondary">Open item</LinkButton>
          </div>
          <p className="mt-3 text-sm text-charcoal-soft">Ready for the next one below. The product is already filled in.</p>
        </Card>
      )}

      <Step n={1} title="What is it?">
        <ProductStep {...props} onBin={setBin} onPurchase={setLotId} />
      </Step>

      {choice && (
        <Step n={2} title="Size and color" hint="if it has them">
          <VariantPicker variants={choice.existing?.variants ?? []} value={variant} onChange={setVariant} sizes={COMMON_SIZES} />
        </Step>
      )}

      <Step n={3} title="Condition">
        <Chips label="Condition" options={CONDITIONS} value={condition} onChange={setCondition} />
      </Step>

      <Step n={4} title="Photos" hint="optional, you can add them later">
        <PhotoInput files={files} onChange={setFiles} />
      </Step>

      <Step n={5} title="Which purchase?" hint="optional">
        <PurchaseSelect purchases={purchases} value={lotId} onChange={setLotId} />
      </Step>

      <Step n={6} title="Where is it going?" hint="optional">
        <BinPicker value={bin} onChange={setBin} />
      </Step>

      <div className="space-y-3 pt-2">
        <ErrorNote>{err}</ErrorNote>
        <Button type="button" size="lg" className="w-full" onClick={save} disabled={!!busy}>{busy ?? "Save and add another"}</Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- a batch

const key = (size: string, color: string) => `${size}\u0001${color}`;

function AddToList({ label, placeholder, onAdd, caps }: { label: string; placeholder: string; onAdd: (values: string[]) => void; caps?: boolean }) {
  const [text, setText] = useState("");
  const add = () => { const vals = text.split(",").map((s) => s.trim()).filter(Boolean); if (vals.length) onAdd(vals); setText(""); };
  return (
    <div className="flex gap-2">
      <Input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} placeholder={placeholder} aria-label={label} autoComplete="off" autoCapitalize={caps ? "characters" : "words"} className="flex-1" />
      <Button type="button" variant="secondary" onClick={add} aria-label={`Add ${label.toLowerCase()}`}><Plus className="h-5 w-5" aria-hidden />Add</Button>
    </div>
  );
}

type BatchDone = { count: number; firstCode: string; lastCode: string; contiguous: boolean; ids: string[]; labelsHref: string; product: PickedProduct };

function BatchFlow(props: FlowProps) {
  const { choice, setChoice, purchases } = props;
  const [sizes, setSizes] = useState<string[]>([]);
  const [colors, setColors] = useState<string[]>([]);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [fill, setFill] = useState("");
  const [condition, setCondition] = useState<Condition | null>("new_with_tags");
  const [lotId, setLotId] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const [done, setDone] = useState<BatchDone | null>(null);

  const rows = sizes.length ? sizes : [""];
  const cols = colors.length ? colors : [""];
  const n = (s: string, c: string) => { const v = Number(qty[key(s, c)] ?? ""); return Number.isInteger(v) && v > 0 ? v : 0; };
  const total = rows.reduce((t, s) => t + cols.reduce((u, c) => u + n(s, c), 0), 0);
  const addUnique = (list: string[], vals: string[]) => { const out = [...list]; for (const v of vals) if (!out.some((x) => x.toLowerCase() === v.toLowerCase())) out.push(v); return out.slice(0, 30); };
  const fillAll = () => {
    const v = fill.trim(); if (!/^\d+$/.test(v)) return;
    const next: Record<string, string> = {};
    for (const s of rows) for (const c of cols) next[key(s, c)] = v;
    setQty(next);
  };

  const create = () => {
    setErr(null);
    const p = productPayload(choice);
    if (typeof p === "string") { setErr(p); return; }
    if (total < 1) { setErr("Type how many you have of at least one size or color."); return; }
    const cells = rows.flatMap((s) => cols.map((c) => ({ size: s, color: c, qty: n(s, c) }))).filter((c) => c.qty > 0);
    start(async () => {
      try {
        const r = await addBatchAction({ ...p, condition, lotId: lotId || null, cells });
        if (!r.ok) { setErr(r.error); return; }
        setDone(r.data); setChoice({ existing: r.data.product });
        window.scrollTo({ top: 0, behavior: "smooth" });
      } catch { setErr("That didn't go through. Check your connection, then look in Inventory before trying again so nothing is added twice."); }
    });
  };

  if (done) return <BatchResult done={done} onAnother={() => { setDone(null); setQty({}); setErr(null); }} />;

  return (
    <div className="space-y-6">
      <Step n={1} title="What is it?" hint="entered once for the whole batch">
        <ProductStep {...props} onPurchase={setLotId} />
      </Step>

      <Step n={2} title="Sizes and colors">
        <div className="space-y-2">
          <span className="block text-sm font-medium text-charcoal-soft">Sizes</span>
          <div className="flex flex-wrap gap-2">
            {[...COMMON_SIZES, ...sizes.filter((s) => !COMMON_SIZES.some((c) => c.toLowerCase() === s.toLowerCase()))].map((s) => {
              const on = sizes.some((x) => x.toLowerCase() === s.toLowerCase());
              return (
                <button key={s} type="button" aria-pressed={on} onClick={() => setSizes(on ? sizes.filter((x) => x.toLowerCase() !== s.toLowerCase()) : [...sizes, s])}
                  className={cn("inline-flex min-h-11 items-center rounded-full border px-4 text-[15px] transition", on ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper hover:border-taupe")}>{s}</button>
              );
            })}
          </div>
          <AddToList label="Other sizes" placeholder="Other sizes, like 6, 8, 10" onAdd={(v) => setSizes(addUnique(sizes, v))} caps />
        </div>
        <div className="space-y-2">
          <span className="block text-sm font-medium text-charcoal-soft">Colors</span>
          {colors.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {colors.map((c) => (
                <span key={c} className="inline-flex min-h-11 items-center gap-1 rounded-full border border-charcoal bg-charcoal pl-4 pr-1 text-[15px] text-ivory">
                  {c}<button type="button" aria-label={`Remove ${c}`} onClick={() => setColors(colors.filter((x) => x !== c))} className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-ivory/20"><X className="h-4 w-4" /></button>
                </span>
              ))}
            </div>
          )}
          <AddToList label="Colors" placeholder="Colors, like Black, Sage" onAdd={(v) => setColors(addUnique(colors, v))} />
          <p className="text-sm text-taupe-deep">All one size or one color? Leave that part empty.</p>
        </div>
      </Step>

      <Step n={3} title="How many of each?">
        <div className="flex items-end gap-2">
          <Field label="Same number for all" className="w-44"><Input value={fill} onChange={(e) => setFill(e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" placeholder="25" /></Field>
          <Button type="button" variant="secondary" onClick={fillAll} disabled={!fill}>Fill in</Button>
        </div>
        <div className="-mx-4 overflow-x-auto px-4">
          <table className="w-full border-separate border-spacing-1.5">
            <caption className="sr-only">Quantity for each size and color</caption>
            <thead>
              <tr>
                <th scope="col" className="w-20 text-left text-sm font-medium text-charcoal-soft">Size</th>
                {cols.map((c) => <th key={c || "any"} scope="col" className="min-w-[4.5rem] text-center text-sm font-medium text-charcoal-soft">{c || (sizes.length ? "How many" : "")}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s || "any"}>
                  <th scope="row" className="text-left font-medium">{s || (colors.length ? "Any size" : "All")}</th>
                  {cols.map((c) => (
                    <td key={c || "any"}>
                      <input value={qty[key(s, c)] ?? ""} onChange={(e) => setQty({ ...qty, [key(s, c)]: e.target.value.replace(/\D/g, "").slice(0, 4) })} inputMode="numeric" pattern="[0-9]*" placeholder="0"
                        aria-label={`How many ${[s, c].filter(Boolean).join(" ") || "in total"}`}
                        className="h-12 w-full min-w-[4.5rem] rounded-2xl border border-taupe-soft bg-paper text-center text-lg tabular-nums focus:border-sage-deep focus:outline-none" />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Step>

      <Step n={4} title="Condition" hint="for most of them. You can change single items later.">
        <Chips label="Condition" options={CONDITIONS} value={condition} onChange={setCondition} />
      </Step>

      <Step n={5} title="Which purchase?" hint="optional">
        <PurchaseSelect purchases={purchases} value={lotId} onChange={setLotId} />
      </Step>

      <div className="space-y-3 pt-2">
        <ErrorNote>{err}</ErrorNote>
        <Button type="button" size="lg" className="w-full" onClick={create} disabled={busy}>
          {busy ? "Creating…" : total > 0 ? `Create ${total.toLocaleString()} ${total === 1 ? "item" : "items"}` : "Create items"}
        </Button>
        <p className="text-center text-sm text-taupe-deep">Each one gets its own number. Labels and shelving come next.</p>
      </div>
    </div>
  );
}

function BatchResult({ done, onAnother }: { done: BatchDone; onAnother: () => void }) {
  const [bin, setBin] = useState<{ id: string; code: string } | null>(null);
  const [placed, setPlaced] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const place = (b: { id: string; code: string } | null) => {
    setBin(b); setErr(null); setPlaced(null);
    if (!b) return;
    start(async () => {
      const r = await moveItemsAction(done.ids, b.code, "batch");
      if (!r.ok) { setErr(r.error); setBin(null); return; }
      setPlaced(r.data.locationCode);
    });
  };
  const many = done.count > 1;
  return (
    <div className="space-y-4">
      <Card className="animate-pop border-sage bg-sage-soft" role="status" aria-live="polite">
        <p className="font-display text-4xl leading-tight" data-testid="batch-count">{done.count.toLocaleString()} {many ? "items" : "item"} added</p>
        <p className="mt-1 text-charcoal-soft">{done.product.name}</p>
        <p className="mt-2 font-medium tabular-nums">{many ? `${done.firstCode} to ${done.lastCode}` : done.firstCode}</p>
        {!done.contiguous && <p className="mt-1 text-sm text-charcoal-soft">Someone else was adding items at the same time, so these numbers aren&apos;t one unbroken run.{done.count > 150 ? " Check the label sheet before printing: it may include a few of theirs." : ""}</p>}
      </Card>

      <Card>
        <h2 className="font-display text-xl">Print their labels</h2>
        <p className="mb-3 text-charcoal-soft">One label per item, each with its own number.</p>
        <Link href={done.labelsHref} className={buttonClass("primary", "lg", "w-full")}>Print {done.count.toLocaleString()} {many ? "labels" : "label"}</Link>
      </Card>

      <Card>
        <h2 className="font-display text-xl">Put them all in a bin</h2>
        <p className="mb-3 text-charcoal-soft">Scan one bin and every item in this batch goes there. You can split them up later by scanning.</p>
        {placed ? <Notice tone="sage" title={`All ${done.count.toLocaleString()} are in ${placed}.`}>Scan a different bin to move them.</Notice> : null}
        <div className="mt-3"><BinPicker value={busy ? bin : null} onChange={place} optionalNote={false} /></div>
        {busy && <p className="mt-2 text-sm text-charcoal-soft">Moving {done.count.toLocaleString()} items…</p>}
        <div className="mt-2"><ErrorNote>{err}</ErrorNote></div>
      </Card>

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" onClick={onAnother}>Add another batch</Button>
        <LinkButton href={`/inventory?q=${done.product.product_code}`} variant="ghost">See them in inventory</LinkButton>
      </div>
    </div>
  );
}
