import Link from "next/link";
import { can, requireUser } from "@/lib/auth";
import { cn } from "@/lib/cn";
import { fileUrls } from "@/lib/storage";
import { fmtDate } from "@/lib/time";
import { Badge, EmptyState, LinkButton, PageHeader, Thumb } from "@/components/ui";
import { CONDITION_LABEL, getStockItems, LISTING_STATUS_LABEL, STOCK_BUCKETS, STOCK_BUCKET_LABEL, type StockBucket } from "@/server/listings";
import { Pager } from "../../listings/_pager";

export const metadata = { title: "Items" };
const UUID = /^[0-9a-f-]{36}$/i;
const TONE: Record<StockBucket, "sage" | "amber" | "blush" | "neutral" | "rose"> = { available: "sage", on_hold: "amber", reserved: "blush", sold: "neutral", returned: "amber", damaged: "rose", missing: "rose" };

export default async function StockItemsPage({ searchParams }: { searchParams: Promise<{ product?: string; variant?: string; show?: string; page?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const productId = sp.product && UUID.test(sp.product) ? sp.product : null;
  const variantId = sp.variant && UUID.test(sp.variant) ? sp.variant : null;
  const bucket = (STOCK_BUCKETS as readonly string[]).includes(sp.show ?? "") ? (sp.show as StockBucket) : null;
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const { list, head } = await ctx.db(async (tx) => ({
    list: await getStockItems(tx, { productId, variantId, bucket, page, pageSize: 30 }),
    head: productId ? (await tx<{ name: string; brand: string | null; size: string | null; color: string | null }[]>`
      select p.name, p.brand, nullif(v.size, '') as size, nullif(v.color, '') as color from products p left join variants v on v.id = ${variantId} and v.product_id = p.id where p.id = ${productId}`)[0] ?? null : null,
  }));
  const urls = await fileUrls(list.items.map((i) => i.photo_path));
  const link = (a: { show?: StockBucket | null; page?: number }) => {
    const p = new URLSearchParams({ product: productId ?? "none" });
    if (variantId) p.set("variant", variantId);
    const s = a.show === undefined ? bucket : a.show;
    if (s) p.set("show", s);
    if (a.page && a.page > 1) p.set("page", String(a.page));
    return `/stock/items?${p}`;
  };
  const title = head?.name ?? (productId ? "Items" : "Not matched to a product yet");
  const canInspect = can(ctx, "inventory");

  return (
    <div>
      <PageHeader title={title} subtitle={head ? [head.brand, head.size, head.color].filter(Boolean).join(" · ") || undefined : "Items added quickly, without product details"} back="/stock" />
      <nav aria-label="Show" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-2">
        {[null, ...STOCK_BUCKETS].map((b) => (
          <Link key={b ?? "all"} href={link({ show: b, page: 1 })} aria-current={bucket === b ? "page" : undefined}
            className={cn("flex h-11 shrink-0 items-center rounded-full px-4 text-sm font-medium transition", bucket === b ? "bg-charcoal text-ivory" : "border border-taupe-soft bg-paper hover:bg-ivory-deep")}>{b ? STOCK_BUCKET_LABEL[b] : "All"}</Link>
        ))}
      </nav>
      {list.items.length === 0
        ? <div className="mt-4"><EmptyState title={bucket ? `None are ${STOCK_BUCKET_LABEL[bucket].toLowerCase()}` : "No items here"} body="Try another filter, or go back to the full list." action={<LinkButton href="/stock" variant="secondary">Back to What&apos;s available</LinkButton>} /></div>
        : (
          <ul className="mt-3 space-y-2">
            {list.items.map((i, n) => (
              <li key={i.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
                <div className="flex items-center gap-3">
                  <Thumb src={urls[n]} alt={i.display_name} className="h-16 w-16 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <Link href={`/inventory/${i.item_code}`} className="font-medium underline">{i.item_code}</Link>
                    <div className="text-sm text-charcoal-soft">{[i.condition ? CONDITION_LABEL[i.condition] ?? i.condition : null, i.location_code ? `shelf/bin ${i.location_code}` : "no shelf on file"].filter(Boolean).join(" · ")}</div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      <Badge tone={TONE[i.bucket]}>{STOCK_BUCKET_LABEL[i.bucket]}</Badge>
                      {i.bucket === "available" && i.listings.every((l) => l.status !== "active") && <Badge tone="neutral">Not listed</Badge>}
                    </div>
                  </div>
                </div>
                {i.hold_reason && (
                  <p className="mt-2 rounded-xl bg-amber-soft px-3 py-2 text-sm text-[#8a6420]">
                    <span className="font-semibold">On hold:</span> {i.hold_reason}{i.hold_until ? `, until ${fmtDate(i.hold_until)}` : ""}. <Link href="/orders/hold" className="underline">Holds</Link>
                  </p>
                )}
                {i.defects && <p className="mt-2 text-sm"><span className="text-taupe-deep">Flaws:</span> {i.defects}</p>}
                {i.listings.length > 0 && (
                  <ul className="mt-2 space-y-1 text-sm">
                    {i.listings.map((l) => (
                      <li key={l.id} className="flex flex-wrap items-center gap-x-2">
                        <Link href={`/listings/${l.id}`} className="underline">{l.channel_name ?? "No place chosen yet"}</Link>
                        <span className={l.status === "delist_needed" ? "font-semibold text-rose" : "text-charcoal-soft"}>{LISTING_STATUS_LABEL[l.status] ?? l.status}</span>
                        {l.shared && <span className="text-charcoal-soft">· one listing for several</span>}
                        {l.paused && <span className="text-[#8a6420]">· paused there</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {(i.bucket === "returned" || i.bucket === "damaged") && canInspect && <Link href={`/stock/returns${i.bucket === "damaged" ? "?show=damaged" : ""}`} className="mt-2 inline-flex min-h-11 items-center text-sm font-medium text-sage-deep underline">{i.bucket === "returned" ? "Check this return in" : "Mended? Put it back in stock"}</Link>}
              </li>
            ))}
          </ul>
        )}
      <Pager page={list.page} pages={list.pages} total={list.total} noun={list.total === 1 ? "item" : "items"} href={(p) => link({ page: p })} />
    </div>
  );
}
