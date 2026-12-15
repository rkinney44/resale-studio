import Link from "next/link";
import { Badge, Notice } from "@/components/ui";
import { cn } from "@/lib/cn";
import { PERIOD_LABELS, REPORT_LABEL, type PeriodKind } from "@/server/accounting";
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

export function Provisional({ reasons }: { reasons: string[] }) {
  if (!reasons.length) return null;
  return (
    <Notice tone="amber" title="These numbers are provisional">
      <p>They&apos;re a fair picture of what&apos;s been recorded so far, and they&apos;ll firm up as the gaps are filled in:</p>
      <ul className="mt-1 list-disc pl-5">{reasons.map((r) => <li key={r}>{r}</li>)}</ul>
      <p className="mt-1"><Link href="/purchases/costs" className="font-medium underline">Sort out missing costs</Link></p>
    </Notice>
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
  { href: "/money/owner", label: "My money in & out" }, { href: "/money/bank", label: "Bank" }, { href: "/money/audit", label: "Change history" }, { href: "/money/method", label: "Method" },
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
