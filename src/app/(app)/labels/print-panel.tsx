"use client";
import { useMemo, useState } from "react";
import { FileDown, Printer } from "lucide-react";
import { buttonClass, Field, Select } from "@/components/ui";

export type FormatOption = { key: string; name: string; paper: string };

/**
 * The last step of every label job: choose the label size, open the PDF, print from the phone or computer's own print screen.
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
