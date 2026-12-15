import Link from "next/link";
import { requireFin } from "@/lib/auth";
import { cn } from "@/lib/cn";
import { EmptyState, PageHeader } from "@/components/ui";
import { AUDIT_ENTITIES, countAudit, listAudit } from "@/server/accounting";
import { MoneyNav } from "../_ui/bits";
import { fmtMomentTime } from "../_ui/format";

export const metadata = { title: "Change history" };
const PAGE = 100;

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ what?: string; before?: string; only?: string }> }) {
  const ctx = await requireFin();
  const sp = await searchParams;
  const entity = AUDIT_ENTITIES.find((e) => e.key === sp.what)?.key ?? null;
  const before = sp.before && /^\d+$/.test(sp.before) ? Number(sp.before) : null;
  const correctionsOnly = sp.only === "corrections";
  const { rows, total } = await ctx.db(async (tx) => ({ rows: await listAudit(tx, { entity, beforeId: before, limit: PAGE, correctionsOnly }), total: await countAudit(tx, { entity, correctionsOnly }) }));
  const link = (o: Record<string, string>) => { const q = new URLSearchParams({ ...(correctionsOnly ? { only: "corrections" } : {}), ...o }).toString(); return `/money/audit${q ? `?${q}` : ""}`; };
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Change history" subtitle="Every change to money records: who, when, and what it was before and after" />
      <MoneyNav current="/money/audit" />
      <nav aria-label="Filter by kind of record" className="-mx-4 mb-4 flex gap-2 overflow-x-auto px-4 pb-1">
        <Link href={link({})} aria-current={!entity ? "true" : undefined} className={cn("flex h-11 shrink-0 items-center rounded-full border px-4 text-sm", !entity ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>Everything</Link>
        {AUDIT_ENTITIES.map((e) => <Link key={e.key} href={link({ what: e.key })} aria-current={entity === e.key ? "true" : undefined}
          className={cn("flex h-11 shrink-0 items-center rounded-full border px-4 text-sm", entity === e.key ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{e.label}</Link>)}
      </nav>
      <p className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm text-charcoal-soft">
        <span>{total.toLocaleString("en-US")} {total === 1 ? "change" : "changes"}{correctionsOnly ? " made as corrections, each with a reason" : ""}{before ? ", continuing from older ones" : ""}</span>
        <Link className="underline" href={correctionsOnly ? `/money/audit${entity ? `?what=${entity}` : ""}` : `/money/audit?only=corrections${entity ? `&what=${entity}` : ""}`}>{correctionsOnly ? "Show every change" : "Show only corrections with a reason"}</Link>
      </p>
      {rows.length === 0 ? <EmptyState title="No changes recorded here" body={before ? "That's the beginning of the history." : "Changes show up here automatically as money records are added or edited. This list can't be edited."} /> : (
        <ol className="space-y-2">
          {rows.map((r) => (
            <li key={r.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3"><span className="font-medium">{r.title}</span><time className="text-sm text-charcoal-soft" dateTime={new Date(r.at).toISOString()}>{fmtMomentTime(r.at)}</time></div>
              <div className="text-sm text-charcoal-soft">By {r.who}</div>
              {r.reason && <div className="mt-1 rounded-xl bg-ivory-deep px-2 py-1 text-sm"><span className="text-charcoal-soft">Reason given: </span>{r.reason}</div>}
              {r.changes.length > 0 && (
                <ul className="mt-1.5 space-y-0.5 text-sm">
                  {r.changes.map((c, i) => (
                    <li key={i}><span className="text-charcoal-soft">{c.field}: </span>
                      {c.before !== "" && c.after !== "" ? <><span className="line-through decoration-taupe">{c.before}</span><span aria-hidden> → </span><span className="sr-only"> changed to </span><span className="font-medium">{c.after}</span></>
                        : c.after !== "" ? <span className="font-medium">{c.after}</span> : <span>was {c.before}</span>}
                    </li>))}
                </ul>
              )}
              {r.changes.length === 0 && r.title.startsWith("Changed") && <div className="mt-1 text-sm text-charcoal-soft">Saved with no visible change.</div>}
            </li>
          ))}
        </ol>
      )}
      {rows.length === PAGE && <div className="mt-4 text-center"><Link className="inline-flex h-12 items-center rounded-full border border-taupe-soft bg-paper px-5 font-medium" href={link({ ...(entity ? { what: entity } : {}), before: String(rows[rows.length - 1].id) })}>Older changes</Link></div>}
      {/* a file download from a route handler, so a plain link is correct here */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <p className="mt-4 text-center text-sm"><a className="underline" href="/api/money/export/audit">Download the change history (CSV)</a></p>
    </div>
  );
}
