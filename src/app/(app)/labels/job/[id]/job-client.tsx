"use client";
import { useState, useTransition } from "react";
import { CheckCircle2, Printer } from "lucide-react";
import { Button, Card, LinkButton, Notice, buttonClass } from "@/components/ui";
import { answerPrinted } from "../../actions";

type PartLink = { part: number; of: number; first: number; last: number };

/**
 * One print run: open the PDF (each part of up to 500 labels), then answer "Did these print?".
 * Opening or downloading a file records nothing. Only "They printed fine" marks these labels as printed.
 */
export function JobClient({ jobId, status, count, noun, paper, formatName, parts, confirmedAt, canRecord }: {
  jobId: string; status: "ready" | "printed" | "not_printed"; count: number; noun: string; paper: string; formatName: string;
  parts: PartLink[]; confirmedAt: string | null; canRecord: boolean;
}) {
  const [state, setState] = useState(status);
  const [opened, setOpened] = useState<number[]>([]);
  const [result, setResult] = useState<{ recorded: number; reprints: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const answer = (printed: boolean) => {
    setError(null);
    start(async () => {
      try {
        const r = await answerPrinted(jobId, printed);
        if (!r.ok) { setError(r.error); return; }
        setState(r.data.status);
        if (printed) setResult({ recorded: r.data.recorded, reprints: r.data.reprints });
      } catch { setError("That didn't go through. Check your connection and tap it again."); }
    });
  };
  const allOpened = opened.length >= parts.length;

  if (state === "printed") {
    return (
      <Card className="animate-pop space-y-3 border-sage bg-sage-soft" role="status">
        <p className="flex items-center gap-2 font-display text-2xl"><CheckCircle2 className="h-7 w-7 text-sage-deep" aria-hidden /> Marked as printed</p>
        <p className="text-charcoal-soft">
          {result ? `${result.recorded.toLocaleString()} ${result.recorded === 1 ? "label" : "labels"} recorded${result.reprints ? `, ${result.reprints.toLocaleString()} of them as a reprint` : ""}.` : `These ${count.toLocaleString()} were confirmed${confirmedAt ? ` on ${confirmedAt}` : ""}.`}
          {" "}They won&rsquo;t show under &ldquo;not printed yet&rdquo; any more.
        </p>
        <div className="flex flex-wrap gap-2">
          <LinkButton href="/labels">Back to Labels</LinkButton>
          <LinkButton href="/recovery" variant="secondary">Go to Get Organized</LinkButton>
        </div>
        <details className="text-sm text-charcoal-soft">
          <summary className="min-h-11 cursor-pointer py-2 font-medium text-charcoal">Need the file again?</summary>
          <ul className="mt-1 space-y-2">
            {parts.map((p) => <li key={p.part}><a className="font-medium text-sage-deep underline underline-offset-4" href={`/api/labels/job?job=${jobId}&part=${p.part}`} target="_blank" rel="noopener">{p.of > 1 ? `Part ${p.part} of ${p.of}` : "Open the PDF"}</a></li>)}
          </ul>
          <p className="mt-2">To replace a single damaged label, use Reprint a label so the reason is kept.</p>
        </details>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Card className="space-y-3">
        <h2 className="font-display text-xl">1. Open and print</h2>
        <p className="text-charcoal-soft">
          Paper size <strong className="font-semibold text-charcoal">{paper}</strong>, scale 100% (actual size, not &ldquo;fit to page&rdquo;). Label: {formatName}.
          {parts.length > 1 ? ` This run is split into ${parts.length} parts of up to 500 so each file opens quickly. Let one part finish before starting the next.` : ""}
        </p>
        <ul className="space-y-2">
          {parts.map((p) => {
            const done = opened.includes(p.part);
            return (
              <li key={p.part}>
                <a href={`/api/labels/job?job=${jobId}&part=${p.part}`} target="_blank" rel="noopener" onClick={() => setOpened((o) => (o.includes(p.part) ? o : [...o, p.part]))}
                  className={buttonClass(done ? "secondary" : "primary", "lg", "w-full")}>
                  <Printer className="h-5 w-5" aria-hidden />
                  {p.of > 1 ? `Part ${p.part} of ${p.of}: labels ${p.first.toLocaleString()} to ${p.last.toLocaleString()}` : `Open ${count.toLocaleString()} ${noun}`}
                  {done ? " (opened)" : ""}
                </a>
              </li>
            );
          })}
        </ul>
      </Card>

      <Card className={opened.length ? "animate-rise space-y-3 border-taupe" : "space-y-3 opacity-80"} aria-live="polite">
        <h2 className="font-display text-xl">2. Did these print?</h2>
        {state === "not_printed" && <Notice tone="amber" title="Nothing was recorded">Fix the printer or the paper size, open the file above again, then come back and answer once they are in your hand.</Notice>}
        {!canRecord ? <p className="text-charcoal-soft">Your account can open label files but doesn&rsquo;t record printing.</p> : (
          <>
            <p className="text-charcoal-soft">
              {opened.length === 0 ? "Open the file first. Come back to this screen when the labels are in your hand."
                : !allOpened ? `You have opened ${opened.length} of ${parts.length} parts. Answer when every part has printed.`
                : "Look at the labels: right size, sharp, and the last number on the roll matches."}
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              <Button type="button" size="lg" onClick={() => answer(true)} disabled={busy || opened.length === 0}>{busy ? "Saving…" : "They printed fine"}</Button>
              <Button type="button" size="lg" variant="secondary" onClick={() => answer(false)} disabled={busy || opened.length === 0}>No, I need to print again</Button>
            </div>
            <p className="text-sm text-charcoal-soft">Until you tap &ldquo;They printed fine&rdquo;, these stay under &ldquo;not printed yet&rdquo;.</p>
          </>
        )}
        {error && <Notice tone="rose">{error}</Notice>}
      </Card>
    </div>
  );
}
