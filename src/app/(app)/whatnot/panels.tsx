"use client";
import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Field, Input, Money, Notice, Select, Thumb } from "@/components/ui";
import { cn } from "@/lib/cn";
import { fmtCents } from "@/lib/money";
import type { PayoutField, PayoutMapping, SalesField, SalesMapping, SalesRow, SalesRowState } from "@/server/whatnot";
import {
  commitPayoutsAction, commitSalesAction, previewExportAction, previewPayoutsAction, previewSalesAction, pullOrdersAction,
  resetTemplateAction, testConnectionAction, uploadTemplateAction,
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
                  <div className="text-charcoal-soft">{order.status.replace(/_/g, " ")}{order.saleType ? ` · ${order.saleType.replace(/_/g, " ")}` : ""}{order.orderedAt ? ` · ${new Date(order.orderedAt).toLocaleString()}` : ""}</div>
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
  const [customShip, setCustomShip] = useState(!!f.shippingProfile && !profile.shippingProfiles.includes(f.shippingProfile));
  const [pending, start] = useTransition();
  const [preview, setPreview] = useState<Data<typeof previewExportAction> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => { setF((p) => ({ ...p, [k]: v })); setPreview(null); };
  const shown = useMemo(() => { const s = q.trim().toLowerCase(); return s ? candidates.filter((c) => `${c.code} ${c.name} ${c.detail}`.toLowerCase().includes(s)) : candidates; }, [q, candidates]);
  const form: ExportForm = { ...f, itemIds: source === "items" ? [...picked] : [], showId: source === "show" ? showId || null : null };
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
            {Object.entries({ ...form, itemIds: form.itemIds.join(","), showId: form.showId ?? "", offerable: String(form.offerable) }).map(([k, v]) => <input key={k} type="hidden" name={k} value={String(v)} />)}
            <Button type="submit">Download file ({preview.rowCount} {preview.rowCount === 1 ? "row" : "rows"})</Button>
          </form>
        )}
      </div>
      {!ready && <p className="text-sm text-charcoal-soft">{source === "items" ? "Select at least one item to continue." : "Choose a show to continue."}</p>}

      {preview && (
        <div className="space-y-3 animate-rise">
          <Notice tone="sage" title={`${preview.itemCount} ${preview.itemCount === 1 ? "item" : "items"} in ${preview.rowCount} ${preview.rowCount === 1 ? "row" : "rows"}`}>Nothing is sent to Whatnot. Download the file, then upload it yourself in Whatnot&apos;s Seller Hub.</Notice>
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
  new_sale: { label: "New sale", tone: "sage" }, update_sale: { label: "Fills in a show sale", tone: "sage" }, duplicate: { label: "Already imported", tone: "neutral" },
  unmatched: { label: "Needs matching", tone: "amber" }, not_a_sale: { label: "Not a sale", tone: "neutral" }, problem: { label: "Can't import", tone: "rose" },
};

export function SalesImport({ fields, shows, fixedShowId }: {
  fields: { key: SalesField; label: string; required: boolean }[]; shows: { id: string; title: string }[]; fixedShowId?: string | null;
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

  const body = (m: SalesMapping | null, man: Record<string, string>, sid: string) => {
    const fd = new FormData();
    fd.set("file", fileRef.current!); if (m) fd.set("mapping", JSON.stringify(m)); fd.set("manual", JSON.stringify(man)); if (sid) fd.set("showId", sid);
    return fd;
  };
  const check = (m: SalesMapping | null = mapping, man = manual, sid = showId) => start(async () => {
    if (!fileRef.current) return;
    setError(null); setDone(null);
    const r = await previewSalesAction(body(m, man, sid));
    if (r.ok) { setPreview(r.data); setMapping(r.data.mapping); } else { setPreview(null); setError(r.error); }
  });
  const commit = () => start(async () => {
    if (!fileRef.current) return;
    setError(null);
    const r = await commitSalesAction(body(mapping, manual, showId));
    if (r.ok) { setDone(r.data); setPreview(null); router.refresh(); } else setError(r.error);
  });
  const willDo = preview ? preview.counts.new_sale + preview.counts.update_sale : 0;
  const rows: SalesRow[] = preview ? (showAll ? preview.rows : preview.rows.filter((r) => r.state === "unmatched" || r.state === "problem" || r.priceDiffersCents !== null || !!r.assumption)) : [];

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
      <label className="block">
        <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Sales file from Whatnot (.csv)</span>
        <input type="file" accept=".csv,text/csv" className="block w-full rounded-2xl border border-taupe-soft bg-paper p-3 text-base file:mr-3 file:rounded-full file:border-0 file:bg-charcoal file:px-4 file:py-2 file:text-ivory"
          onChange={(e) => { const f = e.target.files?.[0] ?? null; fileRef.current = f; setFileName(f?.name ?? null); setPreview(null); setDone(null); setMapping(null); setManual({}); setShowAll(false); if (f) check(null, {}, showId); }} />
      </label>
      {pending && <p className="text-sm text-charcoal-soft" role="status">Working on {fileName}…</p>}
      {error && <Notice tone="rose">{error}</Notice>}

      {preview && (
        <div className="space-y-4 animate-rise">
          {preview.format === "whatnot_financial_report"
            ? <Notice tone="sage" title="This is Whatnot's Financial report">The columns match what Whatnot documents, so they were matched automatically.</Notice>
            : <Notice tone="amber" title="This isn't a layout Resale Studio recognizes">Check the column matching below before importing. Whatnot only publishes the layout of its Financial report.</Notice>}
          {preview.missing.length > 0 && <Notice tone="rose" title="Two columns are needed to continue">Tell Resale Studio which column is the {preview.missing.map((m) => fields.find((f) => f.key === m)?.label.toLowerCase()).join(" and which is the ")}.</Notice>}

          <details className="rounded-2xl border border-taupe-soft/70 p-3" open={preview.missing.length > 0 || preview.format !== "whatnot_financial_report"}>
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
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {(Object.keys(STATE_LABEL) as SalesRowState[]).filter((s) => preview.counts[s] > 0).map((s) => (
                  <div key={s} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
                    <div className="font-display text-2xl tabular-nums">{preview.counts[s]}</div>
                    <div className="text-sm text-charcoal-soft">{STATE_LABEL[s].label}</div>
                  </div>
                ))}
              </div>
              {!preview.hasFees && <Notice tone="amber">This file has no fee columns, so fees on new sales will be estimates from your Whatnot fee settings.</Notice>}

              {rows.length > 0 && (
                <ul className="space-y-2">
                  {rows.map((r) => (
                    <li key={r.index} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">Row {r.index}: {r.title ?? r.sku ?? "Untitled"}</span>
                        <Badge tone={STATE_LABEL[r.state].tone}>{STATE_LABEL[r.state].label}</Badge>
                      </div>
                      <div className="text-sm text-charcoal-soft">
                        {r.orderId ? `Order ${r.orderId}` : "No order number"}{r.priceCents !== null ? ` · ${fmtCents(r.priceCents)}` : ""}{r.buyer ? ` · ${r.buyer}` : ""}
                        {r.items.length > 0 && ` · ${r.items.map((i) => i.code).join(", ")}`}
                      </div>
                      <div className="mt-1 text-sm">{r.message}</div>
                      {r.assumption && <div className="mt-1 text-sm text-[#8a6420]">{r.assumption}</div>}
                      {r.priceDiffersCents !== null && r.priceCents !== null && (
                        <div className="mt-1 text-sm text-[#8a6420]">During the show this was recorded at {fmtCents(r.priceDiffersCents)}; Whatnot&apos;s file says {fmtCents(r.priceCents - r.discountCents)}. The recorded price is kept. Fix it under Sales if the file is right.</div>
                      )}
                      {r.state === "unmatched" && (
                        <div className="mt-2 flex gap-2">
                          <Input className="h-11" placeholder="Item number, e.g. ITM-000123" aria-label={`Item number for row ${r.index}`} autoCapitalize="characters" value={manual[String(r.index)] ?? ""}
                            onChange={(e) => setManual((m) => ({ ...m, [String(r.index)]: e.target.value }))} />
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {Object.values(manual).some((v) => v.trim()) && <Button type="button" variant="secondary" disabled={pending} onClick={() => check()}>Check my matches</Button>}
                <button type="button" className="min-h-11 text-sm underline" onClick={() => setShowAll(!showAll)}>{showAll ? "Show only rows that need a look" : `Show all rows${preview.totalRows > preview.rows.length ? ` (first ${preview.rows.length} of ${preview.totalRows})` : ""}`}</button>
              </div>
              <div className="rounded-2xl bg-ivory-deep p-4">
                <p className="mb-3 text-sm">{willDo > 0
                  ? `Ready to record ${preview.counts.new_sale} new ${preview.counts.new_sale === 1 ? "sale" : "sales"}${preview.counts.update_sale ? ` and fill in real fees on ${preview.counts.update_sale} show ${preview.counts.update_sale === 1 ? "sale" : "sales"}` : ""}. Rows that still need matching are left out and can be imported later from the same file.`
                  : "Nothing new to record from this file."}</p>
                <Button type="button" size="lg" disabled={pending || willDo === 0} onClick={commit}>{pending ? "Recording…" : `Record ${willDo} ${willDo === 1 ? "sale" : "sales"}`}</Button>
              </div>
            </>
          )}
        </div>
      )}

      {done && (
        <div className="space-y-3 animate-pop">
          <Notice tone="sage" title="Done">
            {done.created} new {done.created === 1 ? "sale" : "sales"} recorded, {done.updated} show {done.updated === 1 ? "sale" : "sales"} updated with real fees, {done.duplicates} already imported and skipped
            {done.notSales ? `, ${done.notSales} other money ${done.notSales === 1 ? "line" : "lines"} left alone` : ""}.
          </Notice>
          {done.unmatched > 0 && (
            <Notice tone="amber" title={`${done.unmatched} ${done.unmatched === 1 ? "row still needs" : "rows still need"} matching`}>
              <ul className="mt-1 list-disc pl-5">{done.unmatchedRows.slice(0, 20).map((u) => <li key={u.row}>Row {u.row}: {u.title ?? u.sku ?? "Untitled"}{u.orderId ? ` (order ${u.orderId})` : ""}</li>)}</ul>
              <p className="mt-1">Choose the same file again to match them by item number. Rows already imported are skipped.</p>
            </Notice>
          )}
          {done.priceDifferences.length > 0 && (
            <Notice tone="amber" title="Prices that differ from what was typed during the show">
              <ul className="mt-1 list-disc pl-5">{done.priceDifferences.map((d) => <li key={d.row}>{d.itemCode}: recorded {fmtCents(d.recordedCents)}, Whatnot says {fmtCents(d.fileCents)}</li>)}</ul>
              <p className="mt-1">The recorded prices were not changed. Correct them under Sales if Whatnot&apos;s number is right.</p>
            </Notice>
          )}
          {done.errors.length > 0 && (
            <Notice tone="rose" title={`${done.failed} ${done.failed === 1 ? "row" : "rows"} couldn't be imported`}>
              <ul className="mt-1 list-disc pl-5">{done.errors.slice(0, 20).map((e, i) => <li key={i}>Row {e.row}: {e.message}</li>)}</ul>
            </Notice>
          )}
        </div>
      )}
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
