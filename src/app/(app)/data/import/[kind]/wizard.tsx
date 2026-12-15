"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { Badge, Button, Card, CardTitle, Field, LinkButton, Notice, Select } from "@/components/ui";
import type { CommitResult, FieldDef, ImportKind, ImportOptions, Mapping, ValidateResult } from "@/server/imports";
import { prepareUploads } from "@/lib/upload-client";
import { checkImport, continueImport, previewImport, runImport } from "../../actions";

type Preview = {
  fileId: string; steps: number; filename: string; headers: string[]; total: number; problems: string[];
  sample: { row: number; cells: Record<string, string> }[]; mapping: Mapping;
  dates: Record<string, { total: number; ambiguous: number; onlyMonthFirst: number; onlyDayFirst: number; twoDigitYears: number }>;
  sameFile: { id: string; when: string; imported: number }[];
};
type Checked = ValidateResult & { errorCsv: string | null };
type Done = CommitResult & { errorCsv: string | null };
type Choice = "skip" | "import";

const MAX_BYTES = 25 * 1024 * 1024;
const DATE_FIELD: Record<ImportKind, string | null> = { inventory: null, purchases: "date", sales: "sold_date" };

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Check({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-2xl border border-taupe-soft bg-paper p-3">
      <input type="checkbox" className="mt-1 h-5 w-5 shrink-0 accent-[var(--color-sage-deep)]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span><span className="font-medium">{label}</span>{hint && <span className="mt-0.5 block text-sm text-charcoal-soft">{hint}</span>}</span>
    </label>
  );
}

