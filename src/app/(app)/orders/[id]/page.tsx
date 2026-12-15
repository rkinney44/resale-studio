import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { Badge, Card, CardTitle, Notice, PageHeader, Thumb, buttonClass } from "@/components/ui";
import { fmtDate, fmtDateTime } from "@/lib/time";
import { activeLines, getOrder, ORDER_STATUS_LABEL, orderHistory, stepsBack } from "@/server/orders";
import { cancelOrderAction, markDeliveredAction } from "../actions";
import { ActionButton } from "../_components/client";
import { DeadlineChip, deadlineOf } from "../_components/deadline";
import { AddItem, EditOrder, LabelUpload, RemoveLine, ShipStep, ShippingCostForm, StepBack } from "./order-client";
import { pickLines } from "@/server/fulfill";
import { FulfillScan, type FulfillLine } from "../pick/fulfill-client";

export const metadata = { title: "Order" };

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  const { id } = await params;
  const found = await ctx.db(async (tx) => { const o = await getOrder(tx, id); return o ? { order: o, history: await orderHistory(tx, id), pick: await pickLines(tx, { orderId: id }) } : null; });
  if (!found) notFound();
  const { order, history, pick } = found;
  const urls = await fileUrls(order.lines.map((l) => l.photo_path));
  const pickUrls = await fileUrls(pick.map((l) => l.photoPath));
  const packLines: FulfillLine[] = pick.map((l, n) => ({ saleId: l.saleId, orderId: l.orderId, orderLabel: l.orderLabel, deadline: null, bound: l.bound, itemCode: l.itemCode, name: l.name,
    detail: [l.size, l.color].filter(Boolean).join(" · "), bins: l.bins, matching: l.matching, photoUrl: pickUrls[n], picked: l.picked, packed: l.packed, canUnpick: !!l.productId }));
  const canFulfill = can(ctx, "fulfill"), finance = can(ctx, "finance");
  const lines = activeLines(order), unchosen = lines.filter((l) => l.needs_unit);
  const open = ["awaiting_fulfillment", "picked", "packed"].includes(order.status);
  const packing = ["awaiting_fulfillment", "picked"].includes(order.status);
  const fmt = (d: Date | null) => (d ? fmtDate(d) : null);
  const back = canFulfill ? stepsBack(order.status) : [];
  const editable = order.status !== "canceled" && canFulfill;

  return (
    <div className="space-y-4">
      <PageHeader title={order.external_order_id ? `Order ${order.external_order_id}` : "Order"} back="/orders"
        subtitle={`${order.channel_name ?? "Sold elsewhere"}${order.buyer ? ` · ${order.buyer}` : ""}`} />
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={["canceled", "refunded", "returned"].includes(order.status) ? "rose" : order.status === "awaiting_fulfillment" ? "amber" : "sage"}>{ORDER_STATUS_LABEL[order.status]}</Badge>
        {open && <DeadlineChip info={deadlineOf(order.ship_by)} />}
        <span className="text-sm text-charcoal-soft">Ordered {fmt(order.ordered_at)}</span>
      </div>
      {order.packing_notes && <Notice tone="amber" title="Packing note">{order.packing_notes}</Notice>}

      <Card>
        <CardTitle>{order.lines.length === 1 ? "1 item" : `${order.lines.length} items`}</CardTitle>
        <ul className="mt-3 space-y-3">
          {order.lines.map((l, n) => (
            <li key={l.sale_id} className="flex items-center gap-3">
              <Thumb src={urls[n]} alt={l.display_name} className="h-20 w-20 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{l.display_name}</div>
                <div className="text-sm text-charcoal-soft">{l.item_code ?? "Any one of these"}{[l.brand, l.size, l.color].filter(Boolean).length ? ` · ${[l.brand, l.size, l.color].filter(Boolean).join(" · ")}` : ""}</div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {l.line_status !== "completed" && <Badge tone="rose">{l.line_status.replace(/_/g, " ")}</Badge>}
                  {l.needs_unit && l.line_status === "completed" && <Badge tone="amber">Exact item not chosen yet</Badge>}
                  {l.pick_scanned_at && <Badge tone="sage">✓ Picked</Badge>}
                  {l.pack_scanned_at && <Badge tone="sage">✓ Scanned for packing</Badge>}
                </div>
                {ctx.canFin && <Link href={`/sales/${l.sale_id}`} className="mt-1 inline-block text-sm underline">Sale details, refund or return</Link>}
                {open && finance && l.line_status === "completed" && <RemoveLine orderId={order.id} saleId={l.sale_id} itemCode={l.item_code ?? "This line"} last={lines.length === 1} />}
              </div>
              {open && <div className="shrink-0 text-right"><div className="text-xs uppercase tracking-wide text-taupe-deep">Shelf/bin</div><div className="font-display text-2xl leading-none">{l.needs_unit ? "Any" : l.location_code ?? "None"}</div></div>}
            </li>
          ))}
        </ul>
        {open && finance && <div className="mt-4 border-t border-taupe-soft pt-4"><AddItem orderId={order.id} needsRescan={order.status !== "awaiting_fulfillment"} /></div>}
      </Card>

      {packing && canFulfill && lines.length > 0 && (
        <Card>
          <CardTitle>Pack it</CardTitle>
          <p className="mb-3 mt-1 text-sm text-charcoal-soft">Scan the label on each item as it goes in the box.{unchosen.length ? " Lines that sold as “one of these” take whichever matching item you scan, and that item is then tied to this order." : ""}</p>
          <FulfillScan lines={packLines} mode="pack" orderId={order.id} canScan={canFulfill} />
        </Card>
      )}
      {packing && lines.length === 0 && <Notice tone="blush">Nothing on this order still needs to ship.</Notice>}

      {(open || order.has_label) && (
        <Card>
          <CardTitle>Shipping label</CardTitle>
          {order.has_label ? (
            <div className="mt-2 space-y-3">
              <p className="text-sm text-charcoal-soft">{ctx.canFin ? "A label file is attached to this order." : "Label attached by the owner."}</p>
              <div className="flex flex-wrap gap-2">
                <a href={`/api/orders/${order.id}/label?print=1`} target="_blank" rel="noreferrer" className={buttonClass("primary", "md")}>Print label</a>
                <a href={`/api/orders/${order.id}/label`} target="_blank" rel="noreferrer" className={buttonClass("secondary", "md")}>Open file</a>
                <a href={`/api/labels/shipping?order=${order.id}`} target="_blank" rel="noreferrer" className={buttonClass("secondary", "md")}>Print as 4 x 6</a>
              </div>
              <p className="text-xs text-taupe-deep">Print opens the label so you can send it to the Rollo. Choose the Rollo and 4 × 6 inch paper in the print window. Printing from this app to a Rollo still needs testing with your printer.</p>
            </div>
          ) : (
            <p className="mt-2 text-sm text-charcoal-soft">No label attached yet.{finance ? "" : " The owner adds the label file."}</p>
          )}
          {finance && <div className="mt-3"><LabelUpload orderId={order.id} hasLabel={order.has_label} /></div>}
          <p className="mt-3 text-xs text-taupe-deep">This app doesn&apos;t buy or create shipping labels. Make the label on the marketplace where the item sold, save it as a PDF or image, and add it here. Fetching labels from marketplaces automatically isn&apos;t available: that needs an authorized connection, and none is set up.</p>
        </Card>
      )}

      {order.status === "packed" && canFulfill && (
        <Card><CardTitle>Ship it</CardTitle><div className="mt-3"><ShipStep orderId={order.id} canCost={finance} /></div></Card>
      )}

      {order.status === "shipped" && (
        <Card>
          <CardTitle>On its way</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">Shipped {fmt(order.shipped_at)}{order.carrier ? ` with ${order.carrier}` : ""}{order.tracking ? ` · tracking ${order.tracking}` : ""}</p>
          {canFulfill && <ActionButton action={markDeliveredAction.bind(null, order.id)} size="lg" className="w-full" wrapClassName="mt-3">Mark delivered</ActionButton>}
          {finance && <div className="mt-4 border-t border-taupe-soft pt-4"><ShippingCostForm orderId={order.id} /></div>}
        </Card>
      )}
      {order.status === "delivered" && <Notice tone="sage" title="Delivered">Delivered {fmt(order.delivered_at)}{order.carrier ? ` · ${order.carrier}` : ""}{order.tracking ? ` · ${order.tracking}` : ""}</Notice>}
      {["returned", "refunded"].includes(order.status) && <Notice tone="blush" title={ORDER_STATUS_LABEL[order.status]}>{ctx.canFin ? "The refund details are on each sale's page." : "This order was refunded or returned."}</Notice>}
      {order.status === "canceled" && <Notice tone="blush" title="Canceled">This order was canceled and its items went back to being available.</Notice>}

      {open && finance && (
        <Card>
          <CardTitle>Cancel this order</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">Use this when the buyer cancels before it ships. The sale is removed from your money reports and the items become available again.</p>
          <ActionButton action={cancelOrderAction.bind(null, order.id)} variant="danger" wrapClassName="mt-3"
            confirm="Cancel this order? Its sales will be canceled and the items put back as available. Make sure the order is also canceled on the marketplace.">Cancel order</ActionButton>
        </Card>
      )}
      {open && !canFulfill && <Notice tone="blush">Your account can look at this order but not change it.</Notice>}

      {editable && (
        <Card>
          <CardTitle>Fix this order&apos;s details</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">{ctx.isAdmin ? "Buyer, order number, ship-by date, packing note, carrier and tracking can all be corrected. Each change is kept in the history below." : "You can correct the packing note, carrier and tracking. The owner changes the buyer, order number and ship-by date."}</p>
          <div className="mt-3">
            <EditOrder orderId={order.id} all={ctx.isAdmin} initial={{
              buyer: order.buyer ?? "", externalOrderId: order.external_order_id ?? "", shipByDate: order.ship_by_date ?? "",
              packingNotes: order.packing_notes ?? "", carrier: order.carrier ?? "", tracking: order.tracking ?? "",
            }} />
          </div>
        </Card>
      )}

      {back.length > 0 && (
        <Card>
          <CardTitle>Move this order back a step</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">For when a step was tapped by mistake. Items follow the order, and the scans for the steps you undo have to be done again. Say why, so the history makes sense later.</p>
          <div className="mt-3"><StepBack orderId={order.id} current={ORDER_STATUS_LABEL[order.status]} options={back.map((b) => ({ value: b, label: ORDER_STATUS_LABEL[b] }))} /></div>
          {["shipped", "delivered"].includes(order.status) && <p className="mt-2 text-xs text-taupe-deep">A shipping cost that was already recorded stays on the sale. {ctx.canFin ? "Change it from the sale's page if it was wrong." : "The owner can change it."}</p>}
        </Card>
      )}
      {!back.length && canFulfill && ["returned", "refunded", "canceled"].includes(order.status) && (
        <p className="text-sm text-charcoal-soft">A {ORDER_STATUS_LABEL[order.status].toLowerCase()} order isn&apos;t moved back from here. {ctx.canFin ? "Refunds and returns are corrected on each sale's page." : "The owner corrects refunds and returns."}</p>
      )}

      <Card>
        <CardTitle>Changes</CardTitle>
        {history.length === 0 ? <p className="mt-2 text-sm text-charcoal-soft">No changes recorded yet. Orders created before the history was switched on start their history at the next change.</p> : (
          <ol className="mt-3 space-y-3">
            {history.map((h, n) => (
              <li key={n} className="border-l-2 border-taupe-soft pl-3 text-sm">
                <div className="text-xs text-taupe-deep">{fmtDateTime(h.at)} · {h.who}</div>
                {h.lines.map((line) => <div key={line}>{line}</div>)}
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}
