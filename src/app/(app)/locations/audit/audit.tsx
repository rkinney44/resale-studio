"use client";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { Check, CircleDashed } from "lucide-react";
import { Scanner } from "@/components/scanner";
import { Badge, Button, Card, Notice, Progress, SectionTitle, Thumb, buttonClass } from "@/components/ui";
import { cn } from "@/lib/cn";
import { classifyScan } from "@/lib/codes";
import { discardCount, finishCount, markItemsMissing, moveItemsHere, saveCountDraft, startCount, type AuditRow } from "../actions";

type Started = { location: { id: string; code: string; name: string | null }; expected: AuditRow[]; startedAt: string; auditId: string };
type Result = Extract<Awaited<ReturnType<typeof finishCount>>, { ok: true }>["data"];

function ItemLine({ item, right }: { item: AuditRow; right?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-2.5">
      <Thumb src={item.photo} alt="" className="h-12 w-12 shrink-0 rounded-xl" />
      <div className="min-w-0 flex-1"><div className="truncate font-medium">{item.display_name}</div>
        <div className="truncate text-sm tabular-nums text-charcoal-soft">{item.item_code}{item.size ? ` · ${item.size}` : ""}{item.color ? ` · ${item.color}` : ""}</div></div>
      {right}
    </div>
  );
}

/**
 * Counting a bin. What has been scanned is saved on the server after every scan, so the count carries on after a
 * reload, a closed tab, a dead battery or a switch to another phone. `resuming` is how many scans an unfinished count already has.
 */
