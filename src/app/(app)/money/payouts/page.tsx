import Link from "next/link";
import { can, requireFin } from "@/lib/auth";
import { Badge, Card, CardTitle, EmptyState, Field, Input, Money, Notice, PageHeader, SectionTitle, Select } from "@/components/ui";
import { channelOptions, dollars, listPayoutsPage } from "@/server/accounting";
import { receivables } from "@/server/reports";
import { savePayoutAction } from "../actions";
import { ActionForm, Submit } from "../_ui/action-form";
import { Line, MoneyNav, Pager } from "../_ui/bits";
import { fmtDay, today } from "../_ui/format";

export const metadata = { title: "Payouts" };

type P = { paid_on: string; amount_cents: number; channel_id: string | null; external_ref: string | null; note: string | null };
function Fields({ p, channels }: { p?: P; channels: { id: string; name: string }[] }) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Amount that arrived"><Input name="amount" inputMode="decimal" placeholder="0.00" required defaultValue={p ? dollars(Number(p.amount_cents)) : ""} /></Field>
        <Field label="Date it arrived"><Input type="date" name="paid_on" required defaultValue={p?.paid_on ?? today()} /></Field>
      </div>
      <Field label="Who paid it?"><Select name="channel_id" defaultValue={p?.channel_id ?? ""}><option value="">Not sure / other</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Reference" hint="Optional. Stops the same payout being entered twice."><Input name="reference" defaultValue={p?.external_ref ?? ""} /></Field>
        <Field label="Note" hint="Optional"><Input name="note" defaultValue={p?.note ?? ""} /></Field>
      </div>
    </>
  );
}

export default async function PayoutsPage({ searchParams }: { searchParams?: Promise<{ where?: string; q?: string; page?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const { list, channels, owed } = await ctx.db(async (tx) => ({ list: await listPayoutsPage(tx, { channelId: sp.where || null, q: sp.q, page: sp.page }), channels: await channelOptions(tx), owed: await receivables(tx) }));
  const rows = list.rows;
  const filtered = !!(sp.where || sp.q);
  const write = can(ctx, "finance");
  const ch = channels.map((c) => ({ id: c.id, name: c.name }));
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Payouts" subtitle="Money a marketplace has sent to your bank" />
      <MoneyNav current="/money/payouts" />
      <div className="mb-4"><Notice tone="blush" title="A payout isn't new income">When Whatnot or eBay sends you money, it&apos;s paying out sales you already recorded. Those sales are already counted, so a payout is only tracked as cash arriving. It never adds to your sales or profit a second time.</Notice></div>
      {write && (
        <Card><CardTitle>Record a payout</CardTitle>
          <ActionForm action={savePayoutAction.bind(null, null)} className="mt-2 space-y-3" resetOnSuccess><Fields channels={ch} /><Submit className="w-full">Add payout</Submit></ActionForm></Card>
      )}
      {owed.length > 0 && (
        <Card className="mt-4"><CardTitle>Still owed to me (estimate)</CardTitle>
          {owed.map((r) => <Line key={r.channel_id ?? "x"} label={r.name ?? "Marketplace"}>{Number(r.outstanding) < 0 ? "-" : ""}<Money cents={Math.abs(Number(r.outstanding))} /></Line>)}
          <p className="mt-1 text-xs text-taupe-deep">Sales less fees and shipping, with tips and adjustments, minus the payouts below. All time. <Link className="underline" href="/money">See it by period</Link></p></Card>
      )}
      <SectionTitle>Payouts recorded</SectionTitle>
      <form method="get" role="search" className="mb-3 flex flex-wrap items-end gap-2 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3">
        <label className="min-w-40 flex-1 text-sm">From<Select name="where" defaultValue={sp.where ?? ""} className="mt-1"><option value="">Any marketplace</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}<option value="none">Not recorded</option></Select></label>
        <label className="min-w-40 flex-1 text-sm">Search<Input name="q" defaultValue={sp.q ?? ""} placeholder="Reference or note" className="mt-1" /></label>
        <button type="submit" className="h-12 rounded-full bg-charcoal px-5 font-medium text-ivory">Show</button>{filtered && <Link href="/money/payouts" className="flex h-12 items-center px-2 text-sm underline">Clear</Link>}
      </form>
      {list.total > 0 && <p className="mb-2 text-sm text-charcoal-soft">{list.total.toLocaleString("en-US")} {list.total === 1 ? "payout" : "payouts"}{filtered ? " match" : ""}, <Money cents={list.totalCents} /> in total.</p>}
      {rows.length === 0 ? filtered ? <EmptyState title="No payouts match" body="Try a different marketplace or clear the filters." /> : <EmptyState title="No payouts yet" body="When a marketplace deposit lands in your bank, add it here so you can see what's still owed to you." /> : (
        <ul className="space-y-2">{rows.map((p) => (
          <li key={p.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
            <div className="flex items-baseline justify-between gap-3"><span className="font-medium">{p.channel_name ?? "Payout"}</span><Money cents={p.amount_cents} className="font-medium" /></div>
            <div className="flex flex-wrap items-center gap-2 text-sm text-charcoal-soft"><span>{fmtDay(p.paid_on)}</span>{p.external_ref && <Badge>Ref {p.external_ref}</Badge>}{p.note && <span className="truncate">{p.note}</span>}</div>
            {write && (
              <details className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Edit or delete</summary>
                <ActionForm action={savePayoutAction.bind(null, p.id)} className="space-y-3 pb-1"><Fields p={p} channels={ch} />
                  <div className="flex gap-2"><Submit name="intent" value="save" variant="secondary" className="flex-1">Save changes</Submit><Submit name="intent" value="delete" variant="ghost" confirm="Delete this payout?">Delete</Submit></div>
                </ActionForm></details>
            )}
          </li>))}</ul>
      )}
      <Pager base="/money/payouts" page={list.page} pages={list.pages} total={list.total} pageSize={list.pageSize} noun="payout" params={{ where: sp.where, q: sp.q }} />
    </div>
  );
}
