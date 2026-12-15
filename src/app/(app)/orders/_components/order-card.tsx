import Link from "next/link";
import { Badge, Thumb } from "@/components/ui";
import { activeLines, ORDER_STATUS_LABEL, type Order } from "@/server/orders";
import { DeadlineChip, deadlineOf } from "./deadline";

/** One order on the list (photos are keyed by the line's sale id): photos, item numbers, shelf/bin in large type, order number, where it sold, deadline and packing notes. */
export function OrderCard({ order, photos }: { order: Order; photos: Record<string, string | null> }) {
  const open = ["awaiting_fulfillment", "picked", "packed"].includes(order.status);
  const lines = order.lines;
  const packed = activeLines(order).filter((l) => l.pack_scanned_at).length;
  return (
    <Link href={`/orders/${order.id}`} className="block rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4 shadow-[var(--shadow-soft)] transition hover:border-taupe active:scale-[0.995]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate font-medium">{order.external_order_id ? `Order ${order.external_order_id}` : "Order (no number)"}</div>
          <div className="text-sm text-charcoal-soft">{order.channel_name ?? "Sold elsewhere"}{order.buyer ? ` · ${order.buyer}` : ""}</div>
        </div>
        {open ? <DeadlineChip info={deadlineOf(order.ship_by)} /> : <Badge tone={order.status === "canceled" || order.status === "refunded" || order.status === "returned" ? "rose" : "sage"}>{ORDER_STATUS_LABEL[order.status]}</Badge>}
      </div>
      <ul className="mt-3 space-y-2">
        {lines.map((l) => (
          <li key={l.sale_id} className="flex items-center gap-3">
            <Thumb src={photos[l.sale_id]} alt={l.display_name} className="h-16 w-16 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="truncate">{l.display_name}</div>
              <div className="text-sm text-charcoal-soft">{l.item_code ?? "Any one of these"}{[l.size, l.color].filter(Boolean).length ? ` · ${[l.size, l.color].filter(Boolean).join(" · ")}` : ""}</div>
              {l.needs_unit && l.line_status === "completed" && <Badge tone="amber">Exact item not chosen yet</Badge>}
              {l.line_status !== "completed" && <Badge tone="rose">{l.line_status.replace(/_/g, " ")}</Badge>}
            </div>
            {open && (
              <div className="shrink-0 text-right">
                <div className="text-xs uppercase tracking-wide text-taupe-deep">Shelf/bin</div>
                <div className="font-display text-2xl leading-none">{l.needs_unit ? "Any" : l.location_code ?? "None"}</div>
              </div>
            )}
          </li>
        ))}
        {!lines.length && <li className="text-sm text-charcoal-soft">No items on this order.</li>}
      </ul>
      {order.packing_notes && <p className="mt-3 rounded-2xl bg-amber-soft px-3 py-2 text-sm text-[#8a6420]"><span className="font-semibold">Packing note:</span> {order.packing_notes}</p>}
      {open && lines.length > 0 && order.status !== "packed" && packed > 0 && <p className="mt-2 text-sm text-charcoal-soft">{packed} of {activeLines(order).length} scanned for packing</p>}
      {order.status === "shipped" && (order.carrier || order.tracking) && <p className="mt-2 text-sm text-charcoal-soft">{[order.carrier, order.tracking].filter(Boolean).join(" · ")}</p>}
    </Link>
  );
}
