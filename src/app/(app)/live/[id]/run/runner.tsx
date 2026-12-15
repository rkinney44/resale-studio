"use client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { ChevronLeft, Eye, EyeOff, ScanLine, WifiOff, X } from "lucide-react";
import { Scanner } from "@/components/scanner";
import { cn } from "@/lib/cn";
import { classifyScan } from "@/lib/codes";
import { fmtCents, parseCents } from "@/lib/money";
import { conditionLabel, type Line } from "../../shared";
import { endShowAction, resultAction, soldAction, undoSoldAction } from "../../actions";

type Totals = { sold: number; unsold: number; remaining: number; revenueCents: number; profitCents: number; profitUnknown: number };
// One thing waiting to be saved. The screen moves on right away; these are sent in order and retried until the server answers.
type Op =
  | { key: string; kind: "sold"; showItemId: string; price: string; buyer: string; orderRef: string; prev: Line["result"] }
  | { key: string; kind: "result"; showItemId: string; result: "unsold" | "skipped" | "queued"; prev: Line["result"] }
  | { key: string; kind: "undo"; showItemId: string; prev: Line["result"]; prevPrice: number | null };

const outboxKey = (id: string) => `rs_live_outbox_${id}`;

type Props = { showId: string; title: string; initialLines: Line[]; canFin: boolean; initialTotals: Totals | null };
const noop = () => () => {};
const watchOnline = (cb: () => void) => { window.addEventListener("online", cb); window.addEventListener("offline", cb); return () => { window.removeEventListener("online", cb); window.removeEventListener("offline", cb); }; };
function savedOutbox(showId: string): Op[] {
  try { const v = JSON.parse(localStorage.getItem(outboxKey(showId)) ?? "[]"); return Array.isArray(v) ? (v as Op[]) : []; } catch { return []; }
}

/** The show screen keeps unsent changes in the browser, so it only starts once the browser is ready to read them back. */
export function Runner(props: Props) {
  const inBrowser = useSyncExternalStore(noop, () => true, () => false);
  if (!inBrowser) return <main className="fixed inset-0 flex items-center justify-center bg-ivory text-charcoal-soft">Getting the show ready…</main>;
  return <RunnerInner {...props} />;
}

