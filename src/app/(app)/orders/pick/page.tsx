import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { EmptyState, LinkButton, Notice, PageHeader } from "@/components/ui";
import { pickLines } from "@/server/fulfill";
import { deadlineOf } from "../_components/deadline";
import { FulfillScan, type FulfillLine } from "./fulfill-client";

export const metadata = { title: "Picking list" };

export default async function PickPage() {
  const ctx = await requireUser();
  const list = await ctx.db((tx) => pickLines(tx));
  const urls = await fileUrls(list.map((l) => l.photoPath));
  const lines: FulfillLine[] = list.map((l, n) => ({
    saleId: l.saleId, orderId: l.orderId, orderLabel: l.orderLabel, deadline: deadlineOf(l.shipBy).text, bound: l.bound, itemCode: l.itemCode, name: l.name,
    detail: [l.size, l.color].filter(Boolean).join(" · "), bins: l.bins, matching: l.matching, photoUrl: urls[n], picked: l.picked, packed: l.packed, canUnpick: false,
  }));
  const canScan = can(ctx, "fulfill");
  const open = lines.filter((l) => !l.picked || !l.bound).length;
  return (
    <div>
      <PageHeader title="Picking list" subtitle="In walking order by shelf and bin. Scan each item as you pull it." back="/orders" />
      {!canScan && <div className="mb-4"><Notice tone="blush">Your account can see the picking list but can&apos;t check items off.</Notice></div>}
      {lines.some((l) => !l.bound) && <div className="mb-4"><Notice tone="amber" title="Some lines say “any one of these”">Any matching item will do. Pull one from a bin shown, scan it, and that exact item is tied to the order.</Notice></div>}
      {open === 0
        ? <EmptyState title="Nothing to pick" body="Every waiting order has been picked. New orders will appear here." action={<LinkButton href="/orders?tab=picked" variant="secondary">See picked orders</LinkButton>} />
        : <FulfillScan lines={lines} mode="list" canScan={canScan} />}
    </div>
  );
}
