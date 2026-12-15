"use client";
import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { FileDown, Printer } from "lucide-react";
import { Button, buttonClass, Field, Notice, Select } from "@/components/ui";
import { startLabelJob, type PrintRequest } from "./actions";

export type FormatOption = { key: string; name: string; paper: string };

function Choices({ formats, format, setFormat, symbology, setSymbology, lockFormat }: {
  formats: FormatOption[]; format: string; setFormat: (v: string) => void; symbology: string; setSymbology: (v: string) => void; lockFormat?: boolean;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {!lockFormat && (
        <Field label="Label size">
          <Select value={format} onChange={(e) => setFormat(e.target.value)}>
            {formats.map((f) => <option key={f.key} value={f.key}>{f.name}</option>)}
          </Select>
        </Field>
      )}
      <Field label="Code style" hint="Bars work with every scanner. A square code is easier for a phone camera.">
        <Select value={symbology} onChange={(e) => setSymbology(e.target.value)}>
          <option value="code128">Bars (Code 128)</option>
          <option value="qr">Square (QR code)</option>
        </Select>
      </Field>
    </div>
  );
}

/**
 * A plain "open the PDF" link with no record keeping. Used for the one-label test print only.
 * This app does not talk to the printer itself. The PDF (or the CSV) is the supported path.
 */
export function PrintPanel({ path, params, formats, defaults, count, noun = "label", csvPath, lockFormat }: {
  path: string; params: Record<string, string>; formats: FormatOption[]; defaults: { format: string; symbology: string };
  count?: number; noun?: string; csvPath?: string; lockFormat?: boolean;
}) {
  const [format, setFormat] = useState(formats.some((f) => f.key === defaults.format) ? defaults.format : formats[0].key);
  const [symbology, setSymbology] = useState(defaults.symbology);
  const qs = useMemo(() => new URLSearchParams({ ...params, format, symbology }).toString(), [params, format, symbology]);
  const csvQs = useMemo(() => new URLSearchParams(params).toString(), [params]);
  const chosen = formats.find((f) => f.key === format) ?? formats[0];
  const many = count === undefined ? `${noun}s` : `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
  return (
    <div className="space-y-4">
      <Choices formats={formats} format={format} setFormat={setFormat} symbology={symbology} setSymbology={setSymbology} lockFormat={lockFormat} />
      <a href={`${path}?${qs}`} target="_blank" rel="noopener" className={buttonClass("primary", "lg", "w-full")}>
        <Printer className="h-5 w-5" aria-hidden /> Open {many} to print
      </a>
      <p className="text-sm text-charcoal-soft">
        A PDF opens in a new tab. Print it from there, and set the paper size to <strong className="font-semibold text-charcoal">{chosen.paper}</strong> at
        100% (actual size, not &ldquo;fit to page&rdquo;).
      </p>
      {csvPath && (
        <a href={`${csvPath}?${csvQs}`} className={buttonClass("secondary", "md", "w-full")}>
          <FileDown className="h-5 w-5" aria-hidden /> Download spreadsheet (CSV) for label software
        </a>
      )}
    </div>
  );
}

/**
 * The last step of every real label job. Tapping the button freezes exactly which labels are in this run, then opens
 * the run's own page: the PDF (in parts when it is large) and the question "Did these print?". Only a yes there
 * marks the labels as printed.
 */
export function TrackedPrint({ request, formats, defaults, count, noun = "label", csvParams, lockFormat, reprint, source }: {
  request: PrintRequest; formats: FormatOption[]; defaults: { format: string; symbology: string };
  count: number; noun?: string; csvParams?: Record<string, string>; lockFormat?: boolean;
  /** set when this is a replacement for a label that already exists: a reason is then required */
  reprint?: { reason: string | null }; source?: string;
}) {
  const router = useRouter();
  const [format, setFormat] = useState(formats.some((f) => f.key === defaults.format) ? defaults.format : formats[0].key);
  const [symbology, setSymbology] = useState(defaults.symbology);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const chosen = formats.find((f) => f.key === format) ?? formats[0];
  const many = `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
  const parts = Math.ceil(count / 500);
  const go = () => {
    setError(null);
    if (reprint && !reprint.reason) { setError("Choose why it's being printed again first."); return; }
    start(async () => {
      try {
        const r = await startLabelJob(request, format, symbology, { reprint: !!reprint, reason: reprint?.reason ?? null, source: source ?? null });
        if (!r.ok) { setError(r.error); return; }
        router.push(`/labels/job/${r.data.id}`);
      } catch { setError("That didn't go through. Check your connection and try again. Nothing was printed or recorded."); }
    });
  };
  return (
    <div className="space-y-4">
      <Choices formats={formats} format={format} setFormat={setFormat} symbology={symbology} setSymbology={setSymbology} lockFormat={lockFormat} />
      <Button type="button" size="lg" className="w-full" onClick={go} disabled={busy || count < 1}>
        <Printer className="h-5 w-5" aria-hidden /> {busy ? "Getting them ready…" : `Get ${many} ready to print`}
      </Button>
      {error && <Notice tone="rose">{error}</Notice>}
      <p className="text-sm text-charcoal-soft">
        Next you&rsquo;ll open the PDF{parts > 1 ? ` (in ${parts} parts of up to 500)` : ""} and print it on <strong className="font-semibold text-charcoal">{chosen.paper}</strong> at
        100%. They only count as printed after you tap &ldquo;They printed fine&rdquo;.
      </p>
      {csvParams && (
        <a href={`/api/labels/csv?${new URLSearchParams(csvParams)}`} className={buttonClass("secondary", "md", "w-full")}>
          <FileDown className="h-5 w-5" aria-hidden /> Download spreadsheet (CSV) for label software
        </a>
      )}
    </div>
  );
}