function RunnerInner({ showId, title, initialLines, canFin, initialTotals }: Props) {
  // anything still waiting to save from before a reload is put back, so a refresh mid-show loses nothing
  const [outbox, setOutbox] = useState<Op[]>(() => savedOutbox(showId));
  const [lines, setLines] = useState<Line[]>(() => { const saved = savedOutbox(showId); return initialLines.map((l) => { const op = [...saved].reverse().find((o) => o.showItemId === l.showItemId); return op ? applyOp(l, op) : l; }); });
  const [idx, setIdx] = useState(() => { const i = lines.findIndex((l) => l.result === "queued" || l.result === "current"); return i >= 0 ? i : Math.max(0, lines.findIndex((l) => l.result === "skipped")); });
  const [finished, setFinished] = useState(() => !lines.some((l) => ["queued", "current", "skipped"].includes(l.result)));
  const [totals, setTotals] = useState<Totals | null>(initialTotals);
  const [hide, setHide] = useState(() => localStorage.getItem("rs_live_hide") === "1");
  const [sheet, setSheet] = useState<null | "sold" | "scan" | "end">(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const online = useSyncExternalStore(watchOnline, () => navigator.onLine, () => true);
  const sending = useRef(false);
  useEffect(() => { localStorage.setItem(outboxKey(showId), JSON.stringify(outbox)); }, [outbox, showId]);

  // send the oldest waiting change; on a dropped connection wait and try again, on a "no" from the server put the item back
  useEffect(() => {
    if (sending.current || outbox.length === 0) return;
    const op = outbox[0];
    let timer: ReturnType<typeof setTimeout> | undefined;
    sending.current = true;
    (async () => {
      try {
        const r = op.kind === "sold" ? await soldAction(showId, op.showItemId, { price: op.price, buyer: op.buyer, orderRef: op.orderRef })
          : op.kind === "result" ? await resultAction(showId, op.showItemId, op.result)
          : await undoSoldAction(showId, op.showItemId);
        sending.current = false; setRetrying(false);
        if (r.ok) { if (r.data.totals) setTotals(r.data.totals); }
        else {
          setBanner(r.error);
          setLines((ls) => ls.map((l) => (l.showItemId === op.showItemId ? { ...l, result: op.prev, soldPriceCents: op.kind === "undo" ? op.prevPrice : op.kind === "sold" ? null : l.soldPriceCents } : l)));
          setFinished(false);
        }
        setOutbox((o) => o.filter((x) => x.key !== op.key));
      } catch {
        setRetrying(true);
        timer = setTimeout(() => { sending.current = false; setOutbox((o) => [...o]); }, 4000);
      }
    })();
    return () => { if (timer) { clearTimeout(timer); sending.current = false; } };
  }, [outbox, showId]);

  const cur = lines[idx];
  const next = useMemo(() => {
    for (let i = idx + 1; i < lines.length; i++) if (lines[i].result === "queued" || lines[i].result === "current") return lines[i];
    return lines.find((l, i) => i !== idx && l.result === "skipped") ?? null;
  }, [lines, idx]);
  const counts = useMemo(() => ({ sold: lines.filter((l) => l.result === "sold").length, unsold: lines.filter((l) => l.result === "unsold").length, left: lines.filter((l) => ["queued", "current", "skipped"].includes(l.result)).length }), [lines]);

  const advance = useCallback((ls: Line[], from: number) => {
    for (let i = from + 1; i < ls.length; i++) if (ls[i].result === "queued" || ls[i].result === "current") { setIdx(i); return; }
    const again = ls.findIndex((l) => l.result === "queued" || l.result === "current" || l.result === "skipped"); // skipped pieces come back around at the end
    if (again >= 0 && again !== from) { setIdx(again); return; }
    if (again === from && ls[from].result === "skipped") return;
    setFinished(true);
  }, []);
  const push = (op: Op) => {
    setBanner(null);
    const ls = lines.map((l) => (l.showItemId === op.showItemId ? applyOp(l, op) : l));
    setLines(ls); setOutbox((o) => [...o, op]);
    if (op.kind === "sold" || (op.kind === "result" && op.result !== "queued")) advance(ls, idx);
  };
  const key = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const busyHere = outbox.some((o) => o.showItemId === cur?.showItemId);
  const jump = (raw: string) => {
    const c = classifyScan(raw);
    const i = c.kind === "item" ? lines.findIndex((l) => l.code === c.value) : -1;
    if (i < 0) { setBanner(c.kind === "item" ? `${c.value} isn't in this show's lineup.` : "That isn't an item label."); setSheet(null); return; }
    setIdx(i); setFinished(false); setSheet(null); setBanner(null);
  };
  const showPrivate = canFin && !hide;

  return (
    <main className="fixed inset-0 flex select-none flex-col bg-ivory text-charcoal">
      {/* top bar */}
      <header className="safe-top flex items-center gap-2 border-b border-taupe-soft bg-paper px-3 py-2">
        <Link href={`/live/${showId}`} className="flex h-11 items-center gap-1 rounded-full px-3 text-sm hover:bg-taupe-soft/60" aria-label="Leave the show screen"><ChevronLeft className="h-5 w-5" />Lineup</Link>
        <div className="min-w-0 flex-1 text-center"><div className="truncate font-display text-lg leading-tight">{title}</div><div className="text-xs text-charcoal-soft">{counts.sold} sold · {counts.unsold} didn&apos;t sell · {counts.left} to go</div></div>
        {!online && <span className="flex items-center gap-1 rounded-full bg-amber-soft px-3 py-1 text-xs text-[#8a6420]"><WifiOff className="h-4 w-4" />Offline</span>}
        {outbox.length > 0 && <span className="rounded-full bg-amber-soft px-3 py-1 text-xs text-[#8a6420]" role="status">{retrying ? `Trying again… ${outbox.length} to save` : "Saving…"}</span>}
        <button type="button" onClick={() => setSheet("scan")} className="flex h-11 items-center gap-2 rounded-full border border-taupe-soft px-4 text-sm"><ScanLine className="h-5 w-5" />Scan</button>
        {canFin && (
          <button type="button" aria-pressed={hide} onClick={() => { const v = !hide; setHide(v); localStorage.setItem("rs_live_hide", v ? "1" : "0"); }} className="flex h-11 items-center gap-2 rounded-full border border-taupe-soft px-4 text-sm">
            {hide ? <Eye className="h-5 w-5" /> : <EyeOff className="h-5 w-5" />}{hide ? "Show my numbers" : "Hide my numbers"}
          </button>
        )}
      </header>
      {banner && <div className="flex items-center justify-between gap-3 bg-rose-soft px-4 py-2 text-sm text-rose" role="alert"><span>{banner}</span><button type="button" onClick={() => setBanner(null)} aria-label="Dismiss" className="flex h-9 w-9 items-center justify-center"><X className="h-5 w-5" /></button></div>}

      {finished || !cur ? (
        <section className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center animate-rise">
          <h1 className="font-display text-4xl">That&apos;s the whole lineup</h1>
          <p className="max-w-md text-charcoal-soft">{counts.sold} sold, {counts.unsold} didn&apos;t sell. End the show when you&apos;re done and anything unsold goes back to available inventory.</p>
          {showPrivate && totals && <p className="text-lg">Sales {fmtCents(totals.revenueCents)} · Estimated profit {fmtCents(totals.profitCents)}</p>}
          <div className="flex flex-wrap justify-center gap-3">
            <button type="button" onClick={() => { setFinished(false); setIdx(Math.max(0, lines.length - 1)); }} className="h-14 rounded-full border border-taupe-soft bg-paper px-6 text-lg">Go back</button>
            <button type="button" disabled={outbox.length > 0} onClick={() => setSheet("end")} className="h-14 rounded-full bg-charcoal px-8 text-lg text-ivory disabled:opacity-50">End the show</button>
          </div>
          {outbox.length > 0 && <p className="text-sm text-[#8a6420]">Waiting for {outbox.length} {outbox.length === 1 ? "change" : "changes"} to save before the show can end.</p>}
        </section>
      ) : (
        <section className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_auto] gap-3 p-3 landscape:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] landscape:grid-rows-1">
          {/* photo */}
          <div className="relative min-h-0 overflow-hidden rounded-[var(--radius-card)] bg-ivory-deep">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {cur.photo ? <img src={cur.photo} alt={cur.name} className="h-full w-full object-contain" /> : <div className="flex h-full min-h-40 items-center justify-center text-taupe-deep">No photo for this one</div>}
            <span className="absolute left-3 top-3 rounded-2xl bg-charcoal px-4 py-2 font-display text-3xl text-ivory shadow-lg" aria-label={`Show label number ${cur.lot ?? "none"}`}>{cur.lot !== null ? `#${cur.lot}` : "No number"}</span>
            {cur.result !== "queued" && cur.result !== "current" && (
              <span className={cn("absolute right-3 top-3 rounded-full px-4 py-2 text-lg font-medium", cur.result === "sold" ? "bg-sage text-white" : "bg-paper text-charcoal")}>
                {cur.result === "sold" ? `Sold${canFin && cur.soldPriceCents !== null ? ` ${fmtCents(cur.soldPriceCents)}` : ""}` : cur.result === "unsold" ? "Didn't sell" : "Skipped"}
              </span>
            )}
          </div>

          {/* details */}
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
            <div>
              <h1 className="font-display text-3xl leading-tight lg:text-4xl">{cur.name}</h1>
              <div className="mt-2 flex flex-wrap gap-2 text-lg">
                {cur.size && <span className="rounded-full bg-paper px-4 py-1 font-medium ring-1 ring-taupe-soft">Size {cur.size}</span>}
                {cur.color && <span className="rounded-full bg-paper px-4 py-1 ring-1 ring-taupe-soft">{cur.color}</span>}
                {cur.condition && <span className="rounded-full bg-sage-soft px-4 py-1 text-sage-deep">{conditionLabel(cur.condition)}</span>}
                <span className="rounded-full px-2 py-1 text-base text-taupe-deep">{cur.code}</span>
              </div>
              {cur.defects && <p className="mt-2 rounded-2xl bg-amber-soft px-4 py-2 text-lg text-[#8a6420]"><span className="font-semibold">Mention: </span>{cur.defects}</p>}
              {cur.description && <p className="mt-2 line-clamp-4 whitespace-pre-line text-lg text-charcoal-soft">{cur.description}</p>}
              {cur.startBidCents !== null && <p className="mt-2 text-lg">Start the bidding at <span className="font-semibold">{fmtCents(cur.startBidCents)}</span></p>}
              {["sold", "shipped"].includes(cur.itemStatus) && cur.result !== "sold" && <p className="mt-2 rounded-2xl bg-rose-soft px-4 py-2 text-rose">This one already sold somewhere else. Skip it.</p>}
            </div>

            {showPrivate && cur.money && (
              <div className="rounded-[var(--radius-card)] border border-dashed border-taupe bg-paper p-3" aria-label="Private numbers">
                <div className="mb-1 text-xs font-medium uppercase tracking-wide text-taupe-deep">Just for you</div>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-lg sm:grid-cols-4">
                  <div><div className="text-xs text-taupe-deep">Cost</div>{cur.money.costCents !== null ? fmtCents(cur.money.costCents) : <span className="italic text-taupe-deep">Unknown</span>}</div>
                  <div><div className="text-xs text-taupe-deep">Break-even{cur.money.feesSet ? "" : " (no fees set)"}</div>{cur.money.breakEvenCents !== null ? fmtCents(cur.money.breakEvenCents) : <span className="italic text-taupe-deep">Cost unknown</span>}</div>
                  <div><div className="text-xs text-taupe-deep">Sales tonight</div>{totals ? fmtCents(totals.revenueCents) : "…"}</div>
                  <div><div className="text-xs text-taupe-deep">Est. profit tonight</div>{totals ? fmtCents(totals.profitCents) : "…"}</div>
                </div>
                <p className="mt-1 text-xs text-taupe-deep">Profit uses estimated fees until Whatnot&apos;s report is in{totals?.profitUnknown ? `, and leaves out ${totals.profitUnknown} sold ${totals.profitUnknown === 1 ? "item" : "items"} with no cost yet` : ""}.</p>
              </div>
            )}

            {next && (
              <div className="mt-auto flex items-center gap-3 rounded-2xl bg-paper p-2 ring-1 ring-taupe-soft lg:mr-40">
                <div className="h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-ivory-deep">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  {next.photo && <img src={next.photo} alt="" className="h-full w-full object-cover" />}
                </div>
                <div className="min-w-0"><div className="text-xs uppercase tracking-wide text-taupe-deep">Up next{next.result === "skipped" ? " (skipped earlier)" : ""}</div><div className="truncate text-lg">{next.lot !== null ? `#${next.lot} ` : ""}{next.name}{next.size ? ` · ${next.size}` : ""}</div></div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* actions */}
      {!finished && cur && (
        <footer className="safe-bottom grid grid-cols-[1fr_1fr_1fr_2fr] gap-2 border-t border-taupe-soft bg-paper p-3">
          <button type="button" disabled={idx === 0} onClick={() => { setIdx(idx - 1); setBanner(null); }} className="h-16 rounded-2xl border border-taupe-soft text-lg disabled:opacity-40">Back</button>
          {cur.result === "sold" ? (
            <>
              <button type="button" disabled={busyHere} onClick={() => { if (window.confirm(`Undo the sale of ${cur.name}? It goes back to waiting.`)) push({ key: key(), kind: "undo", showItemId: cur.showItemId, prev: "sold", prevPrice: cur.soldPriceCents }); }} className="col-span-2 h-16 rounded-2xl border border-taupe-soft text-lg disabled:opacity-40">Undo this sale</button>
              <button type="button" onClick={() => advance(lines, idx)} className="h-16 rounded-2xl bg-charcoal text-xl font-medium text-ivory">Next item</button>
            </>
          ) : (
            <>
              <button type="button" disabled={busyHere} onClick={() => push({ key: key(), kind: "result", showItemId: cur.showItemId, result: "skipped", prev: cur.result })} className="h-16 rounded-2xl border border-taupe-soft text-lg disabled:opacity-40">Skip</button>
              <button type="button" disabled={busyHere} onClick={() => push({ key: key(), kind: "result", showItemId: cur.showItemId, result: "unsold", prev: cur.result })} className="h-16 rounded-2xl bg-blush text-lg font-medium disabled:opacity-40">Didn&apos;t sell</button>
              <button type="button" disabled={busyHere} onClick={() => setSheet("sold")} className="h-16 rounded-2xl bg-sage-deep text-2xl font-semibold text-white active:scale-[0.99] disabled:opacity-40">Sold</button>
            </>
          )}
        </footer>
      )}

      {sheet === "sold" && cur && <SoldSheet line={cur} onCancel={() => setSheet(null)} onSave={(v) => { setSheet(null); push({ key: key(), kind: "sold", showItemId: cur.showItemId, prev: cur.result, ...v }); }} />}
      {sheet === "scan" && (
        <Overlay title="Scan an item to jump to it" onClose={() => setSheet(null)}>
          <Scanner autoStartCamera onScan={jump} placeholder="Scan or type an item label" />
        </Overlay>
      )}
      {sheet === "end" && (
        <Overlay title="End the show?" onClose={() => setSheet(null)}>
          <p className="text-lg text-charcoal-soft">{counts.left > 0 ? `${counts.left} ${counts.left === 1 ? "item hasn't" : "items haven't"} come up yet. ` : ""}Anything that didn&apos;t sell goes back to available inventory. You&apos;ll wrap up on the next screen.</p>
          <form action={async () => { localStorage.removeItem(outboxKey(showId)); const r = await endShowAction(showId); if (r && !r.ok) { setBanner(r.error); setSheet(null); } }} className="mt-4 flex gap-3">
            <button type="button" onClick={() => setSheet(null)} className="h-14 flex-1 rounded-full border border-taupe-soft text-lg">Keep going</button>
            <button type="submit" className="h-14 flex-1 rounded-full bg-charcoal text-lg text-ivory">End the show</button>
          </form>
        </Overlay>
      )}
      {!finished && cur && outbox.length === 0 && (
        <button type="button" onClick={() => setSheet("end")} className="absolute bottom-24 right-4 hidden rounded-full bg-paper/90 px-4 py-2 text-sm text-charcoal-soft shadow ring-1 ring-taupe-soft lg:block">End the show</button>
      )}
    </main>
  );
}

function applyOp(l: Line, op: Op): Line {
  if (op.kind === "sold") return { ...l, result: "sold", soldPriceCents: parseCents(op.price), buyer: op.buyer || null, orderRef: op.orderRef || null };
  if (op.kind === "result") return { ...l, result: op.result };
  return { ...l, result: "queued", soldPriceCents: null, buyer: null, orderRef: null };
}

function Overlay({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-charcoal/50 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="w-full max-w-lg rounded-[var(--radius-card)] bg-paper p-5 shadow-xl animate-pop">
        <div className="mb-3 flex items-center justify-between gap-3"><h2 className="font-display text-2xl">{title}</h2><button type="button" onClick={onClose} aria-label="Close" className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-taupe-soft/60"><X className="h-6 w-6" /></button></div>
        {children}
      </div>
    </div>
  );
}

function SoldSheet({ line, onCancel, onSave }: { line: Line; onCancel: () => void; onSave: (v: { price: string; buyer: string; orderRef: string }) => void }) {
  const [price, setPrice] = useState("");
  const [buyer, setBuyer] = useState("");
  const [orderRef, setOrderRef] = useState("");
  const cents = parseCents(price);
  const ok = cents !== null && cents >= 0;
  return (
    <Overlay title={`Sold: ${line.lot !== null ? `#${line.lot} ` : ""}${line.name}`} onClose={onCancel}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ok) onSave({ price, buyer: buyer.trim(), orderRef: orderRef.trim() }); }}>
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-charcoal-soft">Winning price</span>
          <span className="relative block">
            <span className="pointer-events-none absolute left-5 top-1/2 -translate-y-1/2 font-display text-3xl text-taupe-deep">$</span>
            <input autoFocus inputMode="decimal" enterKeyHint="done" value={price} onChange={(e) => setPrice(e.target.value)} aria-label="Winning price in dollars"
              className="h-20 w-full rounded-2xl border border-taupe-soft bg-ivory pl-12 pr-4 font-display text-4xl tabular-nums focus:border-sage-deep focus:outline-none" />
          </span>
          {price.trim() !== "" && !ok && <span className="mt-1 block text-sm text-rose">That doesn&apos;t look like a dollar amount.</span>}
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block"><span className="mb-1 block text-sm font-medium text-charcoal-soft">Buyer (optional)</span><input value={buyer} onChange={(e) => setBuyer(e.target.value)} autoCapitalize="none" autoCorrect="off" className="h-14 w-full rounded-2xl border border-taupe-soft bg-ivory px-4 text-lg focus:border-sage-deep focus:outline-none" /></label>
          <label className="block"><span className="mb-1 block text-sm font-medium text-charcoal-soft">Whatnot order number (optional)</span><input value={orderRef} onChange={(e) => setOrderRef(e.target.value)} inputMode="numeric" className="h-14 w-full rounded-2xl border border-taupe-soft bg-ivory px-4 text-lg focus:border-sage-deep focus:outline-none" /></label>
        </div>
        <p className="text-sm text-charcoal-soft">Just the price is enough. Buyer and order number can be filled in from Whatnot&apos;s report after the show.</p>
        <div className="flex gap-3">
          <button type="button" onClick={onCancel} className="h-16 flex-1 rounded-2xl border border-taupe-soft text-lg">Cancel</button>
          <button type="submit" disabled={!ok} className="h-16 flex-[2] rounded-2xl bg-sage-deep text-2xl font-semibold text-white disabled:opacity-40">Save and go to next</button>
        </div>
      </form>
    </Overlay>
  );
}
