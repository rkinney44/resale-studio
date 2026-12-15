import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { fileUrl } from "@/lib/storage";
import { Badge, Card, CardTitle, Field, Input, LinkButton, Money, Notice, PageHeader, SectionTitle, Select, Thumb } from "@/components/ui";
import { ADJUSTMENT_KINDS } from "@/server/core";
import { channelOptions, getCanceledSale, getSale, saleHistory } from "@/server/accounting";
import { completenessOf, salesTaxSettings } from "@/server/reports";
import { cancelSaleAction, correctCostAction, recordRefundAction, refundCorrectionAction, updateSaleAction } from "../actions";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import { Line, ReasonField, StatusBadge } from "../../money/_ui/bits";
import { dayOf, fmtMoment, fmtMomentTime, plainAmount, today } from "../../money/_ui/format";

const ADJ_LABEL = Object.fromEntries(ADJUSTMENT_KINDS.map((k) => [k.key, k.label]));

export const metadata = { title: "Sale" };

export default async function SalePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ recorded?: string; delist?: string }> }) {
  const ctx = await requireFin();
  const { id } = await params; const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const loaded = await ctx.db(async (tx) => {
    const got = await getSale(tx, id);
    if (!got) return { got: null, canceled: await getCanceledSale(tx, id), history: await saleHistory(tx, id) };
    return { got, canceled: null, history: await saleHistory(tx, id), channels: await channelOptions(tx), tax: await salesTaxSettings(tx) };
  });
  if (!loaded.got) {
    if (!loaded.canceled) notFound();
    const c = loaded.canceled;
    return (
      <div className="mx-auto max-w-xl">
        <PageHeader title={c.display_name} subtitle={`${c.item_code ?? "No item"} · recorded as sold ${fmtMoment(c.sold_at)}`} back="/sales" />
        <Notice tone="blush" title="This sale was undone">It isn&apos;t in any report. The item went back to stock when it was undone. The record is kept so the history stays complete.</Notice>
        <History rows={loaded.history} />
      </div>
    );
  }
  const { sale: s, refunds, adjustments } = loaded.got;
  const channels = loaded.channels ?? [], trackTax = loaded.tax?.track ?? false;
  const num = (v: unknown) => Number(v ?? 0);
  const photo = await fileUrl(s.photo_path);
  const write = can(ctx, "finance");
  const paid = num(s.gross_cents) - num(s.discount_cents) + num(s.shipping_charged_cents);
  const left = paid - num(s.refunded_cents);
  const feeBack = num(s.marketplace_fee_cents) + num(s.processing_fee_cents) - num(s.fees_cents);
  const returnShip = num(s.shipping_cost_cents) - num(s.seller_shipping_cents);
  const profit = s.profit_cents === null ? null : num(s.profit_cents);
  const waiting = !!s.needs_unit;
  const status = completenessOf({ unknownCostSales: s.cogs_known ? 0 : 1, unboundSales: waiting && !s.cogs_known ? 1 : 0, estimatedCostSales: s.cogs_known && s.cogs_status === "estimated" ? 1 : 0, estimatedFeeSales: s.fees_estimated ? 1 : 0 });
  const shipped = !s.order_id || ["shipped", "delivered", "returned", "refunded"].includes(String(s.order_status));
  const adjTotal = adjustments.reduce((a, j) => a + num(j.amount_cents), 0);
  const taxKnown = s.sales_tax_cents !== null;

  return (
    <div className="mx-auto max-w-xl">
      <PageHeader title={s.display_name} subtitle={`${s.item_code ?? "Item not scanned yet"} · sold ${fmtMoment(s.sold_at)}${s.channel_name ? ` on ${s.channel_name}` : ""}`} back="/sales" />
      {sp.recorded && <div className="mb-4 animate-pop"><Notice tone="sage" title="Sale recorded">Here&apos;s what you made on it.</Notice></div>}
      {sp.delist && Number(sp.delist) > 0 && <div className="mb-4"><Notice tone="rose" title="This item is still listed somewhere else">Take it down there so it can&apos;t sell twice. It&apos;s at the top of your to-do list.</Notice></div>}

      <div className="mb-4 flex items-center gap-3">
        <Thumb src={photo} alt={s.display_name} className="h-20 w-20 shrink-0" />
        <div className="min-w-0">
          {s.item_code ? <Link href={`/inventory/${s.item_code}`} className="font-medium underline-offset-2 hover:underline">{s.item_code}</Link> : <span className="font-medium">No item matched yet</span>}
          <div className="text-sm text-charcoal-soft">{[s.size, s.color].filter(Boolean).join(" · ")}</div>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {s.status === "refunded" && <Badge tone="rose">Refunded</Badge>}{s.status === "partially_refunded" && <Badge tone="amber">Partly refunded</Badge>}{s.status === "completed" && <Badge tone="sage">Completed</Badge>}{waiting && <Badge tone="amber">Waiting for the item</Badge>}
            {s.show_title && <Badge tone="blush">Live show: {s.show_title}</Badge>}
          </div>
          {(s.buyer || s.external_order_id) && <div className="mt-1 text-sm text-charcoal-soft">{s.buyer ? `Buyer: ${s.buyer}` : ""}{s.buyer && s.external_order_id ? " · " : ""}{s.external_order_id ? `Order ${s.external_order_id}` : ""}</div>}
        </div>
      </div>

      {waiting && (
        <div className="mb-4"><Notice tone="amber" title="The actual item hasn't been scanned yet">
          Several identical items could be the one that sold, so none was picked for you. When the order is picked, scanning the item ties it to this sale for good, and its cost fills in here. Until then the sale price is counted and the cost is unknown.
          {s.order_id && <span> <Link className="font-medium underline" href={`/orders/${s.order_id}`}>Open the order</Link></span>}
        </Notice></div>
      )}
      <Card>
        <div className="flex items-center justify-between gap-2"><CardTitle>Where the money went</CardTitle><StatusBadge c={status} /></div>
        <Line label="Sold for"><Money cents={s.gross_cents} /></Line>
        {num(s.discount_cents) > 0 && <Line label="Discount given" indent>-<Money cents={s.discount_cents} /></Line>}
        {num(s.shipping_charged_cents) > 0 && <Line label="Shipping the buyer paid" indent>+<Money cents={s.shipping_charged_cents} /></Line>}
        {num(s.refunded_cents) > 0 && <Line label="Refunded to the buyer" indent>-<Money cents={s.refunded_cents} /></Line>}
        <Line label="Money kept from the buyer" strong><Money cents={s.net_revenue_cents} /></Line>
        <Line label="Marketplace fee" sub={s.fees_estimated ? "Estimate from your fee settings" : undefined} indent>-<Money cents={s.marketplace_fee_cents} /></Line>
        <Line label="Payment fee" sub={s.fees_estimated ? "Estimate" : undefined} indent>-<Money cents={s.processing_fee_cents} /></Line>
        {feeBack > 0 && <Line label="Fees returned to me" indent>+<Money cents={feeBack} /></Line>}
        <Line label="Shipping I paid" indent>{s.seller_shipping_cents ? "-" : ""}<Money cents={s.seller_shipping_cents} /></Line>
        {returnShip > 0 && <Line label="Return shipping I paid" indent>-<Money cents={returnShip} /></Line>}
        <Line label="What the item cost me" indent sub={s.restocked ? "The item is back in stock, so its cost isn't counted against this sale" : s.cogs_known && s.cogs_status === "estimated" ? "Best guess" : undefined}>
          {s.restocked ? <Money cents={0} /> : s.cogs_known ? <>-<Money cents={s.cogs_cents} /></> : <Money cents={null} />}
        </Line>
        <Line label={profit !== null && profit < 0 ? "Loss on this sale" : "Profit on this sale"} strong>
          {profit === null ? <span className="font-normal italic text-taupe-deep">Can&apos;t say yet</span> : <span className={profit < 0 ? "text-rose" : "text-sage-deep"}><Money cents={Math.abs(profit)} /></span>}
        </Line>
        {profit === null && !waiting && <div className="mt-2"><Notice tone="amber">This item&apos;s cost is unknown, so profit isn&apos;t shown rather than pretending the item was free. Add its cost under &quot;Correct what this item cost&quot; below, or <Link className="font-medium underline" href="/purchases/costs">sort out costs in bulk</Link>, and this fills in by itself.</Notice></div>}
        {status.reasons.length > 0 && <p className="mt-2 text-xs text-taupe-deep">Marked {status.status}: {status.reasons.join("; ")}.</p>}
        {s.fees_estimated && <p className="mt-2 text-xs text-taupe-deep">Fees on this sale are an estimate, so the profit is provisional until the real fees are entered or imported.</p>}
        {(trackTax || !taxKnown || num(s.sales_tax_cents) > 0) && (
          <div className="mt-3 border-t border-taupe-soft/60 pt-2">
            <Line label="Sales tax collected (not income)" sub={s.marketplace_remits_tax ? "You marked this marketplace as sending it in for you" : "Not part of the price, the revenue or the profit above"}>
              {taxKnown ? <Money cents={num(s.sales_tax_cents) - num(s.sales_tax_refunded_cents)} /> : <span className="italic text-taupe-deep">Unknown</span>}</Line>
          </div>
        )}
      </Card>

      {(adjustments.length > 0 || write) && (
        <>
          <SectionTitle>Tips and adjustments on this sale</SectionTitle>
          {adjustments.length === 0 ? <p className="text-sm text-charcoal-soft">None. <Link className="underline" href={`/money/adjustments?sale=${id}`}>Add a tip or adjustment</Link></p> : (
            <Card>
              {adjustments.map((j) => <Line key={j.id} label={ADJ_LABEL[j.kind] ?? j.kind} sub={`${fmtMoment(j.happened_at)}${j.note ? ` · ${j.note}` : ""}`}><span className={num(j.amount_cents) < 0 ? "text-rose" : "text-sage-deep"}>{num(j.amount_cents) < 0 ? "-" : "+"}<Money cents={Math.abs(num(j.amount_cents))} /></span></Line>)}
              <Line label="Net effect on what you made" strong>{adjTotal < 0 ? "-" : "+"}<Money cents={Math.abs(adjTotal)} /></Line>
              <p className="mt-1 text-xs text-taupe-deep">These are counted in the reports on their own dates, on top of the profit shown above. <Link className="underline" href={`/money/adjustments?sale=${id}`}>Add another</Link></p>
            </Card>
          )}
        </>
      )}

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
              {num(r.sales_tax_refund_cents) > 0 && <div className="text-sm text-charcoal-soft">Sales tax handed back: <Money cents={r.sales_tax_refund_cents} /></div>}
              {r.reason && <div className="mt-1 text-sm">{r.reason}</div>}
              {write && (
                <details className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Fix or take back this entry</summary>
                  <ActionForm action={refundCorrectionAction.bind(null, id, r.id)} className="space-y-3 pb-1">
                    <input type="hidden" name="was_refunded_on" value={dayOf(r.refunded_at)} />
                    <div className="grid grid-cols-2 gap-3">
                      <Field label="Amount given back"><Input name="amount" inputMode="decimal" required defaultValue={plainAmount(num(r.amount_cents))} /></Field>
                      <Field label="Date"><Input type="date" name="refunded_on" defaultValue={dayOf(r.refunded_at)} max={today()} /></Field>
                      <Field label="Fees given back to me"><Input name="fee_refund" inputMode="decimal" required defaultValue={plainAmount(num(r.fee_refund_cents))} /></Field>
                      <Field label="Return shipping I paid"><Input name="return_shipping" inputMode="decimal" required defaultValue={plainAmount(num(r.return_shipping_cents))} /></Field>
                    </div>
                    {(trackTax || num(r.sales_tax_refund_cents) > 0) && <Field label="Sales tax handed back"><Input name="sales_tax_refund" inputMode="decimal" required defaultValue={plainAmount(num(r.sales_tax_refund_cents))} /></Field>}
                    <Field label="Note" hint="Optional"><Input name="note" defaultValue={r.reason ?? ""} /></Field>
                    <ReasonField />
                    <div className="flex flex-wrap gap-2">
                      <Submit name="intent" value="save" variant="secondary" className="flex-1">Save the fix</Submit>
                      <Submit name="intent" value="reverse" variant="ghost" confirm={r.restocked ? "Take this entry back? The sale will stand again and the item will be marked sold." : "Take this entry back? The sale will stand again as if it was never entered."}>It never happened. Take it back</Submit>
                    </div>
                  </ActionForm></details>
              )}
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
              {trackTax && taxKnown && num(s.sales_tax_cents) > 0 && <Field label="Sales tax handed back to the buyer" hint={`Up to ${fmtCents(num(s.sales_tax_cents) - num(s.sales_tax_refunded_cents))}. Not part of the amount above.`}><Input name="sales_tax_refund" inputMode="decimal" placeholder="0.00" /></Field>}
              <div className="grid grid-cols-2 gap-3">
                <Field label="Date"><Input type="date" name="refunded_on" defaultValue={today()} max={today()} /></Field>
                <Field label="Reason" hint="Optional"><Input name="reason" /></Field>
              </div>
              <Submit variant="secondary" className="w-full" confirm="Record this refund?">Record refund</Submit>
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
                <li>Entered one by mistake? Open it under &quot;Refunds and returns&quot; to fix the amounts or take it back.</li>
              </ul>
            </div>
          </Card>
        </>
      )}

      {write && (
        <>
          <SectionTitle>Fix a mistake</SectionTitle>
          <p className="mb-2 text-sm text-charcoal-soft">Every fix asks for a short reason. Nothing is erased: the change history keeps what it was before, what it is now, who changed it and why.</p>
          <Card>
            <details>
              <summary className="flex min-h-12 cursor-pointer items-center font-medium">Correct this sale</summary>
              <ActionForm action={updateSaleAction.bind(null, id)} className="space-y-3 pb-2">
                <input type="hidden" name="was_marketplace_fee" value={String(num(s.marketplace_fee_cents))} /><input type="hidden" name="was_processing_fee" value={String(num(s.processing_fee_cents))} /><input type="hidden" name="was_sold_on" value={dayOf(s.sold_at)} />
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Sold for"><Input name="price" inputMode="decimal" required defaultValue={plainAmount(num(s.gross_cents))} /></Field>
                  <Field label="Discount given"><Input name="discount" inputMode="decimal" required defaultValue={plainAmount(num(s.discount_cents))} /></Field>
                  <Field label="Shipping the buyer paid"><Input name="shipping_charged" inputMode="decimal" required defaultValue={plainAmount(num(s.shipping_charged_cents))} /></Field>
                  <Field label="Shipping I paid"><Input name="shipping_cost" inputMode="decimal" required defaultValue={plainAmount(num(s.seller_shipping_cents))} /></Field>
                  <Field label="Marketplace fee" hint={s.fees_estimated ? "Currently an estimate" : undefined}><Input name="marketplace_fee" inputMode="decimal" required defaultValue={plainAmount(num(s.marketplace_fee_cents))} /></Field>
                  <Field label="Payment fee" hint={s.fees_estimated ? "Currently an estimate" : undefined}><Input name="processing_fee" inputMode="decimal" required defaultValue={plainAmount(num(s.processing_fee_cents))} /></Field>
                </div>
                {s.fees_estimated && <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl border border-taupe-soft bg-paper p-3"><input type="checkbox" name="fees_are_actual" className="h-5 w-5 accent-[#33302d]" /><span>These fees are the real amounts<span className="block text-sm text-charcoal-soft">Changing either fee does this for you. Tick it if the estimate happened to be exactly right.</span></span></label>}
                <Field label="Sales tax collected from the buyer" hint="Not income. Leave blank if it isn't known: blank is kept as unknown, never as zero."><Input name="sales_tax" inputMode="decimal" placeholder="Unknown" defaultValue={taxKnown ? plainAmount(num(s.sales_tax_cents)) : ""} /></Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Where it sold"><Select name="channel_id" defaultValue={s.channel_id ?? ""}><option value="">Not recorded</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
                  <Field label="Date sold"><Input type="date" name="sold_on" defaultValue={dayOf(s.sold_at)} max={today()} /></Field>
                  {s.order_id && <Field label="Buyer"><Input name="buyer" defaultValue={s.buyer ?? ""} autoComplete="off" /></Field>}
                  {s.order_id && <Field label="Order number"><Input name="order_number" defaultValue={s.external_order_id ?? ""} autoComplete="off" /></Field>}
                </div>
                <Field label="Reference" hint="Optional. Any id you use to find this sale again."><Input name="reference" defaultValue={s.external_ref ?? ""} autoComplete="off" /></Field>
                <ReasonField />
                <Submit variant="secondary" className="w-full">Save the correction</Submit>
              </ActionForm>
            </details>
            {s.item_id && (
              <details className="border-t border-taupe-soft/60">
                <summary className="flex min-h-12 cursor-pointer items-center font-medium">Correct what this item cost</summary>
                <ActionForm action={correctCostAction.bind(null, id, s.item_id)} className="space-y-3 pb-2">
                  <p className="text-sm text-charcoal-soft">Right now: {s.item_cost_cents === null ? "unknown" : `${fmtCents(num(s.item_cost_cents))}${s.item_cost_status === "estimated" ? " (best guess)" : ""}`}. You can change it any time, even after the sale. The profit above follows.{s.lot_id ? " This item came from a purchase, so the rest of that purchase's cost is spread again over its other items." : ""}</p>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Cost"><Input name="cost" inputMode="decimal" placeholder="0.00" defaultValue={s.item_cost_cents === null ? "" : plainAmount(num(s.item_cost_cents))} /></Field>
                    <Field label="How sure?"><Select name="certainty" defaultValue={s.item_cost_status === "estimated" ? "estimated" : "verified"}><option value="verified">Exact</option><option value="estimated">Best guess</option><option value="unknown">I don&apos;t know</option></Select></Field>
                  </div>
                  <ReasonField label="Why is the cost changing?" />
                  <Submit variant="secondary" className="w-full">Save the cost</Submit>
                </ActionForm>
              </details>
            )}
            {refunds.length === 0 && (
              <details className="border-t border-taupe-soft/60">
                <summary className="flex min-h-12 cursor-pointer items-center font-medium">This sale never happened. Undo it</summary>
                <ActionForm action={cancelSaleAction.bind(null, id)} className="space-y-3 pb-2">
                  <p className="text-sm text-charcoal-soft">For a mis-tap or an order canceled before any money moved. {s.item_id ? "The item goes back in stock, " : ""}the order is canceled if nothing else is on it, and listings this sale closed are put back. If money was paid and given back, record a refund instead.</p>
                  {shipped && s.order_id && <Notice tone="amber">This order is marked shipped. Undo the sale only if the item never actually left.</Notice>}
                  <ReasonField label="Why are you undoing it?" />
                  <Submit variant="danger" className="w-full" confirm="Undo this sale? It leaves every report.">Undo this sale</Submit>
                </ActionForm>
              </details>
            )}
          </Card>
        </>
      )}
      <History rows={loaded.history} />
      <div className="mt-6 flex justify-center"><LinkButton variant="ghost" href="/sales">Back to all sales</LinkButton></div>
    </div>
  );
}

