import Link from "next/link";
import { can, requireFin } from "@/lib/auth";
import { ADJUSTMENT_KINDS } from "@/server/core";
import { Badge, Card, CardTitle, EmptyState, Field, Input, Money, Notice, PageHeader, SectionTitle, Select } from "@/components/ui";
import { channelOptions, listAdjustmentsPage } from "@/server/accounting";
import { deleteAdjustmentAction, saveAdjustmentAction } from "../actions";
import { ActionForm, Submit } from "../_ui/action-form";
import { MoneyNav, Pager } from "../_ui/bits";
import { fmtMoment, today } from "../_ui/format";

export const metadata = { title: "Tips and adjustments" };
const LABEL = Object.fromEntries(ADJUSTMENT_KINDS.map((k) => [k.key, k.label]));
const COUNTED: Record<string, string> = { tip: "Adds to revenue", shipping_adjustment: "Changes shipping cost", carrier_adjustment: "Changes shipping cost", fee_adjustment: "Changes fees", other: "Its own line" };

export default async function AdjustmentsPage({ searchParams }: { searchParams?: Promise<{ kind?: string; where?: string; page?: string; sale?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const { list, channels } = await ctx.db(async (tx) => ({ list: await listAdjustmentsPage(tx, { kind: sp.kind, channelId: sp.where || null, page: sp.page }), channels: await channelOptions(tx) }));
  const write = can(ctx, "finance");
  const filtered = !!(sp.kind || sp.where);
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Tips and adjustments" subtitle="Marketplace money that isn't a sale or a refund" back="/money" />
      <MoneyNav current="/money/adjustments" />
      <div className="mb-4"><Notice tone="blush">A tip from a buyer, a carrier charging more after weighing a package, a fee credit. Each one is counted where it belongs: tips in revenue, shipping and carrier adjustments in shipping cost, fee adjustments in fees.</Notice></div>
      {write && (
        <Card>
          <CardTitle>Add one</CardTitle>
          <ActionForm action={saveAdjustmentAction} className="mt-2 space-y-3" resetOnSuccess>
            {sp.sale && /^[0-9a-f-]{36}$/i.test(sp.sale) && <><input type="hidden" name="sale_id" value={sp.sale} /><p className="text-sm">This will be tied to <Link className="underline" href={`/sales/${sp.sale}`}>the sale you came from</Link>.</p></>}
            <Field label="What is it?"><Select name="kind" defaultValue="tip">{ADJUSTMENT_KINDS.map((k) => <option key={k.key} value={k.key}>{k.label}. {k.help}</option>)}</Select></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Amount" hint="Money to you: 5.00. Money taken from you: -2.37"><Input name="amount" inputMode="text" placeholder="0.00" required /></Field>
              <Field label="Date"><Input type="date" name="happened_on" defaultValue={today()} max={today()} /></Field>
            </div>
            <Field label="Where"><Select name="channel_id" defaultValue=""><option value="">Not a marketplace</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Order number" hint="Optional. Ties it to that sale when the order has one item."><Input name="order_ref" /></Field>
              <Field label="Reference" hint="Optional. The marketplace's own id, so it can't be added twice."><Input name="reference" /></Field>
            </div>
            <Field label="Note" hint="Optional"><Input name="note" maxLength={300} /></Field>
            <Submit className="w-full">Add</Submit>
          </ActionForm>
        </Card>
      )}
      <SectionTitle>Recorded</SectionTitle>
      <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
        <label className="min-w-36 flex-1 text-sm">Kind<Select name="kind" defaultValue={sp.kind ?? ""} className="mt-1"><option value="">Every kind</option>{ADJUSTMENT_KINDS.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}</Select></label>
        <label className="min-w-36 flex-1 text-sm">Where<Select name="where" defaultValue={sp.where ?? ""} className="mt-1"><option value="">Anywhere</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></label>
        <button type="submit" className="h-12 rounded-full bg-charcoal px-5 font-medium text-ivory">Show</button>{filtered && <Link href="/money/adjustments" className="flex h-12 items-center px-2 text-sm underline">Clear</Link>}
      </form>
      {list.total === 0 ? (filtered ? <EmptyState title="None match" body="Try a different kind or clear the filters." /> : <EmptyState title="No tips or adjustments yet" body="They show up here when you add one, or when you sort one out from the review list." />) : (
        <ul className="space-y-2">{list.rows.map((r) => (
          <li key={r.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
            <div className="flex items-baseline justify-between gap-3"><span className="font-medium">{LABEL[r.kind] ?? r.kind}</span><span className={`font-medium tabular-nums ${r.amount_cents < 0 ? "text-rose" : "text-sage-deep"}`}>{r.amount_cents < 0 ? "-" : "+"}<Money cents={Math.abs(r.amount_cents)} /></span></div>
            <div className="flex flex-wrap items-center gap-2 text-sm text-charcoal-soft"><span>{fmtMoment(r.happened_at)}</span><Badge>{COUNTED[r.kind] ?? ""}</Badge>{r.channel_name && <span>{r.channel_name}</span>}
              {r.sale_id && <Link className="underline" href={`/sales/${r.sale_id}`}>{r.item_code ?? "its sale"}</Link>}{r.order_ref && <span>order {r.order_ref}</span>}{r.note && <span className="truncate">{r.note}</span>}</div>
            {write && (
              <details className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Remove</summary>
                <ActionForm action={deleteAdjustmentAction.bind(null, r.id)} className="flex flex-wrap items-end gap-2 pb-1">
                  <label className="min-w-0 flex-1 text-sm">Why?<Input name="reason" required minLength={2} maxLength={300} placeholder="For example: entered twice" className="mt-1" /></label>
                  <Submit variant="ghost">Remove it</Submit>
                </ActionForm></details>
            )}
          </li>))}</ul>
      )}
      <Pager base="/money/adjustments" page={list.page} pages={list.pages} total={list.total} pageSize={list.pageSize} noun="entry" plural="entries" params={{ kind: sp.kind, where: sp.where }} />
    </div>
  );
}
