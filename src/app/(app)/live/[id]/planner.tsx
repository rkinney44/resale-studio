"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { Badge, Button, Input, Money, Notice, Thumb } from "@/components/ui";
import { Scanner } from "@/components/scanner";
import { cn } from "@/lib/cn";
import { fmtCents } from "@/lib/money";
import { conditionLabel, type Line } from "../shared";
import { addByCodeAction, addItemsAction, applyRulesAction, moveToAction, nudgeAction, removeItemAction, renumberAction, searchAction, setBidsAction, suggestAction } from "../actions";

type Pick = { id: string; code: string; name: string; detail: string; ageDays: number; photo: string | null };
const toInput = (c: number | null) => (c === null ? "" : c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2));

export function AddItems({ showId }: { showId: string }) {
  const router = useRouter();
  const [tab, setTab] = useState<"scan" | "search" | "ideas">("scan");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<Pick[] | null>(null);
  const [pending, start] = useTransition();

  const openTab = (k: typeof tab) => {
    setTab(k); setRows(null); setMsg(null);
    if (k === "ideas") start(async () => { const r = await suggestAction(showId); if (r.ok) setRows(r.data); else setMsg({ ok: false, text: r.error }); });
  };
  const search = () => start(async () => { const r = await searchAction(showId, q); if (r.ok) setRows(r.data); else setMsg({ ok: false, text: r.error }); });
  const add = (ids: string[]) => start(async () => {
    const r = await addItemsAction(showId, ids);
    if (!r.ok) { setMsg({ ok: false, text: r.error }); return; }
    setRows((cur) => cur?.filter((x) => !ids.includes(x.id)) ?? null);
    setMsg(r.data.skipped.length ? { ok: false, text: `Couldn't add: ${r.data.skipped.join(", ")}.` } : { ok: true, text: `Added ${r.data.added} ${r.data.added === 1 ? "item" : "items"} to the lineup.` });
    router.refresh();
  });

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2" role="tablist" aria-label="Ways to add items">
        {([["scan", "Scan"], ["search", "Search"], ["ideas", "Ideas"]] as const).map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => openTab(k)}
            className={cn("h-12 rounded-2xl border text-base font-medium transition", tab === k ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{label}</button>
        ))}
      </div>
      {tab === "scan" && (
        <Scanner placeholder="Scan or type an item label" onScan={(code) => start(async () => {
          const r = await addByCodeAction(showId, code);
          setMsg(r.ok ? { ok: true, text: r.data.already ? `${r.data.itemCode} is already in the lineup.` : `Added ${r.data.itemCode} · ${r.data.name}` } : { ok: false, text: r.error });
          if (r.ok && !r.data.already) router.refresh();
        })} />
      )}
      {tab === "search" && (
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); search(); }}>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Brand, name, size, color or item number" aria-label="Search your inventory" />
          <Button type="submit" className="shrink-0" disabled={pending || !q.trim()}>Search</Button>
        </form>
      )}
      {tab === "ideas" && <p className="text-sm text-charcoal-soft">Pieces that have been on the shelf the longest and already have photos.</p>}
      {msg && <Notice tone={msg.ok ? "sage" : "amber"}>{msg.text}</Notice>}
      {pending && tab !== "scan" && !rows && <p className="text-sm text-charcoal-soft" role="status">Looking…</p>}
      {tab !== "scan" && rows && (rows.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-taupe p-4 text-center text-charcoal-soft">{tab === "ideas" ? "No photographed items are waiting on the shelf right now. Try Search or Scan." : "Nothing on the shelf matches that. Try a different word."}</p>
      ) : (
        <>
          <ul className="grid gap-2 sm:grid-cols-2">
            {rows.map((r) => (
              <li key={r.id} className="flex items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-2">
                <Thumb src={r.photo} alt="" className="h-14 w-14 shrink-0" />
                <div className="min-w-0 flex-1"><div className="truncate font-medium">{r.name}</div><div className="truncate text-sm text-charcoal-soft">{r.code}{r.detail ? ` · ${r.detail}` : ""} · {r.ageDays} {r.ageDays === 1 ? "day" : "days"}</div></div>
                <Button type="button" size="sm" className="h-11 shrink-0" disabled={pending} onClick={() => add([r.id])} aria-label={`Add ${r.name}`}>Add</Button>
              </li>
            ))}
          </ul>
          {rows.length > 1 && <Button type="button" variant="secondary" disabled={pending} onClick={() => add(rows.map((r) => r.id))}>Add all {rows.length}</Button>}
        </>
      ))}
    </div>
  );
}

