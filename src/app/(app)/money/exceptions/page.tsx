import Link from "next/link";
import { can, requireFin } from "@/lib/auth";
import { cn } from "@/lib/cn";
import { ADJUSTMENT_KINDS } from "@/server/core";
import { Badge, EmptyState, Field, Input, Money, Notice, PageHeader, Select } from "@/components/ui";
import { EXCEPTION_SOURCES, EXPENSE_CATEGORIES, listExceptionsPage } from "@/server/accounting";
import { resolveExceptionAction } from "../actions";
import { ActionForm, Submit } from "../_ui/action-form";
import { MoneyNav, Pager } from "../_ui/bits";
import { fmtMomentTime } from "../_ui/format";

export const metadata = { title: "Review list" };

const TABS = [["open", "Waiting"], ["resolved", "Sorted out"], ["dismissed", "Dismissed"], ["all", "Everything"]] as const;

/** The original row exactly as it came in, as a small two-column table. Values are shown as text, never run as code. */
function RawRow({ raw }: { raw: unknown }) {
  if (raw === null || raw === undefined) return <p className="text-sm text-charcoal-soft">No source row was kept for this one.</p>;
  const entries = typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw as Record<string, unknown>) : [["value", raw] as [string, unknown]];
  return (
    <div className="overflow-x-auto rounded-xl border border-taupe-soft">
      <table className="w-full text-sm"><caption className="sr-only">The source row</caption><tbody>
        {entries.map(([k, v]) => (
          <tr key={k} className="border-t border-taupe-soft/60 first:border-t-0"><th scope="row" className="w-2/5 bg-ivory-deep px-2 py-1 text-left font-medium text-charcoal-soft">{k}</th>
            <td className="break-all px-2 py-1">{v === null || v === undefined || v === "" ? <span className="text-taupe-deep">blank</span> : typeof v === "object" ? JSON.stringify(v) : String(v)}</td></tr>))}
      </tbody></table>
    </div>
  );
}

