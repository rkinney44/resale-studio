import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { EmptyState, LinkButton, Notice, PageHeader } from "@/components/ui";
import { getPickList } from "@/server/orders";
import { PickClient, type PickRow } from "./pick-client";

export const metadata = { title: "Picking list" };

export default async function PickPage() {
  const ctx = await requireUser();
  const list = await ctx.db((tx) => getPickList(tx));
  const urls = await fileUrls(list.all.map((l) => l.photo_path));
  const rows: PickRow[] = list.all.map((l, n) => ({
    saleId: l.sale_id, orderId: l.order_id, itemCode: l.item_code, name: l.display_name, detail: [l.brand, l.size, l.color].filter(Boolean).join(" · "),
    location: l.location_code, photoUrl: urls[n],
    orderLabel: `${l.channel_name ?? "Order"}${l.external_order_id ? ` ${l.external_order_id}` : ""}`,
    shipBy: l.ship_by ? new Date(l.ship_by).toISOString() : null, picked: !!l.pick_scanned_at,
  }));
  const canScan = can(ctx, "fulfill");
  return (
    <div>
      <PageHeader title="Picking list" subtitle="In walking order by shelf and bin. Scan each item as you pull it." back="/orders" />
      {!canScan && <div className="mb-4"><Notice tone="blush">Your account can see the picking list but can&apos;t check items off.</Notice></div>}
      {rows.length === 0
        ? <EmptyState title="Nothing to pick" body="Every waiting order has been picked. New orders will appear here." action={<LinkButton href="/orders?tab=picked" variant="secondary">See picked orders</LinkButton>} />
        : <PickClient rows={rows} canScan={canScan} />}
    </div>
  );
}
