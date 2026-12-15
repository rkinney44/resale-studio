import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { fileUrl } from "@/lib/storage";
import { Badge, Card, CardTitle, Field, Input, Money, Notice, PageHeader, SectionTitle, Thumb } from "@/components/ui";
import { getSale } from "@/server/accounting";
import { recordRefundAction } from "../actions";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import { Line } from "../../money/_ui/bits";
import { fmtMoment, today } from "../../money/_ui/format";

export const metadata = { title: "Sale" };

export default async function SalePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ recorded?: string; delist?: string }> }) {
  const ctx = await requireFin();
  const { id } = await params; const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const got = await ctx.db((tx) => getSale(tx, id));
  if (!got) notFound();
  const { sale: s, refunds } = got;
  const num = (v: unknown) => Number(v ?? 0);
  const photo = await fileUrl(s.photo_path);
  const write = can(ctx, "finance");
  const paid = num(s.gross_cents) - num(s.discount_cents) + num(s.shipping_charged_cents);
  const left = paid - num(s.refunded_cents);
  const feeBack = num(s.marketplace_fee_cents) + num(s.processing_fee_cents) - num(s.fees_cents);
  const returnShip = num(s.shipping_cost_cents) - num(s.seller_shipping_cents);
  const profit = s.profit_cents === null ? null : num(s.profit_cents);

  return (
    <div className="mx-auto max-w-xl">
      <PageHeader title={s.display_name} subtitle={`${s.item_code} · sold ${fmtMoment(s.sold_at)}${s.channel_name ? ` on ${s.channel_name}` : ""}`} back="/sales" />
      {sp.recorded && <div className="mb-4 animate-pop"><Notice tone="sage" title="Sale recorded">Here&apos;s what you made on it.</Notice></div>}
      {sp.delist && Number(sp.delist) > 0 && <div className="mb-4"><Notice tone="rose" title="This item is still listed somewhere else">Take it down there so it can&apos;t sell twice. It&apos;s at the top of your to-do list.</Notice></div>}

      <div className="mb-4 flex items-center gap-3">
        <Thumb src={photo} alt={s.display_name} className="h-20 w-20 shrink-0" />
        <div className="min-w-0">
          <Link href={`/inventory/${s.item_code}`} className="font-medium underline-offset-2 hover:underline">{s.item_code}</Link>
          <div className="text-sm text-charcoal-soft">{[s.size, s.color].filter(Boolean).join(" · ")}</div>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {s.status === "refunded" && <Badge tone="rose">Refunded</Badge>}{s.status === "partially_refunded" && <Badge tone="amber">Partly refunded</Badge>}{s.status === "completed" && <Badge tone="sage">Completed</Badge>}
            {s.show_title && <Badge tone="blush">Live show: {s.show_title}</Badge>}
          </div>
          {(s.buyer || s.external_order_id) && <div className="mt-1 text-sm text-charcoal-soft">{s.buyer ? `Buyer: ${s.buyer}` : ""}{s.buyer && s.external_order_id ? " · " : ""}{s.external_order_id ? `Order ${s.external_order_id}` : ""}</div>}
        </div>
      </div>

      <Card>
        <CardTitle>Where the money went</CardTitle>
        <Line label="Sold for"><Money cents={s.gross_cents} /></Line>
        {num(s.discount_cents) > 0 && <Line label="Discount given" indent>-<Money cents={s.discount_cents} /></Line>}
        {num(s.shipping_charged_cents) > 0 && <Line label="Shipping the buyer paid" indent>+<Money cents={s.shipping_charged_cents} /></Line>}
        {num(s.refunded_cents) > 0 && <Line label="Refunded to the buyer" indent>-<Money cents={s.refunded_cents} /></Line>}
        <Line label="Money kept from the buyer" strong><Money cents={s.net_revenue_cents} /></Line>
        <Line label="Marketplace fee" sub={s.fees_estimated ? "Estimate from your fee settings" : undefined} indent>-<Money cents={s.marketplace_fee_cents} /></Line>
        <Line label="Payment fee" sub={s.fees_estimated ? "Estimate" : undefined} indent>-<Money cents={s.processing_fee_cents} /></Line>
        {feeBack > 0 && <Line label="Fees returned to me" indent>+<Money cents={feeBack} /></Line>}
        <Line label="Shipping I paid" indent>-<Money cents={s.seller_shipping_cents} /></Line>
        {returnShip > 0 && <Line label="Return shipping I paid" indent>-<Money cents={returnShip} /></Line>}
        <Line label="What the item cost me" indent sub={s.restocked ? "The item is back in stock, so its cost isn't counted against this sale" : s.cogs_known && s.cogs_status === "estimated" ? "Best guess" : undefined}>
          {s.restocked ? <Money cents={0} /> : s.cogs_known ? <>-<Money cents={s.cogs_cents} /></> : <Money cents={null} />}
        </Line>
        <Line label={profit !== null && profit < 0 ? "Loss on this sale" : "Profit on this sale"} strong>
          {profit === null ? <span className="font-normal italic text-taupe-deep">Can&apos;t say yet</span> : <span className={profit < 0 ? "text-rose" : "text-sage-deep"}><Money cents={Math.abs(profit)} /></span>}
        </Line>
        {profit === null && <div className="mt-2"><Notice tone="amber">This item&apos;s cost is unknown, so profit isn&apos;t shown rather than pretending the item was free. <Link className="font-medium underline" href="/purchases/costs">Add its cost</Link> and this fills in by itself.</Notice></div>}
        {s.fees_estimated && <p className="mt-2 text-xs text-taupe-deep">Fees on this sale are an estimate, so the profit is provisional until the real fees are entered or imported.</p>}
      </Card>

      {refunds.length > 0 && (
        <>
          <SectionTitle>Refunds and returns</SectionTitle>
          <ul className="space-y-2">{refunds.map((r) => (
            <li key={r.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <div className="flex justify-between gap-3"><span className="font-medium">{fmtMoment(r.refunded_at)}</span><span>-<Money cents={r.amount_cents} /></span></div>
              <div className="text-sm text-charcoal-soft">
                {r.restocked ? "Item came back and went back into stock" : r.item_returned ? "Item came back (not restocked)" : "Buyer kept the item"}
                {num(r.fee_refund_cents) > 0 && <> · fees returned <Money cents={r.fee_refund_cents} /></>}{num(r.return_shipping_cents) > 0 && <> · return shipping <Money cents={r.return_shipping_cents} /></>}
              </div>
              {r.reason && <div className="mt-1 text-sm">{r.reason}</div>}
            </li>))}</ul>
        </>
      )}

      {write && s.status !== "refunded" && (
        <>
          <SectionTitle>Refund or return</SectionTitle>
          <Card>
            <ActionForm action={recordRefundAction.bind(null, id)} className="space-y-3" resetOnSuccess>
              <Field label="Amount given back to the buyer" hint={`Up to ${fmtCents(left)} is left on this sale.`}><Input name="amount" inputMode="decimal" placeholder="0.00" required /></Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Fees the marketplace gave back" hint="Often they keep the payment fee"><Input name="fee_refund" inputMode="decimal" placeholder="0.00" /></Field>
                <Field label="Return shipping I paid"><Input name="return_shipping" inputMode="decimal" placeholder="0.00" /></Field>
              </div>
              <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl border border-taupe-soft bg-paper p-3"><input type="checkbox" name="item_returned" className="h-5 w-5 accent-[#33302d]" /><span>The item came back to me</span></label>
              <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl border border-taupe-soft bg-paper p-3"><input type="checkbox" name="restock" className="h-5 w-5 accent-[#33302d]" /><span>Put it back in stock to sell again<span className="block text-sm text-charcoal-soft">Only with a full refund and the item back in hand.</span></span></label>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Date"><Input type="date" name="refunded_on" defaultValue={today()} max={today()} /></Field>
                <Field label="Reason" hint="Optional"><Input name="reason" /></Field>
              </div>
              <Submit variant="secondary" className="w-full" confirm="Record this refund? It can't be undone from this screen.">Record refund</Submit>
            </ActionForm>
            <div className="mt-4 rounded-2xl bg-ivory-deep p-3 text-sm text-charcoal-soft">
              <p className="font-medium text-charcoal">How refunds work here</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                <li>A refund lowers the money you kept from this sale. It never deletes the sale.</li>
                <li><strong>Partial refund, buyer keeps the item:</strong> enter the amount and leave both boxes unticked.</li>
                <li><strong>Full refund, item comes back, back on the shelf:</strong> tick both boxes. The item&apos;s cost goes back into your inventory instead of counting against this sale, and it can be sold again.</li>
                <li><strong>Item comes back but can&apos;t be resold:</strong> tick only &quot;came back&quot;. Its cost still counts against this sale.</li>
                <li>Fees the marketplace keeps and any return shipping you pay are the real cost of a return, and they show up in the profit above.</li>
                <li>You can&apos;t refund more than the buyer paid in total.</li>
              </ul>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
