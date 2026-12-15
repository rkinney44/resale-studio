"use client";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Field, Input, Money, Notice, Select, Thumb } from "@/components/ui";
import { cn } from "@/lib/cn";
import { fmtCents } from "@/lib/money";
import { fmtDateTime } from "@/lib/time";
import type { PayoutField, PayoutMapping, SalesField, SalesMapping, SalesRow, SalesRowState } from "@/server/whatnot";
import {
  commitPayoutsAction, commitSalesAction, executePushAction, planPushAction, previewExportAction, previewPayoutsAction, previewRollbackAction, previewSalesAction, pullOrdersAction,
  resetTemplateAction, reviewAction, rollbackAction, saveUploadNoteAction, syncOrdersAction, syncShipmentsAction, testConnectionAction, uploadTemplateAction,
} from "./actions";
import type { ExportForm } from "./export-form";

type Result<T> = { ok: true; data: T } | { ok: false; error: string };
type Data<F extends (...a: never[]) => Promise<Result<unknown>>> = Extract<Awaited<ReturnType<F>>, { ok: true }>["data"];

// ---------- connection ----------

export function ConnectionButtons({ hasToken, canFin }: { hasToken: boolean; canFin: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [orders, setOrders] = useState<Data<typeof pullOrdersAction> | null>(null);
  return (
    <div className="mt-4 space-y-3">
      <div className="flex flex-wrap gap-2">
        <Button disabled={pending || !hasToken} onClick={() => start(async () => {
          setMsg(null);
          const r = await testConnectionAction();
          setMsg(r.ok ? { ok: r.data.ok, text: r.data.message } : { ok: false, text: r.error });
          router.refresh();
        })}>{pending ? "Checking…" : "Test connection"}</Button>
        {hasToken && canFin && (
          <Button variant="secondary" disabled={pending} onClick={() => start(async () => {
            setMsg(null); setOrders(null);
            const r = await pullOrdersAction();
            if (r.ok) setOrders(r.data); else setMsg({ ok: false, text: r.error });
          })}>Look at recent Whatnot orders</Button>
        )}
      </div>
      {!hasToken && <p className="text-sm text-charcoal-soft">The test button turns on once a Whatnot token is set up (steps below).</p>}
      {msg && <Notice tone={msg.ok ? "sage" : "amber"}>{msg.text}</Notice>}
      {orders && (
        <div className="rounded-2xl border border-taupe-soft p-3">
          <p className="mb-2 text-sm text-charcoal-soft">Read straight from Whatnot just now. Nothing was saved. Whatnot doesn&apos;t include fees here, so bring sales in with the Financial report below.</p>
          {orders.length === 0 ? <p className="text-sm">Whatnot returned no orders.</p> : (
            <ul className="divide-y divide-taupe-soft/70 text-sm">
              {orders.map(({ order, items }) => (
                <li key={order.externalOrderId} className="py-2">
                  <div className="flex justify-between gap-2"><span className="font-medium">Order {order.externalOrderId}</span><span><Money cents={order.subtotalCents} /></span></div>
                  <div className="text-charcoal-soft">{order.status.replace(/_/g, " ")}{order.saleType ? ` · ${order.saleType.replace(/_/g, " ")}` : ""}{order.orderedAt ? ` · ${fmtDateTime(order.orderedAt)}` : ""}</div>
                  {items.map((i) => <div key={i.externalItemId} className="text-charcoal-soft">{i.quantity} × {i.title ?? "Untitled"}{i.sku ? ` (${i.sku})` : ""}</div>)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- listing file ----------

export type Candidate = { id: string; code: string; name: string; detail: string; photo: string | null; hasListing: boolean };
export type ProfileLite = { categories: string[]; subCategories: Record<string, string[]>; shippingProfiles: string[]; hazmat: string[] };
export type ExportDefaults = Partial<Omit<ExportForm, "itemIds" | "showId">>;

export function ExportBuilder({ candidates, shows, profile, defaults, initialShowId }: {
  candidates: Candidate[]; shows: { id: string; title: string; count: number }[]; profile: ProfileLite; defaults: ExportDefaults; initialShowId: string | null;
}) {
  const [source, setSource] = useState<"items" | "show">(initialShowId ? "show" : "items");
  const [showId, setShowId] = useState(initialShowId ?? shows[0]?.id ?? "");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [f, setF] = useState({
    type: (defaults.type ?? "auction") as ExportForm["type"], mode: (defaults.mode ?? "individual") as ExportForm["mode"], startBid: defaults.startBid ?? "", price: defaults.price ?? "",
    category: defaults.category ?? "", subCategory: defaults.subCategory ?? "", shippingProfile: defaults.shippingProfile ?? "", hazmat: defaults.hazmat ?? profile.hazmat[0] ?? "", offerable: defaults.offerable ?? false,
  });
  const [overrides, setOverrides] = useState<Record<string, { price?: string; condition?: string }>>({});
  const [anyway, setAnyway] = useState(false);
  const [customShip, setCustomShip] = useState(!!f.shippingProfile && !profile.shippingProfiles.includes(f.shippingProfile));
  const [pending, start] = useTransition();
  const [preview, setPreview] = useState<Data<typeof previewExportAction> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => { setF((p) => ({ ...p, [k]: v })); setPreview(null); };
  const shown = useMemo(() => { const s = q.trim().toLowerCase(); return s ? candidates.filter((c) => `${c.code} ${c.name} ${c.detail}`.toLowerCase().includes(s)) : candidates; }, [q, candidates]);
  const form: ExportForm = { ...f, itemIds: source === "items" ? [...picked] : [], showId: source === "show" ? showId || null : null, overrides: JSON.stringify(overrides), anyway };
  const setOverride = (sku: string, k: "price" | "condition", v: string) => { setOverrides((o) => ({ ...o, [sku]: { ...o[sku], [k]: v } })); setPreview(null); };
  const ready = source === "show" ? !!showId : picked.size > 0;
  const toggle = (id: string) => { setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; }); setPreview(null); };
  const subs = profile.subCategories[f.category] ?? [];

  return (
    <div className="space-y-5">
      <div>
        <div className="mb-2 text-sm font-medium text-charcoal-soft">What goes in the file?</div>
        <div className="grid grid-cols-2 gap-2">
          {([["items", "Items I pick"], ["show", "A show's lineup"]] as const).map(([k, label]) => (
            <button key={k} type="button" aria-pressed={source === k} onClick={() => { setSource(k); setPreview(null); }}
              className={cn("h-12 rounded-2xl border text-base font-medium transition", source === k ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{label}</button>
          ))}
        </div>
      </div>

      {source === "show" ? (
        shows.length ? (
          <Field label="Which show?">
            <Select value={showId} onChange={(e) => { setShowId(e.target.value); setPreview(null); }}>
              {shows.map((s) => <option key={s.id} value={s.id}>{s.title} ({s.count} {s.count === 1 ? "item" : "items"})</option>)}
            </Select>
          </Field>
        ) : <Notice tone="blush">No shows are being planned yet. Create one under Live Shows, or pick items instead.</Notice>
      ) : candidates.length === 0 ? (
        <Notice tone="blush" title="Nothing on the shelf yet">Items show up here once they&apos;re in stock. Add an item first, then come back.</Notice>
      ) : (
        <div>
          <div className="mb-2 flex items-center gap-2">
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by name, brand or item number" aria-label="Filter items" />
            <Button type="button" variant="secondary" size="sm" className="h-12 shrink-0" onClick={() => { setPicked((p) => (shown.every((c) => p.has(c.id)) ? new Set([...p].filter((id) => !shown.some((c) => c.id === id))) : new Set([...p, ...shown.map((c) => c.id)]))); setPreview(null); }}>
              {shown.length > 0 && shown.every((c) => picked.has(c.id)) ? "Clear" : "Select all"}
            </Button>
          </div>
          <ul className="max-h-96 space-y-1.5 overflow-y-auto rounded-2xl border border-taupe-soft/70 p-2">
            {shown.map((c) => (
              <li key={c.id}>
                <label className={cn("flex min-h-14 cursor-pointer items-center gap-3 rounded-xl p-2 transition", picked.has(c.id) ? "bg-sage-soft" : "hover:bg-ivory-deep")}>
                  <input type="checkbox" className="h-6 w-6 shrink-0 accent-[var(--color-sage-deep)]" checked={picked.has(c.id)} onChange={() => toggle(c.id)} />
                  <Thumb src={c.photo} alt="" className="h-11 w-11 shrink-0 rounded-xl" />
                  <span className="min-w-0 flex-1"><span className="block truncate font-medium">{c.name}</span><span className="block truncate text-sm text-charcoal-soft">{c.code}{c.detail ? ` · ${c.detail}` : ""}</span></span>
                  {c.hasListing && <Badge tone="sage">Listing written</Badge>}
                </label>
              </li>
            ))}
            {shown.length === 0 && <li className="p-3 text-sm text-charcoal-soft">Nothing matches that filter.</li>}
          </ul>
          <p className="mt-1 text-sm text-charcoal-soft">{picked.size} selected{candidates.length >= 300 ? ". Showing the newest 300 items; filter to find older ones." : ""}</p>
        </div>
      )}

      <div>
        <div className="mb-2 text-sm font-medium text-charcoal-soft">How will these sell?</div>
        <div className="grid grid-cols-2 gap-2">
          {([["auction", "Auction"], ["buy_it_now", "Buy It Now"]] as const).map(([k, label]) => (
            <button key={k} type="button" aria-pressed={f.type === k} onClick={() => set("type", k)}
              className={cn("h-12 rounded-2xl border text-base font-medium transition", f.type === k ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{label}</button>
          ))}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        {f.type === "auction"
          ? <Field label="Starting bid when an item has none" hint="Leave blank to keep those rows empty. Nothing is guessed."><Input inputMode="decimal" placeholder="e.g. 5" value={f.startBid} onChange={(e) => set("startBid", e.target.value)} /></Field>
          : <Field label="Price when an item has none" hint="Items with their own price keep it."><Input inputMode="decimal" placeholder="e.g. 20" value={f.price} onChange={(e) => set("price", e.target.value)} /></Field>}
        <Field label="Identical items">
          <Select value={f.mode} onChange={(e) => set("mode", e.target.value as ExportForm["mode"])}>
            <option value="individual">One row for every item</option>
            <option value="grouped">Combine same style and size into one row with a quantity</option>
          </Select>
        </Field>
        <Field label="Whatnot category">
          <Select value={f.category} onChange={(e) => { setF((p) => ({ ...p, category: e.target.value, subCategory: "" })); setPreview(null); }}>
            <option value="">Choose…</option>
            {profile.categories.map((c) => <option key={c}>{c}</option>)}
          </Select>
        </Field>
        <Field label="Sub category" hint={f.category && !subs.length ? "The template lists none for this category." : undefined}>
          <Select value={f.subCategory} onChange={(e) => set("subCategory", e.target.value)} disabled={!subs.length}>
            <option value="">None</option>
            {subs.map((c) => <option key={c}>{c}</option>)}
          </Select>
        </Field>
        <Field label="Shipping weight" hint="Choose the higher one when in between.">
          {customShip
            ? <Input value={f.shippingProfile} onChange={(e) => set("shippingProfile", e.target.value)} placeholder="Exact name of your Whatnot shipping profile" />
            : <Select value={f.shippingProfile} onChange={(e) => set("shippingProfile", e.target.value)}><option value="">Choose…</option>{profile.shippingProfiles.map((c) => <option key={c}>{c}</option>)}</Select>}
          <button type="button" className="mt-1 text-sm underline" onClick={() => { setCustomShip(!customShip); set("shippingProfile", ""); }}>{customShip ? "Pick from Whatnot's list" : "Use my own shipping profile name"}</button>
        </Field>
        <Field label="Hazardous material">
          <Select value={f.hazmat} onChange={(e) => set("hazmat", e.target.value)}>{profile.hazmat.map((c) => <option key={c}>{c}</option>)}</Select>
        </Field>
      </div>
      {f.type === "buy_it_now" && (
        <label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="h-6 w-6 accent-[var(--color-sage-deep)]" checked={f.offerable} onChange={(e) => set("offerable", e.target.checked)} /><span>Let buyers send offers</span></label>
      )}

      {error && <Notice tone="rose">{error}</Notice>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant={preview ? "secondary" : "primary"} disabled={!ready || pending} onClick={() => start(async () => {
          setError(null);
          const r = await previewExportAction(form);
          if (r.ok) setPreview(r.data); else { setPreview(null); setError(r.error); }
        })}>{pending ? "Checking…" : preview ? "Check again" : "Check the file"}</Button>
        {preview && (
          <form method="post" action="/api/whatnot/export">
            {Object.entries({ ...form, itemIds: form.itemIds.join(","), showId: form.showId ?? "", offerable: String(form.offerable), anyway: String(anyway) }).map(([k, v]) => <input key={k} type="hidden" name={k} value={String(v ?? "")} />)}
            <Button type="submit" disabled={preview.needsChoiceTotal > 0 && !anyway}>Download file ({preview.rowCount} {preview.rowCount === 1 ? "row" : "rows"})</Button>
          </form>
        )}
      </div>
      {!ready && <p className="text-sm text-charcoal-soft">{source === "items" ? "Select at least one item to continue." : "Choose a show to continue."}</p>}

      {preview && (
        <div className="space-y-3 animate-rise">
          <Notice tone="sage" title={`${preview.itemCount} ${preview.itemCount === 1 ? "item" : "items"} in ${preview.rowCount} ${preview.rowCount === 1 ? "row" : "rows"}`}>Nothing is sent to Whatnot. Download the file, then upload it yourself in Whatnot&apos;s Seller Hub.</Notice>
          {preview.needsChoiceTotal > 0 && (
            <div className="space-y-2 rounded-2xl border-2 border-amber bg-amber-soft p-3 text-[#8a6420]">
              <p className="font-semibold">Needs your choice: {preview.needsChoiceTotal} {preview.needsChoiceTotal === 1 ? "value" : "values"} Whatnot requires</p>
              <p className="text-sm">Resale Studio can&apos;t work these out, so it asks instead of leaving them blank. Category, sub category and shipping weight are set above for the whole file; price and condition can be set per row here.</p>
              <ul className="space-y-2">
                {preview.needsChoice.map((n, i) => (
                  <li key={i} className="rounded-xl bg-paper p-2 text-charcoal">
                    <div className="text-sm"><b>{n.label}</b> · {n.sku} · {n.title}</div>
                    {n.field === "price" && <Input className="mt-1 h-11" inputMode="decimal" placeholder="e.g. 12" value={overrides[n.sku]?.price ?? ""} onChange={(e) => setOverride(n.sku, "price", e.target.value)} aria-label={`${n.label} for ${n.sku}`} />}
                    {n.field === "condition" && <Select className="mt-1" value={overrides[n.sku]?.condition ?? ""} onChange={(e) => setOverride(n.sku, "condition", e.target.value)} aria-label={`Condition for ${n.sku}`}><option value="">Choose…</option>{(n.options ?? []).map((o) => <option key={o}>{o}</option>)}</Select>}
                    {["category", "subCategory", "shippingProfile"].includes(n.field) && <p className="text-xs text-charcoal-soft">Choose it above, then tap Check again.</p>}
                  </li>
                ))}
              </ul>
              <label className="flex min-h-11 items-center gap-3 text-sm"><input type="checkbox" className="h-6 w-6" checked={anyway} onChange={(e) => setAnyway(e.target.checked)} /><span>Download anyway. I&apos;ll fill these in on Whatnot.</span></label>
            </div>
          )}
          <Notice tone="blush" title="Why some columns are empty on purpose">
            <p><b>Image URL columns:</b> your photos are private in Resale Studio, and Whatnot only takes public web links, so none are put in the file. Add photos in Whatnot after importing; each listing needs one before it can be published.</p>
            <p className="mt-1"><b>Cost Per Item:</b> what you paid stays private and is never sent to Whatnot.</p>
          </Notice>
          {preview.warnings.length > 0 && (
            <Notice tone="amber" title="Worth a look before you upload">
              <ul className="mt-1 list-disc space-y-1 pl-5">{preview.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
            </Notice>
          )}
          <div className="overflow-x-auto rounded-2xl border border-taupe-soft/70">
            <table className="min-w-full text-left text-sm">
              <caption className="sr-only">First rows of the file</caption>
              <thead className="bg-ivory-deep"><tr>{preview.headers.map((h, i) => <th key={i} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">{h}</th>)}</tr></thead>
              <tbody>{preview.sample.map((r, i) => <tr key={i} className="border-t border-taupe-soft/60">{r.map((c, j) => <td key={j} className="max-w-56 truncate whitespace-nowrap px-3 py-2">{c}</td>)}</tr>)}</tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

export function TemplateUpload({ isDefault }: { isDefault: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="space-y-2">
      <input ref={ref} type="file" accept=".csv,.xlsx,text/csv" className="sr-only" aria-label="Whatnot template file" onChange={(e) => {
        const file = e.target.files?.[0]; if (!file) return;
        const fd = new FormData(); fd.set("file", file);
        start(async () => {
          const r = await uploadTemplateAction(fd);
          setMsg(r.ok ? { ok: true, text: `Got it: ${r.data.columns} columns read from your file.${r.data.gotValues ? " The lists of categories and shipping weights were refreshed too." : ""}${r.data.unmapped.length ? ` Columns Resale Studio will leave blank: ${r.data.unmapped.join(", ")}.` : ""}` } : { ok: false, text: r.error });
          if (ref.current) ref.current.value = "";
          router.refresh();
        });
      }} />
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" disabled={pending} onClick={() => ref.current?.click()}>{pending ? "Reading…" : "Upload Whatnot's current template"}</Button>
        {!isDefault && <Button type="button" variant="ghost" disabled={pending} onClick={() => start(async () => { const r = await resetTemplateAction(); setMsg(r.ok ? { ok: true, text: "Back to the built-in columns." } : { ok: false, text: r.error }); router.refresh(); })}>Go back to the built-in columns</Button>}
      </div>
      {msg && <Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice>}
    </div>
  );
}

// ---------- sales file ----------

const STATE_LABEL: Record<SalesRowState, { label: string; tone: "sage" | "blush" | "amber" | "rose" | "neutral" }> = {
  new_sale: { label: "New sale", tone: "sage" }, update_sale: { label: "Fills in a recorded sale", tone: "sage" }, duplicate: { label: "Already imported", tone: "neutral" },
  refund: { label: "Refund", tone: "blush" }, adjustment: { label: "Tip or shipping", tone: "blush" }, already_counted: { label: "Already counted", tone: "neutral" },
  unmatched: { label: "No match: to Needs review", tone: "amber" }, review: { label: "To Needs review", tone: "amber" }, problem: { label: "Can't be read: to Needs review", tone: "rose" },
};
const signed = (c: number) => `${c < 0 ? "−" : c > 0 ? "+" : ""}${fmtCents(Math.abs(c))}`;

export function SalesImport({ fields, shows, fixedShowId, preload, onImported }: {
  fields: { key: SalesField; label: string; required: boolean }[]; shows: { id: string; title: string }[]; fixedShowId?: string | null;
  /** a file that is already stored (from "Add from a file"): read it from this address instead of asking her to choose it */
  preload?: { url: string; name: string } | null;
  /** called once the import is saved, with its record id */
  onImported?: (batchId: string) => void;
}) {
  const router = useRouter();
  const fileRef = useRef<File | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [showId, setShowId] = useState(fixedShowId ?? "");
  const [mapping, setMapping] = useState<SalesMapping | null>(null);
  const [manual, setManual] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Data<typeof previewSalesAction> | null>(null);
  const [done, setDone] = useState<Data<typeof commitSalesAction> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [showAll, setShowAll] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [usePrice, setUsePrice] = useState<Set<number>>(new Set());

  const body = (m: SalesMapping | null, man: Record<string, string>, sid: string, commit = false) => {
    const fd = new FormData();
    fd.set("file", fileRef.current!); if (m) fd.set("mapping", JSON.stringify(m)); fd.set("manual", JSON.stringify(man)); if (sid) fd.set("showId", sid);
    if (commit) { fd.set("confirmed", String(confirmed)); fd.set("useFilePrices", JSON.stringify([...usePrice])); }
    return fd;
  };
  const check = (m: SalesMapping | null = mapping, man = manual, sid = showId) => start(async () => {
    if (!fileRef.current) return;
    setError(null); setDone(null); setConfirmed(false);
    const r = await previewSalesAction(body(m, man, sid));
    if (r.ok) { setPreview(r.data); setMapping(r.data.mapping); } else { setPreview(null); setError(r.error); }
  });
  const commit = () => start(async () => {
    if (!fileRef.current) return;
    setError(null);
    const r = await commitSalesAction(body(mapping, manual, showId, true));
    if (r.ok) { setDone(r.data); setPreview(null); onImported?.(r.data.batchId); router.refresh(); } else setError(r.error);
  });
  const loaded = useRef(false);
  useEffect(() => {
    if (!preload || loaded.current) return;
    loaded.current = true;
    (async () => {
      try {
        const res = await fetch(preload.url, { credentials: "same-origin" });
        if (!res.ok) throw new Error(String(res.status));
        const f = new File([await res.blob()], preload.name, { type: "text/csv" });
        fileRef.current = f; setFileName(f.name); check(null, {}, showId);
      } catch { setError("The file couldn't be loaded. Go back and try again."); }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const acting = preview ? preview.counts.new_sale + preview.counts.update_sale + preview.counts.refund + preview.counts.adjustment : 0;
  const toReview = preview ? preview.counts.unmatched + preview.counts.review + preview.counts.problem : 0;
  const diffs = preview ? preview.rows.filter((r) => r.priceDiffersCents !== null) : [];
  const rows: SalesRow[] = preview ? (showAll ? preview.rows : preview.rows.filter((r) => r.review || r.needsConfirm || r.priceDiffersCents !== null || !!r.assumption || !!r.unbound)) : [];

  return (
    <div className="space-y-4">
      {!fixedShowId && shows.length > 0 && (
        <Field label="Is this file from one show?" hint="Choosing the show lets rows without an item number match by the show label number (#1, #2…).">
          <Select value={showId} onChange={(e) => { setShowId(e.target.value); if (fileRef.current) check(mapping, manual, e.target.value); }}>
            <option value="">Not sure, or several shows</option>
            {shows.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
          </Select>
        </Field>
      )}
      {preload ? <p className="rounded-2xl border border-taupe-soft bg-paper p-3 text-sm">File: <span className="font-medium">{preload.name}</span></p> : <label className="block">
        <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Report from Whatnot (.csv)</span>
        <input type="file" accept=".csv,text/csv" className="block w-full rounded-2xl border border-taupe-soft bg-paper p-3 text-base file:mr-3 file:rounded-full file:border-0 file:bg-charcoal file:px-4 file:py-2 file:text-ivory"
          onChange={(e) => { const f = e.target.files?.[0] ?? null; fileRef.current = f; setFileName(f?.name ?? null); setPreview(null); setDone(null); setMapping(null); setManual({}); setShowAll(false); setUsePrice(new Set()); if (f) check(null, {}, showId); }} />
      </label>}
      {pending && <p className="text-sm text-charcoal-soft" role="status">Working on {fileName}…</p>}
      {error && <Notice tone="rose">{error}</Notice>}

      {preview && (
        <div className="space-y-4 animate-rise">
          {preview.format === "whatnot_financial_report" ? <Notice tone="sage" title="This is Whatnot's Financial report">The columns match what Whatnot documents, so they were matched automatically.</Notice>
            : preview.format === "whatnot_weekly_orders_report" ? <Notice tone="sage" title="This is Whatnot's Weekly Orders report">The columns match Whatnot&apos;s help article for this report, so they were matched automatically.</Notice>
            : <Notice tone="amber" title="This isn't a layout Resale Studio recognizes">Check the column matching below before importing.</Notice>}
          {preview.missing.length > 0 && <Notice tone="rose" title="Columns needed to continue">Tell Resale Studio which column is the {preview.missing.map((m) => fields.find((f) => f.key === m)?.label.toLowerCase()).join(" and which is the ")}.</Notice>}

          <details className="rounded-2xl border border-taupe-soft/70 p-3" open={preview.missing.length > 0 || preview.format === "unknown"}>
            <summary className="cursor-pointer font-medium">Column matching</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {fields.map((f) => (
                <Field key={f.key} label={`${f.label}${f.required ? " (needed)" : ""}`}>
                  <Select value={mapping?.[f.key] ?? ""} onChange={(e) => setMapping((m) => ({ ...(m ?? {}), [f.key]: e.target.value || null }))}>
                    <option value="">Not in this file</option>
                    {preview.headers.filter(Boolean).map((h) => <option key={h}>{h}</option>)}
                  </Select>
                </Field>
              ))}
            </div>
            <Button type="button" variant="secondary" className="mt-3" disabled={pending} onClick={() => check()}>Check again with these columns</Button>
          </details>

          {preview.missing.length === 0 && (
            <>
              <div className="overflow-x-auto rounded-2xl border border-taupe-soft/70 bg-paper">
                <table className="min-w-full text-left text-sm">
                  <caption className="px-3 pt-2 text-left font-medium">Every row in the file, by type</caption>
                  <thead><tr className="text-charcoal-soft"><th scope="col" className="px-3 py-2 font-medium">Type</th><th scope="col" className="px-3 py-2 text-right font-medium">Rows</th><th scope="col" className="px-3 py-2 text-right font-medium">Amount in the file</th></tr></thead>
                  <tbody>{preview.byType.map((b) => <tr key={b.type} className="border-t border-taupe-soft/60"><th scope="row" className="px-3 py-2 font-normal">{b.label}</th><td className="px-3 py-2 text-right tabular-nums">{b.rows}</td><td className="px-3 py-2 text-right tabular-nums">{b.amountCents ? signed(b.amountCents) : "–"}</td></tr>)}</tbody>
                </table>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {([["Revenue", preview.net.revenueCents], ["Fees", preview.net.feesCents], ["Shipping you paid", preview.net.shippingCents]] as const).map(([label, c]) => (
                  <div key={label} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3"><div className="font-display text-xl tabular-nums">{signed(c)}</div><div className="text-xs text-charcoal-soft">{label}, if you import</div></div>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {(Object.keys(STATE_LABEL) as SalesRowState[]).filter((s) => preview.counts[s] > 0).map((s) => (
                  <div key={s} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3"><div className="font-display text-2xl tabular-nums">{preview.counts[s]}</div><div className="text-sm text-charcoal-soft">{STATE_LABEL[s].label}</div></div>
                ))}
              </div>
              {!preview.hasFees && <Notice tone="amber">This file has no fee columns, so fees on new sales will be estimates from your Whatnot fee settings.</Notice>}
              {preview.rows.some((r) => r.unbound) && <Notice tone="blush" title="Some sales are “one of these”">When several identical items could be the one that sold, no item is picked now. You&apos;ll scan the one you actually pick when you pack the order.</Notice>}

              {rows.length > 0 && (
                <ul className="space-y-2">
                  {rows.map((r) => (
                    <li key={r.index} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">Row {r.index}: {r.title ?? r.sku ?? r.rawType ?? "Untitled"}</span>
                        <Badge tone={STATE_LABEL[r.state].tone}>{STATE_LABEL[r.state].label}</Badge>
                      </div>
                      <div className="text-sm text-charcoal-soft">
                        {r.orderId ? `Order ${r.orderId}` : "No order number"}{r.priceCents !== null ? ` · ${fmtCents(r.priceCents)}` : r.amountCents !== null ? ` · ${signed(r.amountCents)}` : ""}{r.buyer ? ` · ${r.buyer}` : ""}
                        {r.items.length > 0 && ` · ${r.items.map((i) => i.code).join(", ")}`}
                      </div>
                      <div className="mt-1 text-sm">{r.message}</div>
                      {r.interpretation && <div className={cn("mt-1 text-sm", r.needsConfirm ? "text-[#8a6420]" : "text-charcoal-soft")}>{r.needsConfirm ? "Please check: " : ""}{r.interpretation}</div>}
                      {r.assumption && <div className="mt-1 text-sm text-[#8a6420]">{r.assumption}</div>}
                      {(r.effect.revenueCents !== 0 || r.effect.feesCents !== 0 || r.effect.shippingCents !== 0) && (
                        <div className="mt-1 text-xs text-charcoal-soft">Effect: revenue {signed(r.effect.revenueCents)}, fees {signed(r.effect.feesCents)}, shipping {signed(r.effect.shippingCents)}</div>
                      )}
                      {r.priceDiffersCents !== null && r.priceCents !== null && (
                        <label className="mt-2 flex min-h-11 items-center gap-3 rounded-xl bg-amber-soft p-2 text-sm text-[#8a6420]">
                          <input type="checkbox" className="h-6 w-6 shrink-0" checked={usePrice.has(r.index)} onChange={(e) => setUsePrice((s) => { const n = new Set(s); if (e.target.checked) n.add(r.index); else n.delete(r.index); return n; })} />
                          <span>Recorded at {fmtCents(r.priceDiffersCents)}; Whatnot says {fmtCents(r.priceCents - r.discountCents)}. <b>Use Whatnot&apos;s number</b> (kept in the sale&apos;s history). Unticked, your number stays and the difference goes to Needs review.</span>
                        </label>
                      )}
                      {r.state === "unmatched" && (
                        <div className="mt-2"><Input className="h-11" placeholder="Item number, e.g. ITM-000123" aria-label={`Item number for row ${r.index}`} autoCapitalize="characters" value={manual[String(r.index)] ?? ""}
                          onChange={(e) => setManual((m) => ({ ...m, [String(r.index)]: e.target.value }))} /></div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {Object.values(manual).some((v) => v.trim()) && <Button type="button" variant="secondary" disabled={pending} onClick={() => check()}>Check my matches</Button>}
                {diffs.length > 1 && <Button type="button" variant="ghost" onClick={() => setUsePrice(usePrice.size === diffs.length ? new Set() : new Set(diffs.map((d) => d.index)))}>{usePrice.size === diffs.length ? "Keep all my prices" : "Use Whatnot's number for all"}</Button>}
                <button type="button" className="min-h-11 text-sm underline" onClick={() => setShowAll(!showAll)}>{showAll ? "Show only rows that need a look" : `Show all rows${preview.totalRows > preview.rows.length ? ` (first ${preview.rows.length} of ${preview.totalRows})` : ""}`}</button>
              </div>
              <div className="space-y-3 rounded-2xl bg-ivory-deep p-4">
                <p className="text-sm">{acting > 0 ? `Ready to record ${acting} ${acting === 1 ? "row" : "rows"}.` : "Nothing new to record from this file."}{toReview ? ` ${toReview} ${toReview === 1 ? "row goes" : "rows go"} to Needs review, where you can match ${toReview === 1 ? "it" : "them"} or mark ${toReview === 1 ? "it" : "them"} expected.` : ""} Nothing in the file is skipped without being listed.</p>
                {preview.needsConfirm > 0 && (
                  <label className="flex min-h-11 items-center gap-3 font-medium">
                    <input type="checkbox" className="h-6 w-6 shrink-0" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                    <span>These look right: I checked the {preview.needsConfirm} {preview.needsConfirm === 1 ? "row" : "rows"} marked &ldquo;Please check&rdquo;.</span>
                  </label>
                )}
                <Button type="button" size="lg" disabled={pending || (acting === 0 && toReview === 0) || (preview.needsConfirm > 0 && !confirmed)} onClick={commit}>{pending ? "Recording…" : acting ? `Record ${acting} ${acting === 1 ? "row" : "rows"}` : "Send to Needs review"}</Button>
                <p className="text-xs text-charcoal-soft">You can undo the whole import afterwards under &ldquo;Imports&rdquo;.</p>
              </div>
            </>
          )}
        </div>
      )}

      {done && (
        <div className="space-y-3 animate-pop">
          <Notice tone="sage" title="Done">
            {done.created} new {done.created === 1 ? "sale" : "sales"}, {done.updated} recorded {done.updated === 1 ? "sale" : "sales"} filled in, {done.refunds} {done.refunds === 1 ? "refund" : "refunds"}, {done.adjustments} tips and shipping {done.adjustments === 1 ? "line" : "lines"}{done.alreadyCounted ? `, ${done.alreadyCounted} already counted` : ""}, {done.duplicates} already imported.
            {" "}Revenue {signed(done.net.revenueCents)}, fees {signed(done.net.feesCents)}, shipping {signed(done.net.shippingCents)}.
          </Notice>
          {done.unmatched + done.reviewed + done.failed > 0 && (
            <Notice tone="amber" title={`${done.unmatched + done.reviewed + done.failed} ${done.unmatched + done.reviewed + done.failed === 1 ? "row is" : "rows are"} in Needs review`}>
              <a className="underline" href="/whatnot?tab=review">Open Needs review</a> to match them to an item or sale, record them as an adjustment, or mark them expected.
            </Notice>
          )}
          {done.priceDifferences.length > 0 && (
            <Notice tone="amber" title="Price differences">
              <ul className="mt-1 list-disc pl-5">{done.priceDifferences.map((d) => <li key={d.row}>{d.itemCode}: recorded {fmtCents(d.recordedCents)}, Whatnot says {fmtCents(d.fileCents)}: {d.used ? "Whatnot's number used" : "kept yours, in Needs review"}</li>)}</ul>
            </Notice>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- imports and rollback ----------

export type ImportRow = { id: string; filename: string | null; status: string; when: string; acted: number; blocked: number; rows: number };
export function ImportsList({ imports }: { imports: ImportRow[] }) {
  const router = useRouter();
  const [open, setOpen] = useState<string | null>(null);
  const [plan, setPlan] = useState<Data<typeof previewRollbackAction> | null>(null);
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  if (!imports.length) return <p className="text-sm text-charcoal-soft">No Whatnot imports yet. Imports you make appear here, and any of them can be undone.</p>;
  return (
    <ul className="space-y-2">
      {imports.map((b) => (
        <li key={b.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{b.filename ?? "Whatnot import"}</span>
            <Badge tone={b.status === "rolled_back" ? "neutral" : b.blocked ? "amber" : "sage"}>{b.status === "rolled_back" ? "Undone" : b.blocked ? `${b.blocked} not undone` : "In the books"}</Badge>
          </div>
          <div className="text-sm text-charcoal-soft">{b.when} · {b.rows} rows · {b.acted} changes</div>
          {b.status !== "rolled_back" && b.acted > 0 && open !== b.id && (
            <button type="button" className="mt-1 min-h-11 text-sm underline" onClick={() => start(async () => { setMsg(null); setOpen(b.id); const r = await previewRollbackAction(b.id); if (r.ok) setPlan(r.data); else setMsg({ ok: false, text: r.error }); })}>Undo this import…</button>
          )}
          {open === b.id && plan && (
            <div className="mt-2 space-y-2">
              <ul className="space-y-1 text-sm">{plan.lines.map((l) => <li key={l.id} className={l.ok ? "" : "text-rose"}>Row {l.row}: {l.summary ?? l.action.replace(/_/g, " ")}{l.ok ? "" : `. Can't be undone: ${l.reason}`}</li>)}</ul>
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why? (kept in the history)" aria-label="Why this import is being undone" />
              <div className="flex gap-2">
                <Button type="button" variant="danger" disabled={pending} onClick={() => start(async () => {
                  const r = await rollbackAction(b.id, reason);
                  if (r.ok) { setMsg({ ok: r.data.blocked.length === 0, text: `${r.data.undone} undone.${r.data.blocked.length ? ` ${r.data.blocked.length} left as they are, with the reason.` : ""}` }); setOpen(null); router.refresh(); }
                  else setMsg({ ok: false, text: r.error });
                })}>{pending ? "Undoing…" : `Undo ${plan.lines.filter((l) => l.ok).length} ${plan.lines.filter((l) => l.ok).length === 1 ? "change" : "changes"}`}</Button>
                <Button type="button" variant="ghost" onClick={() => setOpen(null)}>Keep it</Button>
              </div>
            </div>
          )}
        </li>
      ))}
      {msg && <Notice tone={msg.ok ? "sage" : "amber"}>{msg.text}</Notice>}
    </ul>
  );
}

// ---------- Needs review ----------

export type ReviewView = { key: string; title: string; detail: string; amount: string | null; actions: ("match_item" | "match_sale" | "adjustment" | "use_price" | "expected")[]; link: { href: string; label: string } | null; canFin: boolean };
export function ReviewList({ items }: { items: ReviewView[] }) {
  if (!items.length) return <Notice tone="sage" title="Nothing needs a look">Rows Whatnot&apos;s reports can&apos;t place, and anything that disagrees between Whatnot and here, show up in this list.</Notice>;
  return <ul className="space-y-3">{items.map((i) => <ReviewCard key={i.key} item={i} />)}</ul>;
}
function ReviewCard({ item }: { item: ReviewView }) {
  const router = useRouter();
  const [mode, setMode] = useState<ReviewView["actions"][number] | null>(null);
  const [v, setV] = useState({ itemCode: "", saleRef: "", kind: "other", amount: "", reason: "" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const LABEL = { match_item: "Match to an item", match_sale: "Match to a sale or order", adjustment: "Record as an adjustment", use_price: "Use Whatnot's number", expected: "Mark expected" } as const;
  const go = (action: ReviewView["actions"][number]) => start(async () => {
    setMsg(null);
    const r = await reviewAction({ key: item.key, action, ...v });
    if (r.ok) { setMsg({ ok: true, text: r.data }); setMode(null); router.refresh(); } else setMsg({ ok: false, text: r.error });
  });
  return (
    <li className="rounded-2xl border border-taupe-soft/70 bg-paper p-4">
      <div className="flex flex-wrap items-start justify-between gap-2"><span className="font-medium">{item.title}</span>{item.amount && <span className="tabular-nums">{item.amount}</span>}</div>
      <p className="mt-1 text-sm text-charcoal-soft">{item.detail}</p>
      {item.link && <a className="mt-1 inline-block min-h-11 text-sm underline" href={item.link.href}>{item.link.label}</a>}
      <div className="mt-2 flex flex-wrap gap-2">
        {item.actions.map((a) => (
          <Button key={a} type="button" size="sm" variant={mode === a ? "primary" : "secondary"} disabled={pending}
            onClick={() => (a === "use_price" ? go(a) : setMode(mode === a ? null : a))}>{LABEL[a]}</Button>
        ))}
      </div>
      {mode === "match_item" && <div className="mt-3 flex gap-2"><Input value={v.itemCode} onChange={(e) => setV({ ...v, itemCode: e.target.value })} placeholder="Item number, e.g. ITM-000123" autoCapitalize="characters" aria-label="Item number" /><Button type="button" disabled={pending || !v.itemCode.trim()} onClick={() => go("match_item")}>Match</Button></div>}
      {mode === "match_sale" && <div className="mt-3 flex gap-2"><Input value={v.saleRef} onChange={(e) => setV({ ...v, saleRef: e.target.value })} placeholder="Item number or Whatnot order number" aria-label="Item number or order number of the sale" /><Button type="button" disabled={pending || !v.saleRef.trim()} onClick={() => go("match_sale")}>Match</Button></div>}
      {mode === "adjustment" && (
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <Select value={v.kind} onChange={(e) => setV({ ...v, kind: e.target.value })} aria-label="Kind of adjustment">
            <option value="tip">Tip from a buyer</option><option value="shipping_adjustment">Shipping adjustment</option><option value="carrier_adjustment">Carrier adjustment</option><option value="fee_adjustment">Fee adjustment</option><option value="other">Something else</option>
          </Select>
          <Input value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} inputMode="decimal" placeholder="Amount (blank = the row's)" aria-label="Amount, minus for money taken" />
          <Button type="button" disabled={pending} onClick={() => go("adjustment")}>Record</Button>
        </div>
      )}
      {mode === "expected" && <div className="mt-3 flex gap-2"><Input value={v.reason} onChange={(e) => setV({ ...v, reason: e.target.value })} placeholder="Why is this expected?" aria-label="Why this is expected" /><Button type="button" disabled={pending || v.reason.trim().length < 3} onClick={() => go("expected")}>Save</Button></div>}
      {msg && <div className="mt-2"><Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice></div>}
    </li>
  );
}

// ---------- automatic or by hand ----------

export type SyncRow = { key: string; label: string; automatic: boolean; detail: string };
export function SyncPanel({ rows, hasToken, canFin, isOwner, liveSync }: { rows: SyncRow[]; hasToken: boolean; canFin: boolean; isOwner: boolean; liveSync: boolean }) {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [plan, setPlan] = useState<Data<typeof planPushAction> | null>(null);
  const [ids, setIds] = useState({ categoryId: "", dimensionProfileId: "" });
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>, ok: (d: never) => string) => start(async () => {
    setMsg(null); const r = await fn(); if (r.ok) { setMsg({ ok: true, text: ok(r.data as never) }); router.refresh(); } else setMsg({ ok: false, text: r.error });
  });
  return (
    <div className="space-y-3">
      <ul className="divide-y divide-taupe-soft/60 rounded-2xl border border-taupe-soft/70 bg-paper">
        {rows.map((r) => (
          <li key={r.key} className="flex items-start justify-between gap-3 p-3">
            <div><div className="font-medium">{r.label}</div><div className="text-sm text-charcoal-soft">{r.detail}</div></div>
            <Badge tone={r.automatic ? "sage" : "neutral"}>{r.automatic ? "Automatic" : "Manual"}</Badge>
          </li>
        ))}
      </ul>
      <p className="text-xs text-charcoal-soft">A row says Automatic only after a real call to Whatnot worked. The connection was written from Whatnot&apos;s documentation and has not yet been run against a real Whatnot account.</p>
      {hasToken && canFin && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" disabled={pending} onClick={() => run(syncOrdersAction, (d: { created: number; updated: number; duplicates: number; reviewed: number }) => `Orders read: ${d.created} new, ${d.updated} filled in, ${d.duplicates} already here, ${d.reviewed} to Needs review.`)}>Read orders from Whatnot</Button>
          <Button type="button" variant="secondary" disabled={pending} onClick={() => run(syncShipmentsAction, (d: { tracked: number; differences: number }) => `Shipments read: ${d.tracked} tracking numbers added, ${d.differences} differences to Needs review.`)}>Read shipments</Button>
        </div>
      )}
      {hasToken && isOwner && (
        <details className="rounded-2xl bg-ivory-deep p-4">
          <summary className="cursor-pointer font-medium">Send prepared listings and quantities to Whatnot</summary>
          <p className="mt-2 text-sm">{liveSync ? "Sending is switched on in the server settings." : "Sending is off (WHATNOT_LIVE_SYNC isn't set). You can still see what would change."} Nothing is sent until you approve the exact list below.</p>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <Input value={ids.categoryId} onChange={(e) => setIds({ ...ids, categoryId: e.target.value })} placeholder="Whatnot category id (for new listings)" aria-label="Whatnot category id" />
            <Input value={ids.dimensionProfileId} onChange={(e) => setIds({ ...ids, dimensionProfileId: e.target.value })} placeholder="Whatnot dimension profile id" aria-label="Whatnot dimension profile id" />
          </div>
          <Button type="button" className="mt-2" variant="secondary" disabled={pending} onClick={() => start(async () => { setMsg(null); const r = await planPushAction(ids); if (r.ok) setPlan(r.data); else setMsg({ ok: false, text: r.error }); })}>Show what would change</Button>
          {plan && (
            <div className="mt-3 space-y-2">
              {plan.steps.length === 0 ? <p className="text-sm">Nothing to change. Whatnot already matches.</p> : (
                <ul className="list-disc space-y-1 pl-5 text-sm">{plan.steps.map((s, n) => <li key={n}>{s.kind === "set_quantity" ? `${s.label}: quantity ${s.remote ?? "unknown"} → ${s.local}` : s.kind === "set_sku_price" ? `${s.label}: item number ${s.remoteSku ?? "none"} → ${s.sku}${s.priceCents !== null ? `, price ${s.remotePriceCents === null ? "none" : fmtCents(s.remotePriceCents)} → ${fmtCents(s.priceCents)}` : ""}` : s.kind === "create" ? `Create ${s.label} (${s.sku}), ${s.quantity} available` : `${s.label}: ${s.reason}`}</li>)}</ul>
              )}
              {plan.steps.some((s) => s.kind !== "blocked") && <Button type="button" disabled={pending || !plan.liveSync} onClick={() => run(() => executePushAction(plan, plan.hash, ids), (d: { applied: number }) => `Sent: ${d.applied} changes.`)}>Approve and send these changes</Button>}
            </div>
          )}
        </details>
      )}
      {msg && <Notice tone={msg.ok ? "sage" : "amber"}>{msg.text}</Notice>}
    </div>
  );
}

// ---------- first upload of a listing file ----------

const FIRST_UPLOAD = [
  ["small", "I uploaded a file with only 2 or 3 items first."],
  ["drafts", "They arrived in Whatnot as drafts (inventory) or temporary listings (show)."],
  ["fields", "Category, sub category, condition, price and shipping weight came in as I expected."],
  ["sku", "The SKU on each listing in Whatnot is the item number from Resale Studio."],
  ["photos", "I added at least one photo to each listing in Whatnot."],
  ["once", "I uploaded the file only once (a second upload makes duplicates)."],
] as const;
export function FirstUploadChecklist({ last }: { last: { at: string; rejection: string | null } | null }) {
  const router = useRouter();
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const [rejection, setRejection] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="space-y-2">
      {FIRST_UPLOAD.map(([k, label]) => (
        <label key={k} className="flex min-h-11 items-center gap-3"><input type="checkbox" className="h-6 w-6 shrink-0" checked={!!checks[k]} onChange={(e) => setChecks({ ...checks, [k]: e.target.checked })} /><span>{label}</span></label>
      ))}
      <Field label="Did Whatnot refuse anything? Paste its exact message here" hint="Kept with the date, so the file can be fixed. Leave empty if it went in fine.">
        <textarea className="min-h-24 w-full rounded-2xl border border-taupe-soft bg-paper p-3 text-base" value={rejection} onChange={(e) => setRejection(e.target.value)} maxLength={5000} />
      </Field>
      <Button type="button" variant="secondary" disabled={pending} onClick={() => start(async () => { const r = await saveUploadNoteAction({ checks, rejection }); setMsg(r.ok ? "Saved." : r.error); router.refresh(); })}>Save this upload check</Button>
      {last && <p className="text-sm text-charcoal-soft">Last saved {last.at}.{last.rejection ? ` Whatnot's message: “${last.rejection.slice(0, 300)}”` : " No refusal noted."}</p>}
      {msg && <p className="text-sm" role="status">{msg}</p>}
    </div>
  );
}


// ---------- payouts file ----------

export function PayoutImport({ fields }: { fields: { key: PayoutField; label: string; required: boolean }[] }) {
  const router = useRouter();
  const fileRef = useRef<File | null>(null);
  const [mapping, setMapping] = useState<PayoutMapping | null>(null);
  const [preview, setPreview] = useState<Data<typeof previewPayoutsAction> | null>(null);
  const [done, setDone] = useState<Data<typeof commitPayoutsAction> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const body = (m: PayoutMapping | null) => { const fd = new FormData(); fd.set("file", fileRef.current!); if (m) fd.set("mapping", JSON.stringify(m)); return fd; };
  const check = (m: PayoutMapping | null = mapping) => start(async () => {
    if (!fileRef.current) return;
    setError(null); setDone(null);
    const r = await previewPayoutsAction(body(m));
    if (r.ok) { setPreview(r.data); setMapping(r.data.mapping); } else { setPreview(null); setError(r.error); }
  });
  return (
    <div className="space-y-4">
      <label className="block">
        <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Payout file (.csv)</span>
        <input type="file" accept=".csv,text/csv" className="block w-full rounded-2xl border border-taupe-soft bg-paper p-3 text-base file:mr-3 file:rounded-full file:border-0 file:bg-charcoal file:px-4 file:py-2 file:text-ivory"
          onChange={(e) => { fileRef.current = e.target.files?.[0] ?? null; setPreview(null); setDone(null); setMapping(null); if (fileRef.current) check(null); }} />
      </label>
      {pending && <p className="text-sm text-charcoal-soft" role="status">Working…</p>}
      {error && <Notice tone="rose">{error}</Notice>}
      {preview && (
        <div className="space-y-3 animate-rise">
          <details className="rounded-2xl border border-taupe-soft/70 p-3" open>
            <summary className="cursor-pointer font-medium">Column matching</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {fields.map((f) => (
                <Field key={f.key} label={`${f.label}${f.required ? " (needed)" : ""}`}>
                  <Select value={mapping?.[f.key] ?? ""} onChange={(e) => setMapping((m) => ({ ...(m ?? {}), [f.key]: e.target.value || null }))}>
                    <option value="">Not in this file</option>
                    {preview.headers.filter(Boolean).map((h) => <option key={h}>{h}</option>)}
                  </Select>
                </Field>
              ))}
            </div>
            <Button type="button" variant="secondary" className="mt-3" disabled={pending} onClick={() => check()}>Check again with these columns</Button>
          </details>
          {preview.missing.length > 0 ? <Notice tone="rose">Choose which column is the {preview.missing.map((m) => fields.find((f) => f.key === m)?.label.toLowerCase()).join(" and which is the ")}.</Notice> : (
            <>
              {!preview.hasRefColumn && <Notice tone="amber">This file has no payout number, so the date and amount are used to spot repeats.</Notice>}
              <ul className="divide-y divide-taupe-soft/70 rounded-2xl border border-taupe-soft/70 bg-paper">
                {preview.rows.slice(0, 50).map((r) => (
                  <li key={r.index} className="flex items-center justify-between gap-3 p-3 text-sm">
                    <span>{r.date ?? "No date"}{r.note ? ` · ${r.note}` : ""}{r.message ? ` · ${r.message}` : ""}</span>
                    <span className="flex items-center gap-2"><Money cents={r.amountCents} /><Badge tone={r.state === "new" ? "sage" : r.state === "duplicate" ? "neutral" : "rose"}>{r.state === "new" ? "New" : r.state === "duplicate" ? "Already in" : "Can't read"}</Badge></span>
                  </li>
                ))}
              </ul>
              {preview.totalRows > 50 && <p className="text-sm text-charcoal-soft">Showing the first 50 of {preview.totalRows} rows.</p>}
              <Button type="button" size="lg" disabled={pending || preview.newCount === 0} onClick={() => start(async () => {
                const r = await commitPayoutsAction(body(mapping));
                if (r.ok) { setDone(r.data); setPreview(null); router.refresh(); } else setError(r.error);
              })}>{preview.newCount === 0 ? "Nothing new to add" : `Add ${preview.newCount} ${preview.newCount === 1 ? "payout" : "payouts"}`}</Button>
            </>
          )}
        </div>
      )}
      {done && <Notice tone="sage" title="Done">{done.imported} {done.imported === 1 ? "payout" : "payouts"} added ({fmtCents(done.totalCents)}), {done.duplicates} already in and skipped{done.failed ? `, ${done.failed} couldn't be read` : ""}.</Notice>}
    </div>
  );
}
