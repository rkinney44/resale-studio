import { can, requireFin } from "@/lib/auth";
import { Card, CardTitle, LinkButton, Notice, PageHeader } from "@/components/ui";
import { bankAccounts, unreconciledCount } from "@/server/accounting";
import { BankImport } from "../_ui/bank-import";
import Link from "next/link";
import { MoneyNav, Pager } from "../_ui/bits";
import { fmtMomentTime } from "../_ui/format";

export const metadata = { title: "Bank" };

export default async function BankPage({ searchParams }: { searchParams?: Promise<{ page?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const PAGE = 15, page = Math.max(1, Math.trunc(Number(sp.page ?? 1)) || 1);
  const { accounts, open, batches, total, batchTotal, dupes } = await ctx.db(async (tx) => ({
    batchTotal: (await tx`select count(*)::int as n from import_batches where kind = 'bank_csv'`)[0].n as number,
    dupes: (await tx`select count(*)::int as n from finance_exceptions where status = 'open' and source in ('bank_import','bank_match')`)[0].n as number,
    accounts: await bankAccounts(tx), open: await unreconciledCount(tx),
    total: (await tx`select count(*)::int as n from bank_transactions`)[0].n as number,
    batches: await tx`select id, filename, created_at, rows_total, rows_imported, rows_skipped_duplicate, rows_failed, mapping ->> 'account' as account from import_batches where kind = 'bank_csv' order by created_at desc, id limit ${PAGE} offset ${(page - 1) * PAGE}`,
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
      {dupes > 0 && <div className="mb-4"><Notice tone="amber" title={`${dupes} bank ${dupes === 1 ? "line is" : "lines are"} waiting for a decision`}>{dupes === 1 ? "It looks" : "They look"} like repeats of lines you already have, so {dupes === 1 ? "it was" : "they were"} held back. <Link className="font-medium underline" href="/money/exceptions?source=bank_import">Open the review list</Link></Notice></div>}
      {write ? <BankImport accounts={accounts} /> : <Notice tone="blush">Only the owner can import bank files.</Notice>}
      {batchTotal > 0 && (
        <Card className="mt-4"><CardTitle>Imports</CardTitle>
          <ul className="mt-2 divide-y divide-taupe-soft/60 text-sm">{batches.map((b) => (
            <li key={b.id} className="py-2"><div className="font-medium">{b.filename ?? "File"}{b.account ? ` · ${b.account}` : ""}</div>
              <div className="text-charcoal-soft">{fmtMomentTime(b.created_at)} · {b.rows_imported} added, {b.rows_skipped_duplicate} already had, {b.rows_failed} couldn&apos;t be read</div></li>))}</ul>
          <Pager base="/money/bank" page={page} pages={Math.max(1, Math.ceil(batchTotal / PAGE))} total={batchTotal} pageSize={PAGE} noun="import" /></Card>
      )}
    </div>
  );
}
