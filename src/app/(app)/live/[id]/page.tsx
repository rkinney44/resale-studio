import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { Badge, Card, CardTitle, EmptyState, LinkButton, Money, Notice, PageHeader, SectionTitle, Stat, Thumb } from "@/components/ui";
import { fmtCents } from "@/lib/money";
import * as live from "@/server/live";
import { SALES_FIELDS } from "@/server/whatnot";
import { SalesImport } from "../../whatnot/panels";
import { toLines } from "../lines";
import { STATUS, conditionLabel, fmtWhen } from "../shared";
import { AddItems, Queue } from "./planner";
import { EditShow, EndButton, ReadyButton, ReconciledButton, RecordPendingButton } from "./buttons";

export const metadata = { title: "Live Show" };

export default async function ShowPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireAdmin();
  const { id } = await params;
  const fin = ctx.canFin;
  const data = await ctx.db(async (tx) => {
    const show = await live.getShow(tx, id);
    if (!show) return null;
    const over = show.status === "ended" || show.status === "reconciled";
    return {
      show, over, queue: await live.getQueue(tx, id, { fin }),
      profit: over && fin ? await live.showProfit(tx, id) : null,
      pending: over && fin ? await live.pendingSales(tx, id) : [],
      toPack: over ? await live.packingCount(tx, id) : 0,
      orders: over ? await live.showOrders(tx, id) : [],
    };
  });
  if (!data) notFound();
  const { show, over } = data;
  const lines = await toLines(data.queue, { fin });
  const isWhatnot = show.channel_key === "whatnot";
  const sold = lines.filter((l) => l.result === "sold"), unsold = lines.filter((l) => l.result === "unsold");
  const header = (
    <PageHeader title={show.title} subtitle={`${fmtWhen(show.scheduled_at)} · ${show.channel_name ?? "No place chosen"}`} back="/live" action={<Badge tone={STATUS[show.status].tone}>{STATUS[show.status].label}</Badge>} />
  );

  if (!over) {
    const bidsMissing = lines.filter((l) => l.result !== "sold" && l.startBidCents === null).length;
    return (
      <div>
        {header}
        <div className="flex flex-wrap gap-2">
          {lines.length > 0 && <LinkButton href={`/live/${id}/run`} size="lg">{show.status === "live" ? "Back to the show" : "Start the show"}</LinkButton>}
          {show.status !== "live" && lines.length > 0 && <ReadyButton id={id} ready={show.status === "ready"} />}
          {show.status === "live" && <EndButton id={id} />}
        </div>
        {lines.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            <LinkButton href={`/labels?show=${id}`} variant="secondary" size="sm">Print show labels</LinkButton>
            {isWhatnot && <LinkButton href={`/whatnot?show=${id}#export`} variant="secondary" size="sm">Make the Whatnot listing file</LinkButton>}
          </div>
        )}
        {show.notes && <p className="mt-3 whitespace-pre-wrap rounded-2xl bg-blush-soft px-4 py-3 text-sm">{show.notes}</p>}
        <div className="mt-4"><EditShow id={id} title={show.title} when={show.scheduled_at ? new Date(show.scheduled_at).toISOString() : null} notes={show.notes} /></div>

        <SectionTitle>Add items</SectionTitle>
        <Card><CardTitle className="sr-only">Add items</CardTitle><AddItems showId={id} /></Card>

        <SectionTitle>Lineup ({lines.length})</SectionTitle>
        {lines.length === 0 ? (
          <EmptyState title="Nothing in the lineup yet" body="Scan labels, search your shelf, or tap Ideas above to see what's been waiting longest." />
        ) : (
          <>
            {bidsMissing > 0 && <p className="mb-2 text-sm text-charcoal-soft">{bidsMissing} {bidsMissing === 1 ? "item has" : "items have"} no starting bid yet. That&apos;s fine; they&apos;re left blank rather than guessed.</p>}
            {fin && lines.some((l) => l.money && !l.money.feesSet) && <Notice tone="amber" title="Whatnot fees aren't set yet">Break-even prices below don&apos;t include fees. Enter Whatnot&apos;s fee rates under Where I Sell to make them accurate.</Notice>}
            <div className="mt-2"><Queue showId={id} lines={lines} canFin={fin} locked={show.status === "live"} /></div>
          </>
        )}
      </div>
    );
  }

  // ---------- after the show ----------
  const p = data.profit;
  return (
    <div>
      {header}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Sold" value={sold.length} />
        <Stat label="Didn't sell" value={unsold.length} sub="Back in inventory" />
        {p && <Stat label="Sales" value={<Money cents={p.revenueCents} />} sub={`${p.sales} ${p.sales === 1 ? "sale" : "sales"}`} />}
        {p && <Stat label={p.provisional ? "Profit so far" : "Profit"} value={<Money cents={p.sales ? p.profitCents : null} unknown="No sales" />} tone={p.profitCents < 0 ? "rose" : "sage"} sub={p.provisional ? "Provisional" : "Final"} />}
      </div>
      {p && p.sales > 0 && (
        <Card className="mt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>How the show did</CardTitle>
            <Badge tone={p.completeness.status === "verified" ? "sage" : p.completeness.status === "estimated" ? "amber" : "rose"}>{p.completeness.status === "verified" ? "Complete" : p.completeness.status === "estimated" ? "Uses estimates" : "Incomplete"}</Badge>
          </div>
          <dl className="mt-2 divide-y divide-taupe-soft/60">
            {([["Sales", p.revenueCents, ""], ["Whatnot and payment fees", -p.feesCents, p.estimatedFeeSales ? "includes estimates" : "from Whatnot's report"], ["Shipping you paid", -p.shippingCostCents, ""], ["What the items cost you", -p.costCents, p.unknownCostSales ? `${p.unknownCostSales} unknown, not counted` : ""]] as const).map(([label, cents, note]) => (
              <div key={label} className="flex items-baseline justify-between gap-3 py-2"><dt>{label}{note && <span className="ml-2 text-sm text-taupe-deep">({note})</span>}</dt><dd className="tabular-nums">{fmtCents(cents)}</dd></div>
            ))}
            <div className="flex items-baseline justify-between gap-3 py-2 font-medium"><dt>{p.provisional ? "Profit so far" : "Profit"}</dt><dd className="tabular-nums">{fmtCents(p.profitCents)}</dd></div>
          </dl>
          {p.adjustments > 0 && <p className="mt-2 text-sm text-charcoal-soft">Plus {p.adjustments} {p.adjustments === 1 ? "tip or shipping adjustment" : "tips and shipping adjustments"} from Whatnot&apos;s report on these sales: {fmtCents(p.adjustmentsCents)}. They count in your reports; they aren&apos;t in the profit line above.</p>}
          {p.provisional && <Notice tone="amber" title="This number is provisional"><ul className="list-disc pl-5">{[...new Set([...p.reasons, ...p.completeness.reasons])].map((r) => <li key={r}>{r}</li>)}</ul></Notice>}
        </Card>
      )}
      {!fin && <Notice tone="blush">Sales totals and profit are visible to people with access to money.</Notice>}

      {show.status === "ended" && (
        <>
          <SectionTitle>Wrap up this show</SectionTitle>
          <ol className="space-y-3">
            {fin && data.pending.length > 0 && (
              <li><Card><CardTitle>Record sales taken during the show</CardTitle>
                <p className="mb-3 mt-1 text-charcoal-soft">{data.pending.length} sold {data.pending.length === 1 ? "item was" : "items were"} written down by someone who doesn&apos;t see money, so {data.pending.length === 1 ? "it isn't" : "they aren't"} in your books yet: {data.pending.map((x) => x.item_code).join(", ")}.</p>
                <RecordPendingButton id={id} count={data.pending.length} /></Card></li>
            )}
            {fin && isWhatnot && (
              <li><Card><CardTitle>Match with Whatnot&apos;s numbers</CardTitle>
                <p className="mb-3 mt-1 text-charcoal-soft">Upload Whatnot&apos;s Financial report for the show&apos;s date. Sales you recorded during the show get their real fees and order numbers; nothing is counted twice. Refunds, tips and shipping lines in the report are recorded too, and anything that can&apos;t be placed goes to Needs review on the Whatnot page.</p>
                <SalesImport fixedShowId={id} shows={[]} fields={SALES_FIELDS.map((f) => ({ key: f.key, label: f.label, required: !!f.required }))} /></Card></li>
            )}
            <li><Card><CardTitle>Pack the orders</CardTitle>
              <p className="mb-3 mt-1 text-charcoal-soft">{data.toPack > 0 ? `${data.toPack} ${data.toPack === 1 ? "order from this show is" : "orders from this show are"} waiting to be packed.` : sold.length ? "Everything from this show is packed, or its orders haven't been recorded yet." : "Nothing sold, so there's nothing to pack."}</p>
              {data.orders.length > 0 && (
                <ul className="mb-3 divide-y divide-taupe-soft/60 rounded-2xl border border-taupe-soft/70">
                  {data.orders.map((o) => (
                    <li key={o.id}>
                      <Link href={`/orders/${o.id}`} className="flex min-h-14 items-center justify-between gap-3 p-3 hover:bg-ivory-deep">
                        <span className="min-w-0"><span className="block truncate font-medium">{o.external_order_id ? `Order ${o.external_order_id}` : "Order from the show"}{o.buyer ? ` · ${o.buyer}` : ""}</span><span className="block truncate text-sm text-charcoal-soft">{o.items.length ? o.items.join(", ") : "No items"}</span></span>
                        <Badge tone={o.status === "awaiting_fulfillment" ? "amber" : "sage"}>{o.status === "awaiting_fulfillment" ? "To pack" : o.status.replace(/_/g, " ")}</Badge>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              {data.toPack > 0 && <LinkButton href={`/orders?show=${id}`}>Open Orders</LinkButton>}</Card></li>
            <li><Card><CardTitle>Finish</CardTitle>
              <p className="mb-3 mt-1 text-charcoal-soft">When the numbers look right, mark the show finished. You can still open it later.</p>
              <ReconciledButton id={id} /></Card></li>
          </ol>
        </>
      )}

      <SectionTitle>What happened to each item</SectionTitle>
      {lines.length === 0 ? <EmptyState title="This show had no items" /> : (
        <ul className="space-y-2">
          {lines.map((l) => (
            <li key={l.showItemId} className="flex items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <span className="flex h-10 w-12 shrink-0 items-center justify-center rounded-xl bg-ivory-deep font-display">{l.lot !== null ? `#${l.lot}` : "–"}</span>
              <Thumb src={l.photo} alt="" className="h-12 w-12 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{l.name}</div>
                <div className="truncate text-sm text-charcoal-soft">{[l.code, l.size, conditionLabel(l.condition), l.orderRef ? `Order ${l.orderRef}` : null, l.buyer].filter(Boolean).join(" · ")}</div>
              </div>
              <div className="text-right">
                {l.result === "sold" ? <><Badge tone="sage">Sold</Badge>{fin && <div className="mt-0.5 text-sm"><Money cents={l.soldPriceCents} /></div>}{fin && l.money?.feesEstimated && <div className="text-xs text-taupe-deep">fees estimated</div>}</> : ["sold", "shipped"].includes(l.itemStatus) ? <Badge tone="neutral">Sold elsewhere</Badge> : <Badge tone="neutral">Back in inventory</Badge>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
