import Link from "next/link";
import { Badge, Notice } from "@/components/ui";
import { cn } from "@/lib/cn";
import { PERIOD_LABELS, REPORT_LABEL, type PeriodKind } from "@/server/accounting";
import type { Completeness } from "@/server/reports";
import { COST_WORDS } from "./format";

export function CostBadge({ status }: { status: string }) {
  const w = COST_WORDS[status] ?? COST_WORDS.unknown;
  return <Badge tone={w.tone}>{w.label}</Badge>;
}

/** Every statement carries this unless the owner has recorded that her accountant reviewed the approach. */
export function ReportLabel({ reviewed }: { reviewed: boolean }) {
  return (
    <p className="text-xs uppercase tracking-wide text-taupe-deep">
      {reviewed ? "Management report. You've marked the approach as reviewed with your accountant." : REPORT_LABEL}
      {" · "}<Link href="/money/method" className="underline">How these are worked out</Link>
    </p>
  );
}

const STATUS_WORDS: Record<Completeness["status"], { label: string; tone: "sage" | "amber" | "rose"; title: string; lead: string }> = {
  verified: { label: "Verified", tone: "sage", title: "", lead: "" },
  estimated: { label: "Estimated", tone: "amber", title: "These numbers are provisional", lead: "Everything is recorded, but some of it is an estimate, so these will shift a little when the real numbers are in:" },
  incomplete: { label: "Incomplete", tone: "rose", title: "These numbers are provisional", lead: "They're a fair picture of what's been recorded so far, and they'll firm up as the gaps are filled in:" },
};
/** The label every profit figure carries: Verified, Estimated or Incomplete. Words, not just a color. */
export function StatusBadge({ c }: { c: Completeness }) {
  const w = STATUS_WORDS[c.status];
  return <span title={c.reasons.join("; ") || "Every record behind this is known and actual"}><Badge tone={w.tone}>{w.label}</Badge></span>;
}
/** Why the figures on this screen are estimated or incomplete, with where to go to fix each kind of gap. */
export function Provisional({ reasons, status = "incomplete" }: { reasons: string[]; status?: Completeness["status"] }) {
  if (!reasons.length) return null;
  const w = STATUS_WORDS[status === "verified" ? "incomplete" : status];
  const any = (re: RegExp) => reasons.some((r) => re.test(r));
  return (
    <Notice tone="amber" title={w.title}>
      <p>{w.lead}</p>
      <ul className="mt-1 list-disc pl-5">{reasons.map((r) => <li key={r}>{r}</li>)}</ul>
      <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
        {any(/cost/) && <Link href="/purchases/costs" className="font-medium underline">Sort out missing costs</Link>}
        {any(/matched to a physical item/) && <Link href="/sales?show=waiting" className="font-medium underline">See sales waiting for their item</Link>}
        {any(/review list/) && <Link href="/money/exceptions" className="font-medium underline">Open the review list</Link>}
      </p>
    </Notice>
  );
}

/** Page links for a long list. The total is counted in the database, so "page 2 of 14" is always true. */
export function Pager({ base, page, pages, total, pageSize, params = {}, noun = "row", plural, name = "page" }: { base: string; page: number; pages: number; total: number; pageSize: number; params?: Record<string, string | null | undefined>; noun?: string; plural?: string; name?: string }) {
  if (total === 0) return null;
  const qs = (n: number) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries(params)) if (v) u.set(k, v); if (n > 1) u.set(name, String(n)); const q = u.toString(); return q ? `${base}?${q}` : base; };
  const first = (page - 1) * pageSize + 1, last = Math.min(page * pageSize, total);
  const link = "flex h-11 min-w-24 items-center justify-center rounded-full border border-taupe-soft bg-paper px-4 text-sm font-medium hover:border-taupe";
  return (
    <nav aria-label={`Pages of ${plural ?? noun + "s"}`} className="mt-4 flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-charcoal-soft">Showing {first.toLocaleString("en-US")} to {last.toLocaleString("en-US")} of {total.toLocaleString("en-US")} {total === 1 ? noun : plural ?? `${noun}s`}</p>
      {pages > 1 && (
        <div className="flex items-center gap-2">
          {page > 1 ? <Link href={qs(page - 1)} className={link} rel="prev">← Newer</Link> : <span className={cn(link, "pointer-events-none opacity-40")} aria-disabled="true">← Newer</span>}
          <span className="text-sm tabular-nums text-charcoal-soft">Page {page} of {pages}</span>
          {page < pages ? <Link href={qs(page + 1)} className={link} rel="next">Older →</Link> : <span className={cn(link, "pointer-events-none opacity-40")} aria-disabled="true">Older →</span>}
        </div>
      )}
    </nav>
  );
}

