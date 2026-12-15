import Link from "next/link";
import { can, requireFin } from "@/lib/auth";
import { Badge, Card, CardTitle, EmptyState, Field, Input, Money, Notice, PageHeader, SectionTitle, Select } from "@/components/ui";
import { EXPENSE_CATEGORIES, categoryLabel, expensesByCategory, listExpensesPage, resolvePeriod } from "@/server/accounting";
import { dollars } from "@/server/accounting";
import { saveExpenseAction } from "../actions";
import { ActionForm, Submit } from "../_ui/action-form";
import { Line, MoneyNav, Pager } from "../_ui/bits";
import { fmtDay, today } from "../_ui/format";

export const metadata = { title: "Expenses" };

function Fields({ e }: { e?: { spent_on: string; category: string; amount_cents: number; vendor: string | null; note: string | null } }) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Amount"><Input name="amount" inputMode="decimal" placeholder="0.00" required defaultValue={e ? dollars(Number(e.amount_cents)) : ""} /></Field>
        <Field label="Date paid"><Input type="date" name="spent_on" required defaultValue={e?.spent_on ?? today()} /></Field>
      </div>
      <Field label="What was it for?"><Select name="category" defaultValue={e?.category ?? "packaging"}>{EXPENSE_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</Select></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Paid to" hint="Optional"><Input name="vendor" defaultValue={e?.vendor ?? ""} /></Field>
        <Field label="Note" hint="Optional"><Input name="note" defaultValue={e?.note ?? ""} /></Field>
      </div>
    </>
  );
}

export default async function ExpensesPage({ searchParams }: { searchParams?: Promise<{ q?: string; kind?: string; from?: string; to?: string; page?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const year = resolvePeriod({ period: "year" });
  const { list, cats } = await ctx.db(async (tx) => ({ list: await listExpensesPage(tx, { q: sp.q, category: sp.kind, from: sp.from, to: sp.to, page: sp.page }), cats: await expensesByCategory(tx, year.period) }));
  const rows = list.rows;
  const filtered = !!(sp.q || sp.kind || sp.from || sp.to);
  const write = can(ctx, "finance");
  const yearTotal = cats.reduce((a, c) => a + c.cents, 0);
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Expenses" subtitle="What it costs to run the business, apart from the inventory itself" />
      <MoneyNav current="/money/expenses" />
      <div className="mb-4"><Notice tone="blush">Inventory you buy to resell goes under <Link className="font-medium underline" href="/purchases">Purchases</Link>, not here. Shipping labels for a specific order go on that sale.</Notice></div>
      {write && (
        <Card>
          <CardTitle>Add an expense</CardTitle>
          <ActionForm action={saveExpenseAction.bind(null, null)} className="mt-2 space-y-3" resetOnSuccess><Fields /><Submit className="w-full">Add expense</Submit></ActionForm>
        </Card>
      )}
      {yearTotal > 0 && (
        <Card className="mt-4">
          <CardTitle>This year so far</CardTitle>
          {cats.filter((c) => c.cents > 0).map((c) => <Line key={c.key} label={c.label} sub={`${c.count} ${c.count === 1 ? "entry" : "entries"}`}><Money cents={c.cents} /></Line>)}
          <Line label="Total" strong><Money cents={yearTotal} /></Line>
        </Card>
      )}
      <SectionTitle>All expenses</SectionTitle>
      <form method="get" role="search" className="mb-3 grid grid-cols-2 gap-2 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3 sm:grid-cols-4">
        <Input name="q" defaultValue={sp.q ?? ""} placeholder="Search paid to or note" aria-label="Search expenses" className="col-span-2" />
        <label className="col-span-2 text-sm sm:col-span-1">Kind<Select name="kind" defaultValue={sp.kind ?? ""} className="mt-1"><option value="">Any kind</option>{EXPENSE_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</Select></label>
        <label className="text-sm">From<Input type="date" name="from" defaultValue={sp.from ?? ""} className="mt-1" /></label>
        <label className="text-sm">To<Input type="date" name="to" defaultValue={sp.to ?? ""} className="mt-1" /></label>
        <div className="col-span-2 flex items-end gap-2"><button type="submit" className="h-12 flex-1 rounded-full bg-charcoal px-5 font-medium text-ivory">Show</button>{filtered && <Link href="/money/expenses" className="flex h-12 items-center px-3 text-sm underline">Clear</Link>}</div>
      </form>
      {list.total > 0 && <p className="mb-2 text-sm text-charcoal-soft">{list.total.toLocaleString("en-US")} {list.total === 1 ? "expense" : "expenses"}{filtered ? " match" : ""}, <Money cents={list.totalCents} /> in total.</p>}
      {rows.length === 0 ? (filtered ? <EmptyState title="No expenses match" body="Try a different search or clear the filters." /> : <EmptyState title="No expenses yet" body="Add things like mailers, tape, subscriptions and storage as you pay for them. They come off your profit in the reports." />) : (
        <ul className="space-y-2">{rows.map((e) => (
          <li key={e.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
            <div className="flex items-baseline justify-between gap-3"><span className="min-w-0 truncate font-medium">{e.vendor ?? categoryLabel(e.category)}</span><Money cents={e.amount_cents} className="shrink-0 font-medium" /></div>
            <div className="flex flex-wrap items-center gap-2 text-sm text-charcoal-soft"><span>{fmtDay(e.spent_on)}</span><Badge>{categoryLabel(e.category)}</Badge>{e.note && <span className="truncate">{e.note}</span>}</div>
            {write && (
              <details className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Edit or delete</summary>
                <ActionForm action={saveExpenseAction.bind(null, e.id)} className="space-y-3 pb-1"><Fields e={e} />
                  <div className="flex gap-2"><Submit name="intent" value="save" variant="secondary" className="flex-1">Save changes</Submit><Submit name="intent" value="delete" variant="ghost" confirm="Delete this expense?">Delete</Submit></div>
                </ActionForm></details>
            )}
          </li>))}</ul>
      )}
      <Pager base="/money/expenses" page={list.page} pages={list.pages} total={list.total} pageSize={list.pageSize} noun="expense" params={{ q: sp.q, kind: sp.kind, from: sp.from, to: sp.to }} />
    </div>
  );
}
