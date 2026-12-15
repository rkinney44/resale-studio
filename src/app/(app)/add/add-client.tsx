"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { Layers, Plus, Shirt, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button, Card, Field, Input, LinkButton, Notice, Select, buttonClass } from "@/components/ui";
import { Scanner } from "@/components/scanner";
import type { ProductPick } from "@/server/inventory";
import { moveItemsAction } from "../inventory/actions";
import { COMMON_SIZES, CONDITIONS } from "../inventory/shared";
import { BinPicker, Chips, ErrorNote, ProductChooser, type PickedProduct, type ProductChoice } from "../inventory/ui";
import { applyPrefill, useOnlineLookup, type OnlineState } from "../inventory/online";
import { addBatchAction, floorScanAction } from "./actions";
import { FloorFlow } from "./floor-flow";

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

/**
 * Add Item. "One at a time" is the guided screen (scan, photo, details, label, bin, done) and never leaves this page.
 * "A batch of the same thing" creates hundreds of identical or similar pieces from one grid, also on this page.
 */
export function AddFlow({ initialMode, initialProduct, newUpc, labelsWaiting, canPhoto, ...shared }: Shared & { initialMode: "single" | "batch"; initialProduct: PickedProduct | null; newUpc: string; labelsWaiting: number; canPhoto: boolean }) {
  const [mode, setMode] = useState<"single" | "batch">(initialMode);
  // the product chosen for a batch stays put while she works on the grid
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
    <div className="space-y-4">
      <div role="tablist" aria-label="How many are you adding" className="flex gap-3">
        {tab("single", Shirt, "One at a time", "Scan, photo, shelve")}
        {tab("batch", Layers, "A batch of the same thing", "Many sizes or colors")}
      </div>
      {mode === "single"
        ? <FloorFlow mode="add" initialProduct={initialProduct} newUpc={newUpc} recent={shared.recent} brands={shared.brands} categories={shared.categories} labelsWaiting={labelsWaiting} canPhoto={canPhoto} />
        : <BatchFlow choice={choice} setChoice={setChoice} newUpc={newUpc} {...shared} />}
    </div>
  );
}

type FlowProps = Shared & { choice: ProductChoice | null; setChoice: React.Dispatch<React.SetStateAction<ProductChoice | null>>; newUpc: string };

/** "What is it" for a batch: scan the tag, search, or describe a new product. Also understands a purchase label scanned here. */
function ProductStep({ choice, setChoice, newUpc, recent, brands, categories, onPurchase, online }: FlowProps & { onPurchase?: (id: string) => void; online?: OnlineState | null }) {
  const [msg, setMsg] = useState<{ tone: "rose" | "sage" | "amber"; text: string; href?: string; link?: string } | null>(null);
  const [upc, setUpc] = useState(newUpc);
  const [busy, start] = useTransition();
  const scan = (raw: string) => {
    setMsg(null);
    start(async () => {
      const r = await floorScanAction(raw);
      if (!r.ok) { setMsg({ tone: "rose", text: r.error }); return; }
      const d = r.data;
      if (d.kind === "product") setChoice({ existing: d.product });
      else if (d.kind === "new_barcode") { setUpc(d.upc); setChoice({ draft: { name: "", brand: "", category: "", photoTemplate: "apparel", upc: d.upc } }); setMsg({ tone: "sage", text: "New barcode. Give it a name once and every future scan will know it." }); }
      else if (d.kind === "bin") setMsg({ tone: "amber", text: "That's a bin label. Scan the item's tag here. You choose the bin after the batch is created." });
      else if (d.kind === "purchase") { if (onPurchase) { onPurchase(d.id); setMsg({ tone: "sage", text: `Purchase ${d.code} is set.` }); } }
      else if (d.kind === "label") setMsg(d.state === "ready"
        ? { tone: "amber", text: `${d.code} is a printed label that isn't on anything yet. Use it under "One at a time".` }
        : d.state === "in_use" ? { tone: "amber", text: `${d.code} is already an item${d.label ? `: ${d.label}` : ""}.`, href: `/inventory/${d.code}`, link: "Open it" }
        : { tone: "rose", text: `${d.code} isn't in the system yet.` });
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
      <ProductChooser value={choice} onChange={(c) => { setChoice(c); if (!c) setMsg(null); }} recent={recent} brands={brands} categories={categories} initialUpc={upc} online={online} />
    </div>
  );
}

function productPayload(choice: ProductChoice | null): { productId: string | null; newProduct: ProductChoice["draft"] | null } | string {
  if (!choice) return "Pick a product, or create a new one.";
  if (choice.draft && !choice.draft.name.trim()) return "Give the new product a name.";
  return { productId: choice.existing?.id ?? null, newProduct: choice.draft ?? null };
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

type BatchDone = { count: number; firstCode: string; lastCode: string; contiguous: boolean; ids: string[]; batchCode: string; labelsHref: string; product: PickedProduct };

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
  // a new store barcode: look it up online once and fill what is still empty (she checks it before creating)
  const online = useOnlineLookup(choice?.draft?.upc || null, (v, upc) => {
    if (v.state === "own") { setChoice((c) => (c?.draft?.upc === upc ? { existing: v.product } : c)); return; }
    if (v.state !== "found") return;
    setChoice((c) => (c?.draft && c.draft.upc === upc ? { draft: applyPrefill(c.draft, v.prefill) } : c));
    if (v.prefill.size) setSizes((l) => (l.length ? l : [v.prefill.size!]));
    if (v.prefill.color) setColors((l) => (l.length ? l : [v.prefill.color!]));
  });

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
        <ProductStep {...props} onPurchase={setLotId} online={online} />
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
        <p className="mt-1 text-sm text-charcoal-soft">Batch {done.batchCode}.{!done.contiguous ? " Someone else was adding items at the same time, so these numbers have gaps. Your labels still print for exactly these items and nobody else's." : ""}</p>
      </Card>

      <Card>
        <h2 className="font-display text-xl">Print their labels</h2>
        <p className="mb-3 text-charcoal-soft">One label per item, each with its own number. They print by batch, so the run holds exactly these {done.count.toLocaleString()}{done.count > 500 ? `, in ${Math.ceil(done.count / 500)} parts of up to 500` : ""}.</p>
        <Link href={done.labelsHref} target="_blank" className={buttonClass("primary", "lg", "w-full")}>Print {done.count.toLocaleString()} {many ? "labels" : "label"}</Link>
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