/** A required "why" box for corrections. What she types is kept with the change history. */
export function ReasonField({ label = "Why are you changing this?", hint = "A few words. Kept with the change history.", name = "reason" }: { label?: string; hint?: string; name?: string }) {
  return (
    <label className="block text-sm font-medium">{label}
      <input name={name} required minLength={2} maxLength={500} className="mt-1 block h-12 w-full rounded-2xl border border-taupe-soft bg-paper px-3 font-normal" placeholder="For example: typed the wrong price" />
      <span className="mt-1 block text-xs font-normal text-taupe-deep">{hint}</span>
    </label>
  );
}

const KINDS: PeriodKind[] = ["today", "week", "month", "year", "all"];
export function PeriodSwitcher({ base, kind, from, to, extra = {} }: { base: string; kind: PeriodKind; from: string; to: string; extra?: Record<string, string> }) {
  const qs = (o: Record<string, string>) => `${base}?${new URLSearchParams({ ...extra, ...o }).toString()}`;
  return (
    <div className="mb-4">
      <nav aria-label="Time period" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1">
        {KINDS.map((k) => (
          <Link key={k} href={qs({ period: k })} aria-current={kind === k ? "true" : undefined}
            className={cn("flex h-11 shrink-0 items-center rounded-full border px-4 text-sm transition", kind === k ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper hover:border-taupe")}>
            {PERIOD_LABELS[k]}
          </Link>
        ))}
      </nav>
      <details className="mt-2" open={kind === "custom"}>
        <summary className="cursor-pointer text-sm text-charcoal-soft underline-offset-2 hover:underline">{kind === "custom" ? "Custom dates" : "Pick my own dates"}</summary>
        <form method="get" action={base} className="mt-2 flex flex-wrap items-end gap-2">
          {Object.entries(extra).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
          <input type="hidden" name="period" value="custom" />
          <label className="text-sm">From<input type="date" name="from" defaultValue={from} required className="mt-1 block h-11 rounded-2xl border border-taupe-soft bg-paper px-3" /></label>
          <label className="text-sm">To<input type="date" name="to" defaultValue={to} required className="mt-1 block h-11 rounded-2xl border border-taupe-soft bg-paper px-3" /></label>
          <button type="submit" className="h-11 rounded-full bg-charcoal px-5 text-sm font-medium text-ivory">Show</button>
        </form>
      </details>
    </div>
  );
}

const LINKS = [
  { href: "/money", label: "Overview" }, { href: "/money/reports", label: "Reports" }, { href: "/money/expenses", label: "Expenses" }, { href: "/money/payouts", label: "Payouts" },
  { href: "/money/owner", label: "My money in & out" }, { href: "/money/bank", label: "Bank" }, { href: "/money/exceptions", label: "Review list" }, { href: "/money/adjustments", label: "Tips & adjustments" },
  { href: "/money/writeoffs", label: "Written off" }, { href: "/money/tax", label: "Sales tax" }, { href: "/money/audit", label: "Change history" }, { href: "/money/method", label: "Method" },
];
export function MoneyNav({ current }: { current: string }) {
  return (
    <nav aria-label="Money sections" className="-mx-4 mb-5 flex gap-1 overflow-x-auto border-b border-taupe-soft px-4">
      {LINKS.map((l) => (
        <Link key={l.href} href={l.href} aria-current={current === l.href ? "page" : undefined}
          className={cn("flex h-11 shrink-0 items-center border-b-2 px-3 text-sm", current === l.href ? "border-charcoal font-semibold text-charcoal" : "border-transparent text-charcoal-soft hover:text-charcoal")}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}

/** A line in a statement: label on the left, amount on the right. */
export function Line({ label, children, strong, sub, indent }: { label: React.ReactNode; children: React.ReactNode; strong?: boolean; sub?: React.ReactNode; indent?: boolean }) {
  return (
    <div className={cn("flex items-baseline justify-between gap-4 py-2", strong && "border-t border-taupe-soft font-semibold", indent && "pl-4 text-charcoal-soft")}>
      <div className="min-w-0">{label}{sub && <div className="text-xs font-normal text-taupe-deep">{sub}</div>}</div>
      <div className="shrink-0 tabular-nums">{children}</div>
    </div>
  );
}