export function ImportWizard({ kind, title, noun, fields, canCost, channels, preload, onImported }: {
  kind: ImportKind; title: string; noun: string; fields: FieldDef[]; canCost: boolean;
  channels: { id: string; name: string; historical: boolean }[];
  /** a file that is already stored (from "Add from a file"): read it from this address instead of asking her to choose it */
  preload?: { url: string; name: string } | null;
  /** called once every row is in, with the import's record id */
  onImported?: (batchId: string) => void;
}) {
  const [step, setStep] = useState<"upload" | "map" | "check" | "done">("upload");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [unfinished, setUnfinished] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Mapping>({});
  const [opts, setOpts] = useState<ImportOptions>({ dateStyle: "mdy", costsAre: "verified" });
  const [okSameFile, setOkSameFile] = useState(false);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);

  const shown = fields.filter((f) => canCost || f.key !== "cost");
  const dateField = DATE_FIELD[kind];
  const dateHeader = dateField ? mapping[dateField] : null;
  const dateInfo = dateHeader && preview ? preview.dates[dateHeader] : undefined;
  const usesMoneyZero = (kind === "inventory" && canCost && !!mapping.cost) || (kind === "purchases" && !!mapping.merchandise);

  const choices = opts.probable ?? {};
  const choiceOf = (row: number): Choice | null => choices.rows?.[String(row)] ?? choices.all ?? null;
  const undecided = checked ? checked.probable.filter((p) => !choiceOf(p.row)).length : 0;
  const extra = checked ? checked.probable.filter((p) => choiceOf(p.row) === "import").length - checked.probable.filter((p) => p.choice === "import").length : 0;
  const readyNow = checked ? checked.ready + extra : 0;
  const setChoice = (row: number, c: Choice) => setOpts({ ...opts, probable: { ...choices, rows: { ...(choices.rows ?? {}), [String(row)]: c } } });
  const setAll = (c: Choice) => setOpts({ ...opts, probable: { all: c, rows: {} } });

  function reset() { setStep("upload"); setProgress(null); setUnfinished(null); setPreview(null); setChecked(null); setDone(null); setError(null); setOkSameFile(false); if (fileRef.current) fileRef.current.value = ""; }

  function onFile(file: File | undefined) {
    setError(null);
    if (!file) return;
    if (file.size > MAX_BYTES) { setError("That file is larger than 25 MB. Split it into smaller files and import them one at a time."); return; }
    start(async () => {
      // a big file goes straight to private storage first, so it never has to squeeze through one request
      let fd = new FormData(); fd.set("file", file);
      try { fd = await prepareUploads(fd); } catch (e) { setError(e instanceof Error ? e.message : "The upload didn't finish. Check your connection and try again."); return; }
      const res = await previewImport(kind, fd);
      if (!res.ok) { setError(res.error); return; }
      setPreview(res.data); setMapping(res.data.mapping); setOkSameFile(false);
      const historical = channels.find((c) => c.historical);
      setOpts({ dateStyle: "mdy", costsAre: "verified", alreadyShipped: false, defaultChannelId: null, ...(kind === "sales" && historical && /vinted/i.test(file.name) ? { defaultChannelId: historical.id, alreadyShipped: true } : {}) });
      setStep("map");
    });
  }
  function runCheck() {
    setError(null);
    start(async () => {
      const res = await checkImport(kind, preview!.fileId, mapping, opts);
      if (!res.ok) { setError(res.error); return; }
      setChecked(res.data); setStep("check");
    });
  }
  function commit() {
    setError(null);
    start(async () => {
      if (!preview) return;
      const begun = await runImport(kind, preview.fileId, preview.filename ?? "import.csv", mapping, opts);
      if (!begun.ok) { setError(begun.error); return; }
      setProgress({ done: 0, total: begun.data.total });
      // rows go in a step at a time; each step is saved whole before the next begins
      for (let tries = 0; ;) {
        const res = await continueImport(kind, preview.fileId, begun.data.batchId);
        if (!res.ok) {
          if (++tries < 3) continue; // a dropped connection: the step either saved or it didn't, so asking again is safe
          setUnfinished(begun.data.batchId); setError(`${res.error} The import stopped partway. What was saved so far is listed under the import, where you can undo it.`); return;
        }
        tries = 0;
        setProgress({ done: res.data.next, total: res.data.total });
        if (res.data.done) { setDone(res.data); setStep("done"); setProgress(null); onImported?.(begun.data.batchId); return; }
      }
    });
  }

  const loaded = useRef(false);
  useEffect(() => {
    if (!preload || loaded.current) return;
    loaded.current = true;
    (async () => {
      try {
        const res = await fetch(preload.url, { credentials: "same-origin" });
        if (!res.ok) throw new Error(String(res.status));
        onFile(new File([await res.blob()], preload.name, { type: "text/csv" }));
      } catch { setError("The file couldn't be loaded. Go back and try again."); }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const steps = ["Choose file", "Match columns", "Check", "Done"];
  const at = { upload: 0, map: 1, check: 2, done: 3 }[step];

  return (
    <div className="space-y-4">
      <ol className="flex gap-2 text-sm" aria-label="Import steps">
        {steps.map((s, i) => (
          <li key={s} aria-current={i === at ? "step" : undefined} className={`flex-1 rounded-full px-2 py-1.5 text-center ${i === at ? "bg-charcoal text-ivory" : i < at ? "bg-sage-soft text-sage-deep" : "bg-taupe-soft text-charcoal-soft"}`}>
            <span className="sr-only">Step {i + 1}: </span>{i < at ? "✓ " : ""}{s}
          </li>
        ))}
      </ol>

      {error && <Notice tone="rose" title="That didn't work">{error}{unfinished && <> <Link className="underline" href={`/data/imports/${unfinished}`}>See the import</Link></>}</Notice>}
      {progress && (
        <Card role="status" aria-live="polite">
          <CardTitle>Importing…</CardTitle>
          <p className="mt-1 text-charcoal-soft">{progress.done.toLocaleString()} of {progress.total.toLocaleString()} rows. Keep this page open until it finishes.</p>
          <div className="mt-3 h-3 overflow-hidden rounded-full bg-taupe-soft" aria-hidden><div className="h-full rounded-full bg-sage-deep transition-all" style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }} /></div>
        </Card>
      )}

      {step === "upload" && (
        <Card className="animate-rise">
          <CardTitle>Choose your {title.toLowerCase()} spreadsheet</CardTitle>
          <p className="mt-1 text-charcoal-soft">Save it as a CSV file first (in Excel or Numbers: File, then Export or Save As, then CSV). Nothing is imported until you have checked it.</p>
          <label className="mt-4 block">
            <span className="sr-only">CSV file</span>
            <input ref={fileRef} type="file" accept=".csv,text/csv,text/plain" disabled={busy} onChange={(e) => onFile(e.target.files?.[0])}
              className="block w-full rounded-2xl border border-dashed border-taupe bg-paper p-4 text-base file:mr-3 file:h-11 file:rounded-full file:border-0 file:bg-charcoal file:px-5 file:font-medium file:text-ivory" />
          </label>
          {busy && <p className="mt-3 text-charcoal-soft" role="status">Reading your file…</p>}
          <p className="mt-3 text-sm text-taupe-deep">Up to 50,000 rows and 25 MB at a time. Long files are brought in a few thousand rows at a step, with a progress bar.</p>
        </Card>
      )}

      {step === "map" && preview && (
        <div className="space-y-4 animate-rise">
          {preview.sameFile.length > 0 && (
            <Notice tone="amber" title="You've imported this exact file before">
              <p>On {preview.sameFile[0].when} it added {preview.sameFile[0].imported.toLocaleString()} {noun}. Importing it again is safe: rows that already went in are skipped, so nothing is doubled.</p>
              <div className="mt-2"><Check checked={okSameFile} onChange={setOkSameFile} label="I understand, continue anyway" /></div>
              <p className="mt-2"><Link className="underline" href={`/data/imports/${preview.sameFile[0].id}`}>See that import</Link></p>
            </Notice>
          )}
          {preview.problems.length > 0 && <Notice tone="amber" title="A few things looked odd in the file"><ul className="list-disc pl-5">{preview.problems.slice(0, 5).map((p) => <li key={p}>{p}</li>)}</ul></Notice>}

          <Card>
            <CardTitle>First rows of {preview.filename}</CardTitle>
            <p className="text-sm text-charcoal-soft">{preview.total.toLocaleString()} rows found.</p>
            <div className="mt-3 overflow-x-auto rounded-xl border border-taupe-soft">
              <table className="min-w-full text-sm">
                <thead className="bg-ivory-deep text-left"><tr><th scope="col" className="px-2 py-1.5 font-medium">Row</th>{preview.headers.map((h) => <th scope="col" key={h} className="whitespace-nowrap px-2 py-1.5 font-medium">{h}</th>)}</tr></thead>
                <tbody>{preview.sample.map((r) => <tr key={r.row} className="border-t border-taupe-soft"><td className="px-2 py-1.5 text-taupe-deep">{r.row}</td>{preview.headers.map((h) => <td key={h} className="max-w-48 truncate whitespace-nowrap px-2 py-1.5">{r.cells[h]}</td>)}</tr>)}</tbody>
              </table>
            </div>
          </Card>

          <Card>
            <CardTitle>Which column is which?</CardTitle>
            <p className="mt-1 text-sm text-charcoal-soft">We matched what we could from your column names. Change anything that looks wrong.</p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {shown.map((f) => {
                const h = mapping[f.key] ?? "";
                const example = h ? preview.sample.map((r) => r.cells[h]).find((v) => v) : undefined;
                return (
                  <Field key={f.key} label={`${f.label}${f.required ? " (needed)" : ""}`} hint={example ? `For example: ${example}` : f.hint}>
                    <Select value={h} onChange={(e) => setMapping({ ...mapping, [f.key]: e.target.value || null })}>
                      <option value="">Not in this file</option>
                      {preview.headers.map((x) => <option key={x} value={x}>{x}</option>)}
                    </Select>
                  </Field>
                );
              })}
            </div>
          </Card>

          <Card className="space-y-3">
            <CardTitle>A few questions about this file</CardTitle>
            {dateField && (
              <div>
                <Field label="Date style" hint="A date like 2026-03-04 is always read as year, month, day.">
                  <Select value={opts.dateStyle} onChange={(e) => setOpts({ ...opts, dateStyle: e.target.value === "dmy" ? "dmy" : "mdy" })}>
                    <option value="mdy">Month first (US): 3/4/2026 is March 4</option>
                    <option value="dmy">Day first: 3/4/2026 is April 3</option>
                  </Select>
                </Field>
                <p className="mt-2 text-sm text-charcoal-soft">We never guess. Dates are read month first unless you change this. A date that can&apos;t be read that way (like 25/3/2026) is flagged as a problem, not quietly flipped. A two-digit year means 20xx.</p>
                {dateInfo && opts.dateStyle === "mdy" && dateInfo.onlyDayFirst > 0 && <div className="mt-2"><Notice tone="amber">{dateInfo.onlyDayFirst.toLocaleString()} date{dateInfo.onlyDayFirst === 1 ? "" : "s"} in “{dateHeader}” only make sense day first. If this file came from outside the US, choose “Day first”.</Notice></div>}
                {dateInfo && opts.dateStyle === "dmy" && dateInfo.onlyMonthFirst > 0 && <div className="mt-2"><Notice tone="amber">{dateInfo.onlyMonthFirst.toLocaleString()} date{dateInfo.onlyMonthFirst === 1 ? "" : "s"} in “{dateHeader}” only make sense month first.</Notice></div>}
                {dateInfo && dateInfo.ambiguous > 0 && <p className="mt-2 text-sm text-charcoal-soft">{dateInfo.ambiguous.toLocaleString()} date{dateInfo.ambiguous === 1 ? "" : "s"} in “{dateHeader}” could be read either way, so this choice matters.</p>}
              </div>
            )}
            {usesMoneyZero && (
              <>
                <Check checked={!!opts.zeroMeansFree} onChange={(v) => setOpts({ ...opts, zeroMeansFree: v })} label="Zero means free"
                  hint="Tick this only if a 0 in the cost column means you really paid nothing. Left unticked, a 0 is flagged so you can fix it. A blank cost always means “not known yet”, never zero." />
                <Field label="The costs in this file are">
                  <Select value={opts.costsAre} onChange={(e) => setOpts({ ...opts, costsAre: e.target.value === "estimated" ? "estimated" : "verified" })}>
                    <option value="verified">Exact (from receipts or records)</option>
                    <option value="estimated">My best estimates</option>
                  </Select>
                </Field>
              </>
            )}
            {kind === "inventory" && mapping.shelf && (
              <Check checked={!!opts.createShelves} onChange={(v) => setOpts({ ...opts, createShelves: v })} label="Create missing shelves"
                hint="Left unticked, a shelf code we don't recognize is flagged as a problem (it is often a typo)." />
            )}
            {kind === "inventory" && !canCost && <p className="text-sm text-charcoal-soft">Costs aren&apos;t part of this import for your account. Any cost column in the file is ignored.</p>}
            {kind === "sales" && (
              <>
                <Field label={mapping.where_sold ? "If a row doesn't say where it sold, use" : "Where did these sell?"} hint="For old Vinted sales, choose Vinted.">
                  <Select value={opts.defaultChannelId ?? ""} onChange={(e) => { const ch = channels.find((c) => c.id === e.target.value); setOpts({ ...opts, defaultChannelId: e.target.value || null, alreadyShipped: ch?.historical ? true : opts.alreadyShipped }); }}>
                    <option value="">{mapping.where_sold ? "Nothing (flag the row)" : "Choose…"}</option>
                    {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select>
                </Field>
                <Check checked={!!opts.alreadyShipped} onChange={(v) => setOpts({ ...opts, alreadyShipped: v })} label="These orders have already shipped"
                  hint="Tick this for past sales so they don't show up in your packing list." />
                <p className="text-sm text-charcoal-soft">If the fee columns are blank, fees are estimated from the numbers you set under Where I Sell and marked as estimates. If you fill in either fee, a blank in the other counts as none.</p>
              </>
            )}
          </Card>

          <div className="flex flex-wrap gap-3">
            <Button size="lg" onClick={runCheck} disabled={busy || (preview.sameFile.length > 0 && !okSameFile)}>{busy ? "Checking…" : "Check my file"}</Button>
            <Button variant="ghost" onClick={reset} disabled={busy}>Choose a different file</Button>
          </div>
        </div>
      )}

      {step === "check" && checked && (
        <div className="space-y-4 animate-rise">
          <Card>
            <CardTitle>Here&apos;s what will happen</CardTitle>
            <div className="mt-3 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-2xl bg-sage-soft p-3"><div className="font-display text-2xl tabular-nums">{checked.ready.toLocaleString()}</div><div className="text-sm">ready</div></div>
              <div className="rounded-2xl bg-taupe-soft p-3"><div className="font-display text-2xl tabular-nums">{checked.duplicates.toLocaleString()}</div><div className="text-sm">already imported</div></div>
              <div className={`rounded-2xl p-3 ${checked.failed ? "bg-rose-soft" : "bg-taupe-soft"}`}><div className="font-display text-2xl tabular-nums">{checked.failed.toLocaleString()}</div><div className="text-sm">need fixing</div></div>
            </div>
            <p className="mt-3">{readyNow ? <>Importing will add <strong>{extra ? `${readyNow.toLocaleString()} ${noun}` : checked.willCreate}</strong>.</> : "Nothing new would be added."} {checked.failed > 0 && (checked.review > 0 ? "Rows that can't be recorded are not dropped: they go to Needs review under Money, for you to deal with by hand. Everything else still goes in." : "Rows that need fixing are left out; everything else still goes in.")}</p>
            {preview && preview.steps > 1 && <p className="mt-1 text-sm text-charcoal-soft">This is a long file, so it will be brought in over {preview.steps} steps. You&apos;ll see the progress, and the whole import can still be undone as one.</p>}
            {checked.notes.map((n) => <p key={n} className="mt-1 text-sm text-charcoal-soft">{n}</p>)}
          </Card>

          {checked.errors.length > 0 && (
            <Card>
              <div className="flex items-start justify-between gap-3">
                <CardTitle>Rows that need fixing</CardTitle>
                {checked.errorCsv && <Button size="sm" variant="secondary" onClick={() => download(`${kind}-rows-to-fix.csv`, checked.errorCsv!)}>Download list</Button>}
              </div>
              <ul className="mt-2 divide-y divide-taupe-soft">
                {checked.errors.slice(0, 50).map((e) => <li key={e.row} className="py-2"><span className="font-medium">Row {e.row}:</span> {e.message}</li>)}
              </ul>
              {checked.errors.length > 50 && <p className="mt-2 text-sm text-charcoal-soft">And {(checked.errors.length - 50).toLocaleString()} more. Download the list to see them all.</p>}
              <p className="mt-3 text-sm text-charcoal-soft">You can import the good rows now, fix these in your spreadsheet, and import the file again later. Rows that already went in are skipped.</p>
            </Card>
          )}

          {checked.probable.length > 0 && (
            <Card>
              <CardTitle>{checked.probable.length === 1 ? "One row looks" : `${checked.probable.length.toLocaleString()} rows look`} like {checked.probable.length === 1 ? "one" : "ones"} you already have</CardTitle>
              <p className="mt-1 text-sm text-charcoal-soft">These have no order number, so we can&apos;t be sure. We won&apos;t guess: choose for each one, or for all of them.</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" variant={choices.all === "skip" ? "primary" : "secondary"} onClick={() => setAll("skip")}>Skip all (they&apos;re the same)</Button>
                <Button size="sm" variant={choices.all === "import" ? "primary" : "secondary"} onClick={() => setAll("import")}>Import all anyway</Button>
              </div>
              <ul className="mt-3 divide-y divide-taupe-soft">
                {checked.probable.slice(0, 200).map((p) => (
                  <li key={p.row} className="flex flex-wrap items-center gap-3 py-2">
                    <span className="min-w-0 flex-1"><span className="font-medium">Row {p.row}:</span> {p.summary}<span className="block text-sm text-charcoal-soft">{p.match}</span></span>
                    <label className="shrink-0"><span className="sr-only">What to do with row {p.row}</span>
                      <Select value={choiceOf(p.row) ?? ""} onChange={(e) => { if (e.target.value) setChoice(p.row, e.target.value as Choice); }}>
                        <option value="">Choose…</option><option value="skip">Skip it</option><option value="import">Import anyway</option>
                      </Select>
                    </label>
                  </li>
                ))}
              </ul>
              {checked.probable.length > 200 && <p className="mt-2 text-sm text-charcoal-soft">Showing the first 200. Use the buttons above to choose for all {checked.probable.length.toLocaleString()}.</p>}
              {undecided > 0 && <p className="mt-2 text-sm font-medium" role="status">{undecided.toLocaleString()} still need{undecided === 1 ? "s" : ""} a choice before you can import.</p>}
            </Card>
          )}

          <Card>
            <CardTitle>Row by row</CardTitle>
            <ul className="mt-2 divide-y divide-taupe-soft text-sm">
              {checked.preview.map((p) => (
                <li key={p.row} className="flex items-start gap-2 py-2">
                  <span className="w-14 shrink-0 text-taupe-deep">Row {p.row}</span>
                  <Badge tone={p.status === "ready" ? "sage" : p.status === "duplicate" ? "neutral" : p.status === "error" ? "rose" : "amber"}>{p.status === "ready" ? "Ready" : p.status === "duplicate" ? "Skip" : p.status === "review" ? "Review" : p.status === "probable" ? "Choose" : "Fix"}</Badge>
                  <span className="min-w-0">{p.message}</span>
                </li>
              ))}
            </ul>
            {checked.total > checked.preview.length && <p className="mt-2 text-sm text-charcoal-soft">Showing the first {checked.preview.length} of {checked.total.toLocaleString()} rows.</p>}
          </Card>

          <div className="flex flex-wrap gap-3">
            <Button size="lg" onClick={commit} disabled={busy || undecided > 0 || (readyNow === 0 && checked.review === 0)}>{busy ? "Importing…" : `Import ${readyNow.toLocaleString()} row${readyNow === 1 ? "" : "s"}`}</Button>
            <Button variant="secondary" onClick={() => setStep("map")} disabled={busy}>Back</Button>
          </div>
        </div>
      )}

      {step === "done" && done && (
        <div className="space-y-4 animate-pop">
          <Notice tone={done.imported ? "sage" : "amber"} title={done.imported ? "Import finished" : "Nothing new was imported"}>
            {done.imported.toLocaleString()} row{done.imported === 1 ? "" : "s"} imported, {done.duplicates.toLocaleString()} skipped as already imported, {done.failed.toLocaleString()} left out because {done.failed === 1 ? "it needs" : "they need"} fixing.
            {done.review > 0 && <> {done.review.toLocaleString()} of those {done.review === 1 ? "is" : "are"} waiting in <Link className="underline" href="/money/exceptions">Needs review</Link>, so nothing was lost.</>}
          </Notice>
          <Card>
            <CardTitle>What was added</CardTitle>
            <ul className="mt-2 space-y-1">
              {done.created.item ? <li>{done.created.item.toLocaleString()} item{done.created.item === 1 ? "" : "s"}{done.firstCode ? ` (${done.firstCode}${done.lastCode && done.lastCode !== done.firstCode ? ` to ${done.lastCode}` : ""})` : ""}</li> : null}
              {done.created.product ? <li>{done.created.product.toLocaleString()} new product{done.created.product === 1 ? "" : "s"}</li> : null}
              {done.created.location ? <li>{done.created.location.toLocaleString()} new shel{done.created.location === 1 ? "f" : "ves"}</li> : null}
              {done.created.purchase_lot ? <li>{done.created.purchase_lot.toLocaleString()} purchase{done.created.purchase_lot === 1 ? "" : "s"}{done.firstCode ? ` (${done.firstCode}${done.lastCode && done.lastCode !== done.firstCode ? ` to ${done.lastCode}` : ""})` : ""}</li> : null}
              {done.created.supplier ? <li>{done.created.supplier.toLocaleString()} new supplier{done.created.supplier === 1 ? "" : "s"}</li> : null}
              {done.created.sale ? <li>{done.created.sale.toLocaleString()} sale{done.created.sale === 1 ? "" : "s"}</li> : null}
              {!done.imported && <li className="text-charcoal-soft">Nothing.</li>}
            </ul>
            {kind === "inventory" && done.imported > 0 && <p className="mt-3 text-sm text-charcoal-soft">Next step: print labels for the new items from Labels.</p>}
          </Card>
          {done.errors.length > 0 && (
            <Card>
              <div className="flex items-start justify-between gap-3">
                <CardTitle>Left out</CardTitle>
                {done.errorCsv && <Button size="sm" variant="secondary" onClick={() => download(`${kind}-rows-to-fix.csv`, done.errorCsv!)}>Download list</Button>}
              </div>
              <ul className="mt-2 divide-y divide-taupe-soft">{done.errors.slice(0, 50).map((e) => <li key={e.row} className="py-2"><span className="font-medium">Row {e.row}:</span> {e.message}</li>)}</ul>
              <p className="mt-3 text-sm text-charcoal-soft">Fix these rows in your spreadsheet and import the same file again. Only the fixed rows will be added.</p>
            </Card>
          )}
          <div className="flex flex-wrap gap-3">
            <LinkButton href={`/data/imports/${done.batchId}`} variant="secondary">See this import (or undo it)</LinkButton>
            <Button variant="ghost" onClick={reset}>Import another file</Button>
            <LinkButton href="/data" variant="ghost">Done</LinkButton>
          </div>
        </div>
      )}
    </div>
  );
}
