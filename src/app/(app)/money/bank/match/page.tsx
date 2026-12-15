import Link from "next/link";
import { can, requireFin } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { Badge, EmptyState, Field, Input, LinkButton, Money, Notice, PageHeader, SectionTitle, Select } from "@/components/ui";
import { EXPENSE_CATEGORIES, bankAccounts, channelOptions, matchChoices, matchedTransactionsPage, unmatchedTransactionsPage } from "@/server/accounting";
import { matchBankAction, splitBankAction } from "../../actions";
import { ActionForm, Submit } from "../../_ui/action-form";
import { MoneyNav, Pager } from "../../_ui/bits";
import { fmtDay } from "../../_ui/format";

export const metadata = { title: "Match bank lines" };

const KIND: Record<string, string> = { purchase_lot: "Purchase", expense: "Expense", payout: "Payout", owner_equity: "My own money", refund: "Refund to a buyer", sales_tax_remittance: "Sales tax sent in", ignored: "Not business" };

export default async function MatchPage({ searchParams }: { searchParams?: Promise<{ page?: string; done?: string; q?: string; account?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const { open, channels, matched, accounts, choices } = await ctx.db(async (tx) => {
    const open = await unmatchedTransactionsPage(tx, { page: sp.page, q: sp.q, account: sp.account, pageSize: 20 });
    const choices: Record<string, Awaited<ReturnType<typeof matchChoices>>> = {};
    for (const t of open.rows) choices[t.id] = await matchChoices(tx, { posted_on: t.posted_on, amount_cents: Number(t.amount_cents) });
    return { open, choices, channels: await channelOptions(tx), matched: await matchedTransactionsPage(tx, { page: sp.done, pageSize: 20 }), accounts: await bankAccounts(tx) };
  });
  const txns = open.rows;
  const write = can(ctx, "finance");
  const filtered = !!(sp.q || sp.account);
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Match bank lines" subtitle={open.total ? `${open.total.toLocaleString("en-US")} still to go${filtered ? " that match" : ""}` : filtered ? "Nothing matches" : "All matched"} back="/money/bank" />
      <MoneyNav current="/money/bank" />
      {!write && <div className="mb-4"><Notice tone="blush">You can see these, but only the owner can match them.</Notice></div>}
      <form method="get" role="search" className="mb-4 flex flex-wrap items-end gap-2 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3">
        <label className="min-w-40 flex-1 text-sm">Search<Input name="q" defaultValue={sp.q ?? ""} placeholder="Words from the bank line" className="mt-1" /></label>
        {accounts.length > 1 && <label className="min-w-32 flex-1 text-sm">Account<Select name="account" defaultValue={sp.account ?? ""} className="mt-1"><option value="">Every account</option>{accounts.map((a) => <option key={a} value={a}>{a}</option>)}</Select></label>}
        <button type="submit" className="h-12 rounded-full bg-charcoal px-5 font-medium text-ivory">Show</button>{filtered && <Link href="/money/bank/match" className="flex h-12 items-center px-2 text-sm underline">Clear</Link>}
      </form>
      {txns.length === 0 ? (
        filtered ? <EmptyState title="No bank lines match" body="Try other words or clear the search." />
          : <EmptyState title="Nothing waiting" body="Every imported line has been accounted for. Import a newer file whenever you like." action={<LinkButton variant="secondary" href="/money/bank">Import a file</LinkButton>} />
      ) : (
        <ul className="space-y-3">
          {txns.map((t) => {
            const amt = Number(t.amount_cents), out = amt < 0;
            const pick = choices[t.id] ?? [];
            return (
              <li key={t.id} className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3 shadow-[var(--shadow-soft)]">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 break-words font-medium">{t.description}</span>
                  <span className="shrink-0 font-medium tabular-nums">{out ? "out " : "in "}<Money cents={Math.abs(amt)} /></span>
                </div>
                <div className="text-sm text-charcoal-soft">{fmtDay(t.posted_on)} · {t.account}</div>
                {write && (
                  <ActionForm action={matchBankAction.bind(null, t.id)} className="mt-2">
                    {t.suggestions.length > 0 && (
                      <div className="mb-2 space-y-2">
                        <p className="text-sm text-charcoal-soft">Looks like (same amount, {t.suggestions[0].daysApart === 0 ? "same day" : "within a few days"}):</p>
                        {t.suggestions.map((s) => <Submit key={`${s.kind}:${s.id}`} name="intent" value={`match:${s.kind}:${s.id}`} variant="blush" className="h-auto min-h-12 w-full justify-start whitespace-normal py-2 text-left">Yes: {s.label}</Submit>)}
                      </div>
                    )}
                    <div className="grid gap-2 sm:grid-cols-2">
                      {out && <div className="flex gap-2"><label className="sr-only" htmlFor={`cat-${t.id}`}>Expense type</label>
                        <Select id={`cat-${t.id}`} name="category" defaultValue="other" className="min-w-0 flex-1">{EXPENSE_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</Select>
                        <Submit name="intent" value="expense" variant="secondary" className="shrink-0">Expense</Submit></div>}
                      {!out && <div className="flex gap-2"><label className="sr-only" htmlFor={`ch-${t.id}`}>Paid by</label>
                        <Select id={`ch-${t.id}`} name="channel_id" defaultValue="" className="min-w-0 flex-1"><option value="">From (not sure)</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
                        <Submit name="intent" value="payout" variant="secondary" className="shrink-0">Payout</Submit></div>}
                      <Submit name="intent" value="owner" variant="secondary">{out ? "I took this out for myself" : "My own money going in"}</Submit>
                    </div>
                    <details className="mt-1">
                      <summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">More choices</summary>
                      <div className="space-y-3 pb-1">
                        {pick.length > 0 && (
                          <div className="rounded-2xl border border-taupe-soft p-3">
                            <Field label={out ? "It paid for something already recorded" : "It is a payout already recorded"} hint="A purchase, expense, refund to a buyer, or sales tax payment. Each record can be matched to one bank line.">
                              <Select name="record" defaultValue=""><option value="">Choose…</option>{pick.map((c) => <option key={`${c.kind}:${c.id}`} value={`${c.kind}:${c.id}`}>{c.label} · {c.cents === null ? "amount unknown" : fmtCents(c.cents)}</option>)}</Select></Field>
                            <Field label="If the amounts are different, why?" hint="Only needed when the bank amount isn't the same as the record. Kept with the match." className="mt-2"><Input name="reason" maxLength={300} placeholder="For example: paid the rest in cash" /></Field>
                            <Submit name="intent" value="record" variant="secondary" className="mt-2 w-full">Match to that record</Submit>
                          </div>
                        )}
                        {out && <Submit name="intent" value="tax" variant="secondary" className="w-full">Sales tax I sent in</Submit>}
                        <Submit name="intent" value="ignore" variant="ghost">Not business. Ignore this line</Submit>
                      </div>
                    </details>
                  </ActionForm>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Pager base="/money/bank/match" page={open.page} pages={open.pages} total={open.total} pageSize={open.pageSize} noun="bank line" params={{ q: sp.q, account: sp.account, done: sp.done }} />

      {write && txns.length > 1 && (
        <>
          <SectionTitle>One record paid in several pieces</SectionTitle>
          <div className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3">
            <p className="text-sm text-charcoal-soft">Tick every bank line that went toward the same purchase, expense or payout, then choose the record. The lines have to add up to it exactly.</p>
            <ActionForm action={splitBankAction} className="mt-2 space-y-2">
              <ul className="space-y-1">{txns.map((t) => (
                <li key={t.id}><label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl border border-taupe-soft px-3 py-1.5"><input type="checkbox" name="line" value={t.id} className="h-5 w-5 accent-[#33302d]" />
                  <span className="min-w-0 flex-1 truncate">{t.description}</span><span className="shrink-0 text-sm tabular-nums">{fmtDay(t.posted_on)} · {Number(t.amount_cents) < 0 ? "out " : "in "}{fmtCents(Math.abs(Number(t.amount_cents)))}</span></label></li>))}</ul>
              <Field label="The record they add up to"><Select name="record" defaultValue="" required><option value="">Choose…</option>
                {[...new Map(Object.values(choices).flat().map((c) => [`${c.kind}:${c.id}`, c])).values()].map((c) => <option key={`${c.kind}:${c.id}`} value={`${c.kind}:${c.id}`}>{c.label} · {c.cents === null ? "amount unknown" : fmtCents(c.cents)}</option>)}</Select></Field>
              <Submit variant="secondary" className="w-full">Split across the ticked lines</Submit>
            </ActionForm>
          </div>
        </>
      )}

      {matched.total > 0 && (
        <>
          <SectionTitle>Recently matched</SectionTitle>
          <ul className="space-y-2">{matched.rows.map((m) => (
            <li key={m.id} className="flex items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <div className="min-w-0 flex-1"><div className="truncate">{m.description}</div><div className="text-sm text-charcoal-soft">{fmtDay(m.posted_on)} · {Number(m.amount_cents) < 0 ? "out " : "in "}<Money cents={Math.abs(Number(m.amount_cents))} />{m.match_reason ? ` · ${m.match_reason}` : ""}</div></div>
              <Badge tone={m.matched_kind === "ignored" ? "neutral" : "sage"}>{KIND[m.matched_kind] ?? m.matched_kind}{m.match_split ? " (split)" : ""}</Badge>
              {write && <ActionForm action={matchBankAction.bind(null, m.id)}><Submit name="intent" value="undo" variant="ghost" size="sm" confirm={m.match_split ? "This line is part of a split. Undoing it undoes the whole split. Continue?" : undefined}>Undo</Submit></ActionForm>}
            </li>))}</ul>
          <Pager base="/money/bank/match" page={matched.page} pages={matched.pages} total={matched.total} pageSize={matched.pageSize} noun="matched line" name="done" params={{ q: sp.q, account: sp.account, page: sp.page }} />
        </>
      )}
    </div>
  );
}
