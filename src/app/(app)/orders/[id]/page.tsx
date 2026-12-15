import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { Badge, Card, CardTitle, Notice, PageHeader, Thumb, buttonClass } from "@/components/ui";
import { activeLines, getOrder, ORDER_STATUS_LABEL } from "@/server/orders";
import { cancelOrderAction, markDeliveredAction } from "../actions";
import { ActionButton, Deadline } from "../_components/client";
import { LabelUpload, PackStep, ShipStep, ShippingCostForm } from "./order-client";

export const metadata = { title: "Order" };

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  const { id } = await params;
  const order = await ctx.db((tx) => getOrder(tx, id));
  if (!order) notFound();
  const urls = await fileUrls(order.lines.map((l) => l.photo_path));
  const canFulfill = can(ctx, "fulfill"), finance = can(ctx, "finance");
  const lines = activeLines(order);
  const open = ["awaiting_fulfillment", "picked", "packed"].includes(order.status);
  const packing = ["awaiting_fulfillment", "picked"].includes(order.status);
  const fmt = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : null);

  return (
    <div className="space-y-4">
      <PageHeader title={order.external_order_id ? `Order ${order.external_order_id}` : "Order"} back="/orders"
        subtitle={`${order.channel_name ?? "Sold elsewhere"}${order.buyer ? ` · ${order.buyer}` : ""}`} />
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={["canceled", "refunded", "returned"].includes(order.status) ? "rose" : order.status === "awaiting_fulfillment" ? "amber" : "sage"}>{ORDER_STATUS_LABEL[order.status]}</Badge>
        {open && <Deadline iso={order.ship_by ? new Date(order.ship_by).toISOString() : null} />}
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
                <div className="text-sm text-charcoal-soft">{l.item_code}{[l.brand, l.size, l.color].filter(Boolean).length ? ` · ${[l.brand, l.size, l.color].filter(Boolean).join(" · ")}` : ""}</div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {l.line_status !== "completed" && <Badge tone="rose">{l.line_status.replace(/_/g, " ")}</Badge>}
                  {l.pick_scanned_at && <Badge tone="sage">✓ Picked</Badge>}
                  {l.pack_scanned_at && <Badge tone="sage">✓ Scanned for packing</Badge>}
                </div>
                {ctx.canFin && <Link href={`/sales/${l.sale_id}`} className="mt-1 inline-block text-sm underline">Sale details, refund or return</Link>}
              </div>
              {open && <div className="shrink-0 text-right"><div className="text-xs uppercase tracking-wide text-taupe-deep">Shelf/bin</div><div className="font-display text-2xl leading-none">{l.location_code ?? "None"}</div></div>}
            </li>
          ))}
        </ul>
      </Card>

      {packing && canFulfill && lines.length > 0 && (
        <Card>
          <CardTitle>Pack it</CardTitle>
          <p className="mb-3 mt-1 text-sm text-charcoal-soft">Scan the label on each item as it goes in the box.</p>
          <PackStep orderId={order.id} lines={lines.map((l) => ({ itemCode: l.item_code, name: l.display_name, scanned: !!l.pack_scanned_at }))} />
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
    </div>
  );
}