export function Audit({ initialBin, resuming, canFix }: { initialBin: string | null; resuming: number | null; canFix: boolean }) {
  const [started, setStarted] = useState<Started | null>(null);
  const [scanned, setScanned] = useState<string[]>([]);
  const [last, setLast] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [done, setDone] = useState<{ missing: string[]; moved: string[] }>({ missing: [], moved: [] });
  const [pending, start] = useTransition();
  const [unsaved, setUnsaved] = useState(false);
  const [carried, setCarried] = useState<number | null>(null);
  const booted = useRef(false);
  const saving = useRef<Promise<void>>(Promise.resolve());

  const begin = useCallback((raw: string) => {
    setError(null);
    start(async () => {
      const r = await startCount(raw);
      if (!r.ok) { setError(r.error); return; }
      // the server hands back anything already scanned in an unfinished count of this bin
      setStarted(r.data); setScanned(r.data.scanned); setCarried(r.data.scanned.length || null); setLast(null); setResult(null); setDone({ missing: [], moved: [] }); setUnsaved(false);
    });
  }, []);

  // carry on an unfinished count (found by the server), or start from the bin in the link
  useEffect(() => {
    if (booted.current) return; booted.current = true;
    if (!initialBin) return;
    const timer = setTimeout(() => begin(initialBin), 0);
    return () => clearTimeout(timer);
  }, [initialBin, begin]);

  // save after every scan, one request at a time and always the latest list
  const persist = useCallback((auditId: string, list: string[]) => {
    saving.current = saving.current.then(async () => {
      try { const r = await saveCountDraft(auditId, list); setUnsaved(!r.ok); }
      catch { setUnsaved(true); }
    });
  }, []);

  const onItem = (raw: string) => {
    if (!started) return;
    const c = classifyScan(raw);
    if (c.kind === "location") { setLast(c.value === started.location.code ? { ok: true, text: `That's this bin. Keep scanning the items inside it.` } : { ok: false, text: `That's the label for ${c.value}. You're counting ${started.location.code}.` }); return; }
    const code = c.kind === "item" ? c.value : raw.trim();
    if (scanned.includes(code)) { setLast({ ok: true, text: `${code} was already counted.` }); return; }
    const next = [...scanned, code];
    setScanned(next);
    persist(started.auditId, next);
    const exp = started.expected.find((e) => e.item_code === code);
    setLast(exp ? { ok: true, text: `${code} · ${exp.display_name}` } : c.kind === "item" ? { ok: false, text: `${code} isn't recorded in this bin. It's noted. Keep going.` } : { ok: false, text: `"${code}" isn't an item label. It's noted.` });
  };

  const finish = () => {
    if (!started) return;
    setError(null);
    start(async () => { await saving.current; const r = await finishCount(started.location.id, scanned, started.startedAt, started.auditId); if (r.ok) setResult(r.data); else setError(r.error); });
  };
  const reset = (discard = false) => {
    if (discard && started && !result) void discardCount(started.auditId);
    setStarted(null); setScanned([]); setResult(null); setLast(null); setError(null); setCarried(null); setUnsaved(false);
  };

  // ----- step 1: which bin -----
  if (!started) {
    return (
      <div className="space-y-3">
        <Card className="space-y-3">
          <h2 className="font-display text-lg">Step 1. Scan the shelf or bin label</h2>
          <Scanner onScan={(raw) => begin(raw)} placeholder="Scan or type, like A-03-02" paused={pending} />
          {pending && <p className="text-sm text-charcoal-soft" role="status">{resuming ? "Picking up your count where you left off…" : "Looking that up…"}</p>}
        </Card>
        {error && <Notice tone="rose">{error}</Notice>}
      </div>
    );
  }

  // ----- step 3: result -----
  if (result) {
    const missingLeft = result.missing.filter((m) => !done.missing.includes(m.id));
    const extraLeft = result.unexpected.filter((m) => !done.moved.includes(m.id));
    const clean = result.missing.length === 0 && result.unexpected.length === 0 && result.unknown.length === 0;
    return (
      <div className="space-y-4 animate-rise">
        <Card className="space-y-3">
          <h2 className="font-display text-xl">{result.location.code}: {clean ? "everything is where it should be" : "here's what the count found"}</h2>
          <div className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
            {[["Should be here", result.expected], ["Found", result.found.length + result.recovered.length], ["Not found", result.missing.length], ["Don't belong", result.unexpected.length]].map(([label, n]) => (
              <div key={label as string} className="rounded-2xl bg-ivory-deep px-2 py-3"><div className="font-display text-2xl tabular-nums">{n}</div><div className="text-xs text-charcoal-soft">{label}</div></div>
            ))}
          </div>
          <p className="text-sm text-charcoal-soft">This count is saved. Nothing has been changed yet{clean ? "." : "; you decide below."}</p>
        </Card>
        {error && <Notice tone="rose">{error}</Notice>}

        {result.recovered.length > 0 && <Notice tone="sage" title="Found again">{result.recovered.map((r) => r.item_code).join(", ")} {result.recovered.length === 1 ? "was" : "were"} marked missing and turned up here. {result.recovered.length === 1 ? "It's" : "They're"} back in stock.</Notice>}

        {result.missing.length > 0 && (
          <section>
            <SectionTitle>Not found in {result.location.code}</SectionTitle>
            <p className="-mt-1 mb-2 text-sm text-charcoal-soft">Have another look first. They may be behind something or in the next bin over.</p>
            <div className="space-y-2">
              {result.missing.map((m) => <ItemLine key={m.id} item={m} right={done.missing.includes(m.id) ? <Badge tone="rose">Marked missing</Badge> : m.status === "sold" ? <Badge tone="blush">Sold, to ship</Badge> : undefined} />)}
            </div>
            {canFix && missingLeft.length > 0 && (
              <Button variant="secondary" className="mt-3 w-full" disabled={pending} onClick={() => start(async () => {
                const r = await markItemsMissing(missingLeft.map((m) => m.id), result.location.code);
                if (r.ok) setDone((d) => ({ ...d, missing: [...d.missing, ...missingLeft.map((m) => m.id)] })); else setError(r.error);
              })}>Mark {missingLeft.length === 1 ? "it" : `these ${missingLeft.length}`} as missing</Button>
            )}
            {done.missing.length > 0 && <p className="mt-2 text-sm text-charcoal-soft">A reminder to look for {done.missing.length === 1 ? "it" : "them"} was added to the to-do list. If one turns up, scan it into any bin and it&rsquo;s marked found.</p>}
            {!canFix && <p className="mt-2 text-sm text-charcoal-soft">Let the owner know. Your account can look but can&rsquo;t change items.</p>}
          </section>
        )}

        {result.unexpected.length > 0 && (
          <section>
            <SectionTitle>In the bin, but recorded somewhere else</SectionTitle>
            <div className="space-y-2">
              {result.unexpected.map((m) => <ItemLine key={m.id} item={m} right={done.moved.includes(m.id) ? <Badge tone="sage">Now here</Badge> : <Badge tone="amber">{m.status === "missing" ? "Was missing" : m.location_code ? `Recorded in ${m.location_code}` : "No shelf recorded"}</Badge>} />)}
            </div>
            {extraLeft.length > 0 && (
              <Button variant="secondary" className="mt-3 w-full" disabled={pending} onClick={() => start(async () => {
                const r = await moveItemsHere(extraLeft.map((m) => m.id), result.location.id);
                if (r.ok) setDone((d) => ({ ...d, moved: [...d.moved, ...extraLeft.map((m) => m.id)] })); else setError(r.error);
              })}>Record {extraLeft.length === 1 ? "it" : `these ${extraLeft.length}`} as being in {result.location.code}</Button>
            )}
            <p className="mt-2 text-sm text-charcoal-soft">Or carry them back to where they belong and leave the records as they are.</p>
          </section>
        )}

        {result.unknown.length > 0 && <Notice tone="amber" title="Scanned, but not items in the system">{result.unknown.join(", ")}</Notice>}

        <div className="grid grid-cols-2 gap-2">
          <Button onClick={() => reset()}>Count another bin</Button>
          <Link href={`/locations/${encodeURIComponent(result.location.code)}`} className={buttonClass("secondary")}>Open {result.location.code}</Link>
        </div>
      </div>
    );
  }

  // ----- step 2: scan the items -----
  const foundCount = started.expected.filter((e) => scanned.includes(e.item_code)).length;
  const extras = scanned.filter((c) => !started.expected.some((e) => e.item_code === c));
  return (
    <div className="space-y-4">
      <Card className="space-y-3">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-lg">Step 2. Scan every item in {started.location.code}</h2>
          <button type="button" onClick={() => { if (scanned.length === 0 || window.confirm("Start over with a different bin? This count won't be kept.")) reset(true); }} className="min-h-11 shrink-0 px-1 text-sm font-medium text-sage-deep underline underline-offset-4">Change bin</button>
        </div>
        {carried !== null && <Notice tone="sage" title="Carrying on where you left off">{carried.toLocaleString()} {carried === 1 ? "scan was" : "scans were"} already saved for this bin. Keep going from there.</Notice>}
        <Scanner onScan={onItem} placeholder="Scan an item label" paused={pending} />
        {unsaved && <Notice tone="amber" title="Not saved yet">The last scan hasn&rsquo;t reached the server. It will be sent with the next scan, or when you finish. Stay on this screen until the connection is back.</Notice>}
        <div aria-live="polite">{last && <div className={cn("rounded-2xl px-3 py-2 text-sm animate-pop", last.ok ? "bg-sage-soft text-sage-deep" : "bg-amber-soft text-[#8a6420]")}>{last.text}</div>}</div>
        {started.expected.length > 0
          ? <Progress value={foundCount} max={started.expected.length} label="Found so far" />
          : <p className="text-charcoal-soft">Nothing is recorded in this bin. If it has items in it, scan them and the app will note them.</p>}
        {extras.length > 0 && <p className="text-sm text-charcoal-soft">{extras.length} scanned that {extras.length === 1 ? "isn't" : "aren't"} recorded here: <span className="tabular-nums">{extras.slice(-4).join(", ")}{extras.length > 4 ? "…" : ""}</span></p>}
        <Button size="lg" className="w-full" onClick={finish} disabled={pending}>{pending ? "Checking…" : "That's everything in the bin"}</Button>
        {error && <Notice tone="rose">{error}</Notice>}
      </Card>

      {started.expected.length > 0 && (
        <section>
          <SectionTitle>Should be here</SectionTitle>
          <div className="space-y-2">
            {started.expected.map((e) => {
              const ok = scanned.includes(e.item_code);
              return <ItemLine key={e.id} item={e} right={ok
                ? <span className="inline-flex items-center gap-1 text-sm font-medium text-sage-deep"><Check className="h-5 w-5" aria-hidden /> Found</span>
                : <span className="inline-flex items-center gap-1 text-sm text-taupe-deep"><CircleDashed className="h-5 w-5" aria-hidden /> Not yet</span>} />;
            })}
          </div>
        </section>
      )}
    </div>
  );
}