export default async function ExceptionsPage({ searchParams }: { searchParams?: Promise<{ show?: string; source?: string; q?: string; page?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const show = TABS.some((t) => t[0] === sp.show) ? (sp.show as string) : "open";
  const list = await ctx.db((tx) => listExceptionsPage(tx, { status: show, source: sp.source, q: sp.q, page: sp.page }));
  const write = can(ctx, "finance");
  const href = (o: Record<string, string | undefined>) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries({ show, source: sp.source, q: sp.q, ...o })) if (v && !(k === "show" && v === "open")) u.set(k, v); const q = u.toString(); return `/money/exceptions${q ? `?${q}` : ""}`; };
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Review list" subtitle={list.open ? `${list.open.toLocaleString("en-US")} waiting for you` : "Nothing waiting"} back="/money" />
      <MoneyNav current="/money/exceptions" />
      <div className="mb-4"><Notice tone="blush">When a file or a sale has something the app can&apos;t place for sure, it lands here instead of being guessed or dropped. Nothing on this list is in any total until you decide what it is.</Notice></div>
      <nav aria-label="Which review items" className="-mx-4 mb-3 flex gap-2 overflow-x-auto px-4 pb-1">
        {TABS.map(([k, label]) => <Link key={k} href={href({ show: k, page: undefined })} aria-current={show === k ? "true" : undefined}
          className={cn("flex h-11 shrink-0 items-center rounded-full border px-4 text-sm", show === k ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{label}{k === "open" && list.open ? ` (${list.open.toLocaleString("en-US")})` : ""}</Link>)}
      </nav>
      <form method="get" role="search" className="mb-4 flex flex-wrap items-end gap-2 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3">
        {show !== "open" && <input type="hidden" name="show" value={show} />}
        <label className="min-w-40 flex-1 text-sm">Search<Input name="q" defaultValue={sp.q ?? ""} placeholder="Words, order number or reference" className="mt-1" /></label>
        <label className="min-w-36 flex-1 text-sm">Came from<Select name="source" defaultValue={sp.source ?? ""} className="mt-1"><option value="">Anywhere</option>{Object.entries(EXCEPTION_SOURCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></label>
        <button type="submit" className="h-12 rounded-full bg-charcoal px-5 font-medium text-ivory">Show</button>
        {(sp.q || sp.source) && <Link href={href({ q: undefined, source: undefined, page: undefined })} className="flex h-12 items-center px-2 text-sm underline">Clear</Link>}
      </form>

      {list.rows.length === 0 ? (
        show === "open" && !sp.q && !sp.source
          ? <EmptyState title="Nothing needs a look" body="Anything the app can't place for sure will wait here for you. Right now every transaction is accounted for." />
          : <EmptyState title="Nothing here" body="No review items match. Try another tab or clear the search." />
      ) : (
        <ul className="space-y-3">
          {list.rows.map((e) => (
            <li key={e.id} className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3 shadow-[var(--shadow-soft)]">
              <div className="flex items-start justify-between gap-3">
                <p className="min-w-0 font-medium">{e.summary}</p>
                {e.amount_cents !== null && <span className="shrink-0 font-medium tabular-nums">{e.amount_cents < 0 ? "-" : ""}<Money cents={Math.abs(e.amount_cents)} /></span>}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-charcoal-soft">
                <Badge tone={e.status === "open" ? "amber" : e.status === "resolved" ? "sage" : "neutral"}>{e.status === "open" ? "Waiting" : e.status === "resolved" ? "Sorted out" : "Dismissed"}</Badge>
                <span>{e.sourceLabel}</span><span>{e.kind.replace(/_/g, " ")}</span><span>found {fmtMomentTime(e.created_at)}</span>{e.external_ref && <span>ref {e.external_ref}</span>}
              </div>
              <p className="mt-2 text-sm">{e.explanation}</p>
              {e.sale_id && <p className="mt-1 text-sm"><Link className="underline" href={`/sales/${e.sale_id}`}>Open the sale</Link></p>}
              {e.status !== "open" && e.resolution && <p className="mt-2 rounded-xl bg-ivory-deep px-2 py-1 text-sm"><span className="text-charcoal-soft">What was decided{e.resolved_at ? ` on ${fmtMomentTime(e.resolved_at)}` : ""}: </span>{e.resolution}</p>}
              <details className="mt-2"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">See the original row</summary><RawRow raw={e.raw} /></details>

              {write && e.status === "open" && (
                <div className="mt-2 space-y-2 border-t border-taupe-soft/60 pt-2">
                  {e.kind === "probable_duplicate" && (
                    <ActionForm action={resolveExceptionAction.bind(null, e.id)}><Submit name="intent" value="add_bank_line" variant="secondary" className="w-full">It&apos;s a separate transaction. Add it</Submit></ActionForm>
                  )}
                  <details><summary className="flex min-h-11 cursor-pointer items-center font-medium">Record it as a tip or adjustment</summary>
                    <ActionForm action={resolveExceptionAction.bind(null, e.id)} className="space-y-2 pb-2">
                      <Field label="What is it?"><Select name="kind" defaultValue={/tip/.test(e.kind) ? "tip" : /carrier/.test(e.kind) ? "carrier_adjustment" : /ship/.test(e.kind) ? "shipping_adjustment" : /fee/.test(e.kind) ? "fee_adjustment" : "other"}>{ADJUSTMENT_KINDS.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}</Select></Field>
                      <div className="grid grid-cols-2 gap-2">
                        <Field label="Amount" hint="A minus sign means money was taken from you"><Input name="amount" inputMode="decimal" defaultValue={e.amount_cents === null ? "" : `${e.amount_cents < 0 ? "-" : ""}${Math.floor(Math.abs(e.amount_cents) / 100)}.${String(Math.abs(e.amount_cents) % 100).padStart(2, "0")}`} required /></Field>
                        <Field label="Date" hint="Blank uses the date on the row"><Input type="date" name="happened_on" /></Field>
                      </div>
                      <Field label="Note" hint="Optional"><Input name="note" maxLength={300} /></Field>
                      <Submit name="intent" value="adjustment" variant="secondary" className="w-full">Record and close</Submit>
                    </ActionForm></details>
                  <details><summary className="flex min-h-11 cursor-pointer items-center font-medium">It belongs to a sale</summary>
                    <ActionForm action={resolveExceptionAction.bind(null, e.id)} className="space-y-2 pb-2">
                      <Field label="Item number or order number of the sale" hint="You'll be taken to that sale to make the fix there (a refund, a corrected fee)."><Input name="sale_ref" required placeholder="ITM-000123 or the order number" /></Field>
                      <Field label="Note" hint="What you did or will do about it"><Input name="note" maxLength={300} required /></Field>
                      <Submit name="intent" value="link_sale" variant="secondary" className="w-full">Link to that sale and close</Submit>
                    </ActionForm></details>
                  <details><summary className="flex min-h-11 cursor-pointer items-center font-medium">It was a business expense</summary>
                    <ActionForm action={resolveExceptionAction.bind(null, e.id)} className="space-y-2 pb-2">
                      <div className="grid grid-cols-2 gap-2">
                        <Field label="Kind"><Select name="category" defaultValue="other">{EXPENSE_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</Select></Field>
                        <Field label="Amount"><Input name="amount" inputMode="decimal" defaultValue={e.amount_cents === null ? "" : `${Math.floor(Math.abs(e.amount_cents) / 100)}.${String(Math.abs(e.amount_cents) % 100).padStart(2, "0")}`} required /></Field>
                      </div>
                      <Field label="Date paid" hint="Blank uses the date on the row"><Input type="date" name="spent_on" /></Field>
                      <Submit name="intent" value="expense" variant="secondary" className="w-full">Record as an expense and close</Submit>
                    </ActionForm></details>
                  <details><summary className="flex min-h-11 cursor-pointer items-center font-medium">Dismiss it</summary>
                    <ActionForm action={resolveExceptionAction.bind(null, e.id)} className="space-y-2 pb-2">
                      <Field label="Why doesn't this need to be recorded?" hint="Required. Kept with the record so the decision can be checked later."><Input name="reason" required minLength={2} maxLength={500} placeholder="For example: same line as the one already imported" /></Field>
                      <Submit name="intent" value="dismiss" variant="ghost" className="w-full">Dismiss</Submit>
                    </ActionForm></details>
                </div>
              )}
              {write && e.status !== "open" && (
                <ActionForm action={resolveExceptionAction.bind(null, e.id)} className="mt-1"><Submit name="intent" value="reopen" variant="ghost" size="sm" confirm="Put this back in the waiting list? Anything it already created stays as it is.">Put back in the waiting list</Submit></ActionForm>
              )}
            </li>
          ))}
        </ul>
      )}
      <Pager base="/money/exceptions" page={list.page} pages={list.pages} total={list.total} pageSize={list.pageSize} noun="item" params={{ show: show === "open" ? null : show, source: sp.source, q: sp.q }} />
      {/* a file download from a route handler, so a plain link is correct here */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <p className="mt-4 text-center text-sm"><a className="underline" href="/api/money/export/review_list">Download the whole review list (CSV)</a></p>
    </div>
  );
}
