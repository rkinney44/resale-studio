import { can, requireFin } from "@/lib/auth";
import { Card, CardTitle, LinkButton, Notice, PageHeader } from "@/components/ui";
import { bankAccounts, unreconciledCount } from "@/server/accounting";
import { BankImport } from "../_ui/bank-import";
import { MoneyNav } from "../_ui/bits";
import { fmtMomentTime } from "../_ui/format";

export const metadata = { title: "Bank" };

export default async function BankPage() {
  const ctx = await requireFin();
  const { accounts, open, batches, total } = await ctx.db(async (tx) => ({
    accounts: await bankAccounts(tx), open: await unreconciledCount(tx),
    total: (await tx`select count(*)::int as n from bank_transactions`)[0].n as number,
    batches: await tx`select id, filename, created_at, rows_total, rows_imported, rows_skipped_duplicate, rows_failed, mapping ->> 'account' as account from import_batches where kind = 'bank_csv' order by created_at desc limit 10`,
  }));
  const write = can(ctx, "finance");
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Bank and card" subtitle="Check your records against what the bank says" />
      <MoneyNav current="/money/bank" />
      <Card className="mb-4">
        <CardTitle>Lines waiting to be matched</CardTitle>
        <p className="mt-1 font-display text-3xl tabular-nums">{open.toLocaleString()}</p>
        <p className="text-sm text-charcoal-soft">{total === 0 ? "No bank lines imported yet." : open === 0 ? `All ${total.toLocaleString()} imported lines are accounted for.` : `of ${total.toLocaleString()} imported. Say what each one is: a purchase, an expense, a payout, your own money, or not business.`}</p>
        {total > 0 && <div className="mt-3"><LinkButton href="/money/bank/match" variant={open ? "primary" : "secondary"}>{open ? "Match them" : "See matched lines"}</LinkButton></div>}
      </Card>
      {write ? <BankImport accounts={accounts} /> : <Notice tone="blush">Only the owner can import bank files.</Notice>}
      {batches.length > 0 && (
        <Card className="mt-4"><CardTitle>Recent imports</CardTitle>
          <ul className="mt-2 divide-y divide-taupe-soft/60 text-sm">{batches.map((b) => (
            <li key={b.id} className="py-2"><div className="font-medium">{b.filename ?? "File"}{b.account ? ` · ${b.account}` : ""}</div>
              <div className="text-charcoal-soft">{fmtMomentTime(b.created_at)} · {b.rows_imported} added, {b.rows_skipped_duplicate} already had, {b.rows_failed} couldn&apos;t be read</div></li>))}</ul></Card>
      )}
    </div>
  );
}
