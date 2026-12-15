import Link from "next/link";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { EmptyState, LinkButton, Notice, PageHeader, SectionTitle, Thumb } from "@/components/ui";
import { DONE_STATUSES, listDelistTasks, listOrders, orderCounts } from "@/server/orders";
import { completeDelistAction } from "./actions";
import { ActionButton } from "./_components/client";
import { OrderCard } from "./_components/order-card";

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
    tasks: await listDelistTasks(tx),
  }));
  const lines = orders.flatMap((o) => o.lines);
  const urls = await fileUrls([...lines.map((l) => l.photo_path), ...tasks.map((t) => t.photo_path)]);
  const photos: Record<string, string | null> = Object.fromEntries(lines.map((l, n) => [l.item_id, urls[n]]));
  const taskPhotos = urls.slice(lines.length);
  const count = (statuses: readonly string[]) => statuses.reduce((s, k) => s + (counts[k] ?? 0), 0);

  return (
    <div>
      <PageHeader title="Orders" subtitle="Pick, pack and ship."
        action={can(ctx, "finance") ? <LinkButton href="/orders/new" variant="secondary" size="sm">New order</LinkButton> : undefined} />

      {tasks.length > 0 && (
        <section aria-labelledby="takedown" className="mb-6 rounded-[var(--radius-card)] border-2 border-rose bg-rose-soft p-4 animate-pop">
          <h2 id="takedown" className="font-display text-xl text-rose">Take these down now</h2>
          <p className="mt-1 text-sm">These sold somewhere else but are still listed. Remove each listing on that marketplace so it can&apos;t sell twice, then tap the button.</p>
          <ul className="mt-3 space-y-3">
            {tasks.map((t, n) => (
              <li key={t.id} className="flex flex-wrap items-center gap-3 rounded-2xl bg-paper p-3">
                <Thumb src={taskPhotos[n]} alt={t.display_name ?? "Item"} className="h-14 w-14 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{t.item_code ?? "Item"} · {t.display_name ?? t.title}</div>
                  <div className="text-sm">Still listed on <span className="font-semibold">{t.channel_name ?? "another marketplace"}</span>{t.external_id ? ` (listing ${t.external_id})` : ""}</div>
                  {t.external_url && /^https:\/\//i.test(t.external_url) && <a href={t.external_url} target="_blank" rel="noreferrer noopener" className="text-sm underline">Open that listing</a>}
                </div>
                {canFulfill && <ActionButton action={completeDelistAction.bind(null, t.id)} variant="danger" wrapClassName="w-full sm:w-auto" className="w-full">Done, I removed it</ActionButton>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {!canFulfill && <div className="mb-4"><Notice tone="blush">Your account can look at orders but not change them.</Notice></div>}

      <div className="grid grid-cols-2 gap-3">
        <LinkButton href="/orders/pick" size="lg" className="w-full">Picking list{counts.awaiting_fulfillment ? ` (${counts.awaiting_fulfillment})` : ""}</LinkButton>
        <LinkButton href="/orders/hold" size="lg" variant="secondary" className="w-full">Holds</LinkButton>
      </div>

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