function History({ rows }: { rows: Awaited<ReturnType<typeof saleHistory>> }) {
  if (!rows.length) return null;
  return (
    <>
      <SectionTitle>History of this sale</SectionTitle>
      <ol className="space-y-2">
        {rows.map((r) => (
          <li key={r.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3"><span className="font-medium">{r.title}</span><time className="text-charcoal-soft" dateTime={new Date(r.at).toISOString()}>{fmtMomentTime(r.at)}</time></div>
            <div className="text-charcoal-soft">By {r.who}</div>
            {r.reason && <div className="mt-1 rounded-xl bg-ivory-deep px-2 py-1"><span className="text-charcoal-soft">Reason given: </span>{r.reason}</div>}
            {r.changes.length > 0 && <ul className="mt-1 space-y-0.5">{r.changes.map((c, i) => (
              <li key={i}><span className="text-charcoal-soft">{c.field}: </span>{c.before !== "" && c.after !== "" ? <><span className="line-through decoration-taupe">{c.before}</span><span aria-hidden> → </span><span className="sr-only"> changed to </span><span className="font-medium">{c.after}</span></> : c.after !== "" ? <span className="font-medium">{c.after}</span> : <span>was {c.before}</span>}</li>))}</ul>}
          </li>))}
      </ol>
    </>
  );
}
