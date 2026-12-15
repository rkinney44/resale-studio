"use client";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { Card, CardTitle, Field, Input, Notice, Select } from "@/components/ui";
import { fmtCents } from "@/lib/money";
import type { BankImportResult, BankMapping } from "@/server/accounting";
import { ActionForm, Submit } from "./action-form";
import { importBankAction, previewBankAction, type BankPreview } from "../actions";

type Style = "single" | "split";

/** Bank or card CSV: choose the file, check how the columns were read, fix any, then import. Importing the same file twice adds nothing. */
export function BankImport({ accounts, preload, onImported }: {
  accounts: string[];
  /** a file that is already stored (from "Add from a file"): read it from this address instead of asking her to choose it */
  preload?: { url: string; name: string } | null;
  /** called once the lines are imported, with the import's record id */
  onImported?: (batchId: string) => void;
}) {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [account, setAccount] = useState(accounts[0] ?? "Business checking");
  const [map, setMap] = useState<Partial<BankMapping>>({});
  const [style, setStyle] = useState<Style>("single");
  const [preview, setPreview] = useState<BankPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BankImportResult | null>(null);
  const [busy, start] = useTransition();

  const effective = (m: Partial<BankMapping>, s: Style): Partial<BankMapping> => (s === "split" ? { ...m, amount: null } : { ...m, debit: null, credit: null });
  const refresh = (text: string, m: Partial<BankMapping> | null, s: Style, acct: string) => start(async () => {
    setError(null);
    const r = await previewBankAction(text, m ? effective(m, s) : null, acct);
    if (!r.ok) { setPreview(null); setError(r.error); return; }
    setPreview(r.data);
    if (!m) { setMap(r.data.mapping); setStyle(r.data.mapping.debit || r.data.mapping.credit ? "split" : "single"); }
  });
  const pick = async (f: File | undefined) => {
    setResult(null); setPreview(null); setError(null); setMap({});
    if (!f) { setFile(null); return; }
    if (f.size > 8_000_000) { setFile(null); setError("That file is very large. Export a shorter date range from your bank and import it in pieces."); return; }
    const text = await f.text();
    setFile({ name: f.name, text }); refresh(text, null, "single", account);
  };
  const loaded = useRef(false);
  useEffect(() => {
    if (!preload || loaded.current) return;
    loaded.current = true;
    (async () => {
      try {
        const res = await fetch(preload.url, { credentials: "same-origin" });
        if (!res.ok) throw new Error(String(res.status));
        await pick(new File([await res.blob()], preload.name, { type: "text/csv" }));
      } catch { setError("The file couldn't be loaded. Go back and try again."); }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const change = (k: keyof BankMapping, val: string | boolean) => { const m = { ...map, [k]: val === "" ? null : val }; setMap(m); if (file) refresh(file.text, m, style, account); };
  const changeStyle = (s: Style) => { setStyle(s); if (file) refresh(file.text, map, s, account); };
  const cols = preview?.headers ?? [];
  const col = (label: string, k: "date" | "description" | "amount" | "debit" | "credit" | "id", optional = false) => (
    <Field label={label}><Select name={`col_${k}`} value={(map[k] as string | null | undefined) ?? ""} onChange={(e) => change(k, e.target.value)}>
      <option value="">{optional ? "None" : "Choose a column…"}</option>{cols.map((h) => <option key={h} value={h}>{h}</option>)}</Select></Field>
  );

  if (result) {
    return (
      <Card className="animate-pop">
        <CardTitle>Import finished</CardTitle>
        <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
          <div><dt className="text-xs uppercase tracking-wide text-taupe-deep">Added</dt><dd className="font-display text-3xl tabular-nums text-sage-deep">{result.imported}</dd></div>
          <div><dt className="text-xs uppercase tracking-wide text-taupe-deep">Already had</dt><dd className="font-display text-3xl tabular-nums">{result.duplicates}</dd></div>
          <div><dt className="text-xs uppercase tracking-wide text-taupe-deep">Couldn&apos;t read</dt><dd className="font-display text-3xl tabular-nums">{result.failed}</dd></div>
        </dl>
        {result.probableDuplicates > 0 && (
          <div className="mt-3"><Notice tone="amber" title={`${result.probableDuplicates} ${result.probableDuplicates === 1 ? "line looks" : "lines look"} like a repeat`}>
            Same account, date, amount and description as a line you already have, but the bank gave {result.probableDuplicates === 1 ? "it" : "them"} a different id this time. {result.probableDuplicates === 1 ? "It was" : "They were"} not added and not thrown away.{" "}
            <Link href="/money/exceptions?source=bank_import" className="font-medium underline">Decide in the review list</Link>
          </Notice></div>
        )}
        <p className="mt-3 text-sm text-charcoal-soft">{result.imported === 0 && result.duplicates > 0 && result.probableDuplicates === 0 ? "Everything in this file was already imported, so nothing was added twice." : `${result.total} lines in the file.`}</p>
        {result.errors.length > 0 && (
          <div className="mt-3"><Notice tone="amber" title="Lines that were skipped">
            <ul className="list-disc pl-5">{result.errors.map((e) => <li key={e.line}>Line {e.line}: {e.error}</li>)}</ul>
            {result.failed > result.errors.length && <p>…and {result.failed - result.errors.length} more.</p>}
            <p className="mt-1">Nothing was guessed for these. Fix them in the file and import again; lines already added won&apos;t be added twice.</p>
          </Notice></div>
        )}
        <div className="mt-4 flex flex-wrap gap-2">
          <Link href="/money/bank/match" className="flex h-12 items-center rounded-full bg-charcoal px-5 font-medium text-ivory">Match these lines</Link>
          {!preload && <button type="button" className="h-12 rounded-full border border-taupe-soft px-5 font-medium" onClick={() => { setResult(null); setFile(null); setPreview(null); setMap({}); }}>Import another file</button>}
        </div>
      </Card>
    );
  }

  return (
    <Card>
      <CardTitle>Import a bank or card file</CardTitle>
      <p className="mb-3 mt-1 text-sm text-charcoal-soft">{preload ? "Check how the columns were read, then import." : "Download a CSV of transactions from your bank or card website, then choose it here."} It&apos;s safe to import overlapping dates: lines you already have are skipped.</p>
      <ActionForm action={importBankAction} className="space-y-3" onResult={(r) => { if (r.ok) { setResult(r.data); onImported?.(r.data.batchId); } }}>
        <Field label="Which account is this?" hint="A name you'll recognize. Use the same name each time for the same account.">
          <Input name="account" list="bank-accounts" value={account} onChange={(e) => setAccount(e.target.value)} onBlur={() => { if (file && preview) refresh(file.text, map, style, account); }} required />
          <datalist id="bank-accounts">{accounts.map((a) => <option key={a} value={a} />)}</datalist>
        </Field>
        {preload ? <p className="rounded-2xl border border-taupe-soft bg-paper p-3 text-sm">File: <span className="font-medium">{preload.name}</span></p> : (
        <Field label="CSV file">
          <input type="file" accept=".csv,text/csv" onChange={(e) => pick(e.target.files?.[0])} className="block w-full text-sm file:mr-3 file:h-12 file:rounded-full file:border-0 file:bg-taupe-soft file:px-5 file:font-medium" />
        </Field>)}
        <input type="hidden" name="text" value={file?.text ?? ""} /><input type="hidden" name="filename" value={file?.name ?? ""} /><input type="hidden" name="amount_style" value={style} />
        {busy && <p className="text-sm text-charcoal-soft" role="status">Reading the file…</p>}
        {error && <div role="alert"><Notice tone="rose">{error}</Notice></div>}

        {preview && (
          <>
            <fieldset className="rounded-2xl border border-taupe-soft bg-paper p-3">
              <legend className="px-1 text-sm font-medium text-charcoal-soft">How I read the columns ({preview.total} lines)</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {col("Date", "date")}{col("Description", "description")}
                <Field label="Amounts are in"><Select value={style} onChange={(e) => changeStyle(e.target.value as Style)}><option value="single">One amount column</option><option value="split">Separate money out and money in columns</option></Select></Field>
                {style === "single" ? col("Amount", "amount") : <>{col("Money out", "debit")}{col("Money in", "credit")}</>}
                {col("Transaction ID (if the file has one)", "id", true)}
              </div>
              {style === "single" && (
                <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3"><input type="checkbox" name="flip" checked={!!map.flip} onChange={(e) => change("flip", e.target.checked)} className="h-5 w-5 accent-[#33302d]" />
                  <span>This file shows money I spent as positive numbers<span className="block text-sm text-charcoal-soft">Common on credit card files. Check the preview below.</span></span></label>
              )}
            </fieldset>

            {preview.problem ? <Notice tone="amber">{preview.problem}</Notice> : (
              <div>
                <p className="mb-1 text-sm font-medium text-charcoal-soft">Preview</p>
                <div className="overflow-x-auto rounded-2xl border border-taupe-soft">
                  <table className="w-full min-w-[26rem] text-sm">
                    <thead className="bg-ivory-deep text-left text-xs uppercase tracking-wide text-taupe-deep"><tr><th className="px-3 py-2 font-medium">Date</th><th className="px-3 py-2 font-medium">Description</th><th className="px-3 py-2 text-right font-medium">Amount</th></tr></thead>
                    <tbody>{preview.rows.map((r) => r.ok ? (
                      <tr key={r.line} className="border-t border-taupe-soft/60"><td className="whitespace-nowrap px-3 py-1.5">{r.date}</td><td className="px-3 py-1.5">{r.description}</td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-right tabular-nums">{(r.amountCents ?? 0) < 0 ? <span>out {fmtCents(-(r.amountCents ?? 0))}</span> : <span className="text-sage-deep">in {fmtCents(r.amountCents)}</span>}</td></tr>
                    ) : (
                      <tr key={r.line} className="border-t border-taupe-soft/60 bg-amber-soft/60"><td className="px-3 py-1.5" colSpan={3}>Line {r.line} can&apos;t be read: {r.error} <span className="text-taupe-deep">({r.raw})</span></td></tr>
                    ))}</tbody>
                  </table>
                </div>
                <p className="mt-2 text-sm text-charcoal-soft">{preview.ok} {preview.ok === 1 ? "line" : "lines"} ready: {fmtCents(preview.moneyInCents)} in, {fmtCents(preview.moneyOutCents)} out.{preview.failed > 0 && ` ${preview.failed} can't be read and will be skipped, not guessed.`}</p>
              </div>
            )}
            <Submit size="lg" className="w-full" disabled={!preview.ready || busy} pendingText="Importing…">Import {preview.ok} {preview.ok === 1 ? "line" : "lines"}</Submit>
          </>
        )}
      </ActionForm>
    </Card>
  );
}
