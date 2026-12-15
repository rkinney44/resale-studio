import { can, requireFin } from "@/lib/auth";
import { Badge, EmptyState, Field, LinkButton, Money, Notice, PageHeader, SectionTitle, Select } from "@/components/ui";
import { EXPENSE_CATEGORIES, channelOptions, matchedTransactions, unmatchedTransactions, unreconciledCount } from "@/server/accounting";
import { purchaseOptions } from "@/server/purchases";
import { matchBankAction } from "../../actions";
import { ActionForm, Submit } from "../../_ui/action-form";
import { MoneyNav } from "../../_ui/bits";
import { fmtDay } from "../../_ui/format";

export const metadata = { title: "Match bank lines" };

const KIND: Record<string, string> = { purchase_lot: "Purchase", expense: "Expense", payout: "Payout", owner_equity: "My own money", refund: "Refund", ignored: "Not business" };

export default async function MatchPage() {
  const ctx = await requireFin();
  const { open, txns, lots, channels, matched } = await ctx.db(async (tx) => ({
    open: await unreconciledCount(tx), txns: await unmatchedTransactions(tx, 40), lots: await purchaseOptions(tx), channels: await channelOptions(tx), matched: await matchedTransactions(tx, 30) }));
  const write = can(ctx, "finance");
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Match bank lines" subtitle={open ? `${open.toLocaleString()} still to go` : "All matched"} back="/money/bank" />
      <MoneyNav current="/money/bank" />
      {!write && <div className="mb-4"><Notice tone="blush">You can see these, but only the owner can match them.</Notice></div>}
      {txns.length === 0 ? (
        <EmptyState title="Nothing waiting" body="Every imported line has been accounted for. Import a newer file whenever you like." action={<LinkButton variant="secondary" href="/money/bank">Import a file</LinkButton>} />
      ) : (
        <ul className="space-y-3">
          {txns.map((t) => {
            const out = Number(t.amount_cents) < 0;
            return (
              <li key={t.id} className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3 shadow-[var(--shadow-soft)]">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 break-words font-medium">{t.description}</span>
                  <span className="shrink-0 font-medium tabular-nums">{out ? "out " : "in "}<Money cents={Math.abs(Number(t.amount_cents))} /></span>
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
                      <div className="space-y-2 pb-1">
                        {out && lots.length > 0 && <div className="flex items-end gap-2"><Field label="It paid for this purchase" className="min-w-0 flex-1"><Select name="lot_id" defaultValue=""><option value="">Choose a purchase…</option>{lots.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</Select></Field>
                          <Submit name="intent" value="purchase" variant="secondary" className="shrink-0">Match</Submit></div>}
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
      {open > txns.length && <p className="mt-3 text-center text-sm text-charcoal-soft">Showing {txns.length} of {open.toLocaleString()}. More appear as you match these.</p>}

      {matched.length > 0 && (
        <>
          <SectionTitle>Recently matched</SectionTitle>
          <ul className="space-y-2">{matched.map((m) => (
            <li key={m.id} className="flex items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <div className="min-w-0 flex-1"><div className="truncate">{m.description}</div><div className="text-sm text-charcoal-soft">{fmtDay(m.posted_on)} · {Number(m.amount_cents) < 0 ? "out " : "in "}<Money cents={Math.abs(Number(m.amount_cents))} /></div></div>
              <Badge tone={m.matched_kind === "ignored" ? "neutral" : "sage"}>{KIND[m.matched_kind] ?? m.matched_kind}</Badge>
              {write && <ActionForm action={matchBankAction.bind(null, m.id)}><Submit name="intent" value="undo" variant="ghost" size="sm">Undo</Submit></ActionForm>}
            </li>))}</ul>
        </>
      )}
    </div>
  );
}
