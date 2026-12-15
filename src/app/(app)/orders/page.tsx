import Link from "next/link";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { EmptyState, LinkButton, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { groupUpdateTasks, listUpdateTasks } from "@/server/listings";
import { DONE_STATUSES, listOrders, orderCounts } from "@/server/orders";
import { OrderCard } from "./_components/order-card";
import { UpdateInbox } from "./_components/update-inbox";

export const metadata = { title: "Orders" };

const TABS = [
  { key: "awaiting", label: "Awaiting", statuses: ["awaiting_fulfillment"] },
  { key: "picked", label: "Picked", statuses: ["picked"] },
  { key: "packed", label: "Packed", statuses: ["packed"] },
  { key: "shipped", label: "Shipped", statuses: ["shipped"] },
  { key: "done", label: "Done", statuses: [...DONE_STATUSES] },
] as const;

const EMPTY: Record<string, { title: string; body: string }> = {
  awaiting: { title: "Nothing waiting to ship", body: "New orders show up here as soon as a sale that needs shipping is recorded." },
  picked: { title: "Nothing picked right now", body: "Orders land here once every item has been pulled from its shelf." },
  packed: { title: "Nothing packed and waiting", body: "Packed orders wait here until they're marked shipped." },
  shipped: { title: "Nothing on its way", body: "Shipped orders stay here until they're marked delivered." },
  done: { title: "No finished orders yet", body: "Delivered, returned, refunded and canceled orders are kept here." },
};

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const ctx = await requireUser();
  const { tab: raw } = await searchParams;
  const tab = TABS.find((t) => t.key === raw) ?? TABS[0];
  const canFulfill = can(ctx, "fulfill");
  const { orders, counts, tasks } = await ctx.db(async (tx) => ({
    orders: await listOrders(tx, tab.statuses),
    counts: await orderCounts(tx),
    tasks: await listUpdateTasks(tx),
  }));
  const lines = orders.flatMap((o) => o.lines);
  const urls = await fileUrls([...lines.map((l) => l.photo_path), ...tasks.map((t) => t.photo_path)]);
  const photos: Record<string, string | null> = Object.fromEntries(lines.map((l, n) => [l.sale_id, urls[n]]));
  const taskPhotos: Record<string, string | null> = Object.fromEntries(tasks.map((t, n) => [t.id, urls[lines.length + n]]));
  const count = (statuses: readonly string[]) => statuses.reduce((s, k) => s + (counts[k] ?? 0), 0);

  return (
    <div>
      <PageHeader title="Orders" subtitle="Pick, pack and ship."
        action={can(ctx, "finance") ? <LinkButton href="/orders/new" variant="secondary" size="sm">New order</LinkButton> : undefined} />

      {tasks.length > 0 && <div className="mb-6 animate-pop"><UpdateInbox groups={groupUpdateTasks(tasks)} photos={taskPhotos} canFulfill={canFulfill} isAdmin={ctx.isAdmin} compact /></div>}

      {!canFulfill && <div className="mb-4"><Notice tone="blush">Your account can look at orders but not change them.</Notice></div>}

      <div className="grid grid-cols-2 gap-3">
        <LinkButton href="/orders/pick" size="lg" className="w-full">Picking list{counts.awaiting_fulfillment ? ` (${counts.awaiting_fulfillment})` : ""}</LinkButton>
        <LinkButton href="/orders/hold" size="lg" variant="secondary" className="w-full">Holds</LinkButton>
      </div>
      <p className="mt-3 text-center text-sm"><Link href="/stock" className="underline">What&apos;s available</Link> shows every item: available, on hold, sold, returned and damaged.</p>

      <nav aria-label="Order status" className="-mx-4 mt-5 flex gap-2 overflow-x-auto px-4 pb-2">
        {TABS.map((t) => (
          <Link key={t.key} href={t.key === "awaiting" ? "/orders" : `/orders?tab=${t.key}`} aria-current={t.key === tab.key ? "page" : undefined}
            className={cn("flex h-11 shrink-0 items-center rounded-full px-4 text-sm font-medium transition", t.key === tab.key ? "bg-charcoal text-ivory" : "border border-taupe-soft bg-paper text-charcoal hover:bg-ivory-deep")}>
            {t.label}<span className="ml-2 tabular-nums opacity-80">{count(t.statuses)}</span>
          </Link>
        ))}
      </nav>

      <SectionTitle>{tab.key === "done" ? "Delivered, returned, refunded and canceled" : tab.label}</SectionTitle>
      {orders.length === 0
        ? <EmptyState title={EMPTY[tab.key].title} body={EMPTY[tab.key].body} />
        : <div className="space-y-3">{orders.map((o) => <OrderCard key={o.id} order={o} photos={photos} />)}</div>}
      {tab.key !== "done" && orders.length > 1 && <p className="mt-3 text-center text-xs text-taupe-deep">Soonest ship-by date first.</p>}
    </div>
  );
}