export function Queue({ showId, lines, canFin, locked }: { showId: string; lines: Line[]; canFin: boolean; locked: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const act = (fn: () => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>, done?: (d: unknown) => string | null) => start(async () => {
    setError(null); setNote(null);
    const r = await fn();
    if (!r.ok) setError(r.error); else if (done) setNote(done(r.data));
    router.refresh();
  });
  const numbersOff = lines.some((l, i) => l.lot !== i + 1);

  return (
    <div className="space-y-3">
      {error && <Notice tone="rose">{error}</Notice>}
      {note && <Notice tone="sage">{note}</Notice>}
      <div className="flex flex-wrap gap-2">
        {!locked && numbersOff && (
          <Button type="button" variant="secondary" disabled={pending} onClick={() => { if (window.confirm("Renumber the show labels 1, 2, 3… in this order? If you already printed labels, you'll need to print them again.")) act(() => renumberAction(showId), (n) => `Labels renumbered 1 to ${n}.`); }}>Renumber labels to match this order</Button>
        )}
        {canFin && lines.some((l) => l.startBidCents === null && l.money?.ruleStartBidCents != null) && (
          <Button type="button" variant="secondary" disabled={pending} onClick={() => act(() => applyRulesAction(showId), (n) => `Filled ${n} blank starting ${n === 1 ? "bid" : "bids"} from your pricing rules.`)}>Fill blank starting bids from my pricing rules</Button>
        )}
      </div>
      <ol className="space-y-2">
        {lines.map((l, i) => (
          <li key={l.showItemId} className={cn("rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3", l.result === "sold" && "opacity-70")}>
            <div className="flex gap-3">
              <div className="flex w-12 shrink-0 flex-col items-center">
                <span className="flex h-10 w-12 items-center justify-center rounded-xl bg-charcoal font-display text-lg text-ivory" aria-label={`Show label number ${l.lot ?? "none"}`}>{l.lot !== null ? `#${l.lot}` : "–"}</span>
                <span className="mt-1 text-[11px] text-taupe-deep">{i + 1} of {lines.length}</span>
              </div>
              <Thumb src={l.photo} alt={l.name} className="h-20 w-20 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="font-medium leading-snug">{l.name}</div>
                <div className="text-sm text-charcoal-soft">{[l.code, l.size, l.color, conditionLabel(l.condition)].filter(Boolean).join(" · ")}</div>
                {l.defects && <div className="text-sm text-[#8a6420]">Note: {l.defects}</div>}
                {l.description && <p className="mt-1 line-clamp-2 text-sm text-charcoal-soft">{l.description}</p>}
                {l.result !== "queued" && <Badge tone={l.result === "sold" ? "sage" : "neutral"} className="mt-1">{l.result === "sold" ? "Sold" : l.result === "unsold" ? "Didn't sell" : l.result === "skipped" ? "Skipped" : "Up now"}</Badge>}
                {["sold", "shipped"].includes(l.itemStatus) && l.result !== "sold" && <Badge tone="rose" className="mt-1">Sold somewhere else</Badge>}
              </div>
            </div>

            {l.money && (
              <dl className="mt-3 grid grid-cols-3 gap-2 rounded-2xl bg-ivory-deep p-2 text-sm" aria-label="Private numbers">
                <div><dt className="text-xs text-taupe-deep">Cost</dt><dd><Money cents={l.money.costCents} unknown="Unknown" /></dd></div>
                <div><dt className="text-xs text-taupe-deep">Break-even{l.money.feesSet ? "" : " (fees not set)"}</dt><dd>{l.money.costCents === null ? <span className="italic text-taupe-deep">Cost unknown</span> : <Money cents={l.money.breakEvenCents} />}</dd></div>
                <div><dt className="text-xs text-taupe-deep">Profit at {l.plannedPriceCents !== null ? "hoped price" : "starting bid"}</dt>
                  <dd className={cn(l.money.expectedProfitCents !== null && l.money.expectedProfitCents < 0 && "text-rose")}>
                    {l.money.expectedProfitCents !== null ? fmtCents(l.money.expectedProfitCents) : <span className="italic text-taupe-deep">{l.money.costCents === null ? "Cost unknown" : "Set a price"}</span>}
                  </dd></div>
              </dl>
            )}

            {l.result !== "sold" && (
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <BidField key={`s${l.startBidCents}`} label="Starting bid" value={l.startBidCents} hint={l.money?.ruleStartBidCents != null && l.startBidCents === null ? `Your rule "${l.money.ruleName}" says ${fmtCents(l.money.ruleStartBidCents)}` : undefined}
                  onSave={(v) => act(() => setBidsAction(showId, l.showItemId, { startBid: v }))} />
                <BidField key={`p${l.plannedPriceCents}`} label="Hoped-for price" value={l.plannedPriceCents} hint={l.money?.rulePriceCents != null && l.plannedPriceCents === null ? `Your rule "${l.money.ruleName}" says ${fmtCents(l.money.rulePriceCents)}` : undefined}
                  onSave={(v) => act(() => setBidsAction(showId, l.showItemId, { plannedPrice: v }))} />
                <div className="ml-auto flex items-center gap-1">
                  <button type="button" disabled={pending || i === 0} onClick={() => act(() => nudgeAction(showId, l.showItemId, "up"))} aria-label={`Move ${l.name} up`} className="flex h-11 w-11 items-center justify-center rounded-full border border-taupe-soft disabled:opacity-30"><ArrowUp className="h-5 w-5" /></button>
                  <button type="button" disabled={pending || i === lines.length - 1} onClick={() => act(() => nudgeAction(showId, l.showItemId, "down"))} aria-label={`Move ${l.name} down`} className="flex h-11 w-11 items-center justify-center rounded-full border border-taupe-soft disabled:opacity-30"><ArrowDown className="h-5 w-5" /></button>
                  <button type="button" disabled={pending || lines.length < 2} className="h-11 rounded-full border border-taupe-soft px-3 text-sm disabled:opacity-30" onClick={() => {
                    const v = window.prompt(`Move "${l.name}" to which spot? (1 to ${lines.length})`, String(i + 1));
                    const n = v ? Number(v) : NaN;
                    if (Number.isInteger(n) && n >= 1) act(() => moveToAction(showId, l.showItemId, n));
                  }}>Move to…</button>
                  <button type="button" disabled={pending} onClick={() => { if (window.confirm(`Take ${l.name} out of this show? It stays in your inventory.`)) act(() => removeItemAction(showId, l.showItemId)); }} aria-label={`Remove ${l.name} from the show`} className="flex h-11 w-11 items-center justify-center rounded-full text-rose hover:bg-rose-soft"><Trash2 className="h-5 w-5" /></button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function BidField({ label, value, hint, onSave }: { label: string; value: number | null; hint?: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(toInput(value)); // the parent gives this a new key when the saved value changes
  return (
    <label className="block w-32">
      <span className="mb-1 block text-xs font-medium text-charcoal-soft">{label}</span>
      <span className="relative block">
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-taupe-deep">$</span>
        <input inputMode="decimal" value={v} onChange={(e) => setV(e.target.value)} onBlur={() => { if (v.trim() !== toInput(value)) onSave(v); }} placeholder="blank"
          className="h-11 w-full rounded-2xl border border-taupe-soft bg-paper pl-7 pr-2 tabular-nums focus:border-sage-deep focus:outline-none" />
      </span>
      {hint && <span className="mt-0.5 block text-[11px] leading-tight text-taupe-deep">{hint}</span>}
    </label>
  );
}
