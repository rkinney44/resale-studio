import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { cn } from "@/lib/cn";
import { Badge, Button, EmptyState, Input, LinkButton, Notice, PageHeader, Select, Stat } from "@/components/ui";
import { listChannels } from "@/server/channels";
import { availabilityTotals, countUpdateTasks, getAvailability, STOCK_BUCKETS, type StockBucket, type StockRow } from "@/server/listings";
import { Pager } from "../listings/_pager";

export const metadata = { title: "What's available" };

type Show = StockBucket | "listed" | "not_listed";
const FILTERS: { key: Show | "all"; label: string }[] = [
  { key: "all", label: "Everything" }, { key: "available", label: "Available" }, { key: "not_listed", label: "Not listed yet" }, { key: "listed", label: "Listed" },
  { key: "on_hold", label: "On hold" }, { key: "reserved", label: "Sold, to ship" }, { key: "sold", label: "Shipped" },
  { key: "returned", label: "Returned" }, { key: "damaged", label: "Damaged" }, { key: "missing", label: "Missing" },
];
const isShow = (v: string | undefined): v is Show => !!v && (v === "listed" || v === "not_listed" || (STOCK_BUCKETS as readonly string[]).includes(v));
const UUID = /^[0-9a-f-]{36}$/i;

/** One number with its label; zero counts are left out by the caller. The label carries the meaning, never color alone. */
function Count({ n, label, tone }: { n: number; label: string; tone?: "sage" | "amber" | "rose" | "blush" | "neutral" }) {
  return <Badge tone={tone ?? "neutral"}><span className="tabular-nums font-semibold">{n}</span>&nbsp;{label}</Badge>;
}

function itemsHref(r: Pick<StockRow, "product_id" | "variant_id">, bucket?: string) {
  const p = new URLSearchParams({ product: r.product_id ?? "none" });
  if (r.variant_id) p.set("variant", r.variant_id);
  if (bucket) p.set("show", bucket);
  return `/stock/items?${p}`;
}

export default async function StockPage({ searchParams }: { searchParams: Promise<{ q?: string; show?: string; place?: string; page?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const q = (sp.q ?? "").trim().slice(0, 80);
  const show = isShow(sp.show) ? sp.show : null;
  const place = sp.place && UUID.test(sp.place) ? sp.place : null;
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  // Counted, searched, filtered and paged by the database. No costs or prices are read for this screen.
  const { list, totals, channels, updates } = await ctx.db(async (tx) => ({
    list: await getAvailability(tx, { q, bucket: show, channelId: place, page, pageSize: 20 }),
    totals: await availabilityTotals(tx),
    channels: (await listChannels(tx)).filter((c) => c.account_status !== "historical"),
    updates: await countUpdateTasks(tx),
  }));
  const link = (a: { show?: Show | null; page?: number; q?: string; place?: string | null }) => {
    const p = new URLSearchParams();
    const s = a.show === undefined ? show : a.show, query = a.q === undefined ? q : a.q, pl = a.place === undefined ? place : a.place;
    if (query) p.set("q", query);
    if (s) p.set("show", s);
    if (pl) p.set("place", pl);
    if (a.page && a.page > 1) p.set("page", String(a.page));
    const str = p.toString();
    return str ? `/stock?${str}` : "/stock";
  };
  const filtered = !!(q || show || place);

  return (
    <div>
      <PageHeader title="What's available" subtitle="Every item you have, in one place: what can be sold, what's promised, and what needs a look." />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Available to sell" value={totals.available} sub={`${totals.listed} listed, ${totals.available - totals.listed} not listed yet`} tone="sage" href={link({ show: "available", page: 1 })} />
        <Stat label="On hold" value={totals.on_hold} sub="Set aside, not for sale" href={link({ show: "on_hold", page: 1 })} />
        <Stat label="Sold, waiting to ship" value={totals.reserved + totals.unchosen} sub={totals.unchosen ? `${totals.unchosen} with the exact item not chosen yet` : "Promised to an order"} href={link({ show: "reserved", page: 1 })} />
        <Stat label="Returned, to check" value={totals.returned} sub={totals.damaged ? `${totals.damaged} damaged` : "Nothing damaged"} tone={totals.returned ? "amber" : undefined} href="/stock/returns" />
      </div>
      {(totals.missing > 0 || totals.sold > 0) && (
        <p className="mt-2 text-sm text-charcoal-soft">
          {totals.sold} sold and shipped{totals.missing ? <> · <Link href={link({ show: "missing", page: 1 })} className="underline">{totals.missing} missing</Link></> : null}
        </p>
      )}

      {updates.total > 0 && (
        <Link href="/listings/tasks" className={cn("mt-4 flex min-h-14 items-center justify-between gap-3 rounded-[var(--radius-card)] border-2 px-4 py-3", updates.urgent ? "border-rose bg-rose-soft text-rose" : "border-taupe-soft bg-paper")}>
          <span><span className="font-display text-lg">Listings to update now</span><br /><span className="text-sm">{updates.total === 1 ? "1 change" : `${updates.total} changes`} to make on a marketplace{updates.urgent ? `, ${updates.urgent} urgent` : ""}</span></span>
          <span aria-hidden className="text-2xl">›</span>
        </Link>
      )}
      {totals.returned > 0 && <div className="mt-3"><Notice tone="amber" title={totals.returned === 1 ? "1 returned item needs a look" : `${totals.returned} returned items need a look`}>A returned item can&apos;t be sold again until it&apos;s been checked. <Link href="/stock/returns" className="underline">Check returns in</Link></Notice></div>}

      <form action="/stock" method="get" role="search" className="mt-5 space-y-2">
        <div className="flex gap-2">
          <Input name="q" defaultValue={q} placeholder="Search by name, brand, size, color or item number" aria-label="Search your items" className="min-w-0 flex-1" enterKeyHint="search" />
          <Button type="submit" variant="secondary">Search</Button>
        </div>
        {show && <input type="hidden" name="show" value={show} />}
        <label className="flex items-center gap-2 text-sm">
          <span className="shrink-0 text-charcoal-soft">Listed on</span>
          <Select name="place" defaultValue={place ?? ""} aria-label="Only items listed on this marketplace">
            <option value="">Any place, or nowhere</option>
            {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </label>
      </form>

      <nav aria-label="Show" className="-mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-2">
        {FILTERS.map((f) => {
          const on = f.key === "all" ? !show : show === f.key;
          return (
            <Link key={f.key} href={link({ show: f.key === "all" ? null : f.key, page: 1 })} aria-current={on ? "page" : undefined}
              className={cn("flex h-11 shrink-0 items-center rounded-full px-4 text-sm font-medium transition", on ? "bg-charcoal text-ivory" : "border border-taupe-soft bg-paper hover:bg-ivory-deep")}>{f.label}</Link>
          );
        })}
      </nav>
      {filtered && <p className="mt-1 text-sm text-charcoal-soft">{list.total === 1 ? "1 product matches" : `${list.total} products match`}. <Link href="/stock" className="underline">Show everything</Link></p>}

      {list.rows.length === 0
        ? <div className="mt-4">{filtered
            ? <EmptyState title="Nothing matches" body="Try a different search, or show everything." action={<LinkButton href="/stock" variant="secondary">Show everything</LinkButton>} />
            : <EmptyState title="No items yet" body="Once items are added, each product shows here with how many are available, on hold, sold, returned or damaged." action={<LinkButton href="/add">Add items</LinkButton>} />}</div>
        : (
          <ul className="mt-3 space-y-3">
            {list.rows.map((r) => {
              const places = Object.entries(r.listed_by).sort((a, b) => a[0].localeCompare(b[0]));
              return (
                <li key={`${r.product_id}:${r.variant_id}`} className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4 shadow-[var(--shadow-soft)]">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium">{r.name}</div>
                      <div className="text-sm text-charcoal-soft">{[r.brand, r.size, r.color].filter(Boolean).join(" · ") || (r.product_id ? "One size or color" : "Items added quickly, without product details")}</div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="font-display text-3xl leading-none tabular-nums">{r.available}</div>
                      <div className="text-xs uppercase tracking-wide text-taupe-deep">available</div>
                    </div>
                  </div>
                  <div className="mt-3 text-sm">
                    {r.available === 0 ? <span className="text-charcoal-soft">None available to sell right now.</span>
                      : r.listed === 0 ? <span>None of these are listed anywhere yet.</span>
                      : <span><span className="font-medium">Listed:</span> {places.map(([name, n]) => `${name} ${n}`).join(", ")}{r.not_listed > 0 ? ` · ${r.not_listed} not listed yet` : ""}</span>}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {r.on_hold > 0 && <Count n={r.on_hold} label="on hold" tone="amber" />}
                    {r.reserved > 0 && <Count n={r.reserved} label="sold, waiting to ship" tone="blush" />}
                    {r.unchosen > 0 && <Count n={r.unchosen} label="sold, exact item not chosen yet" tone="amber" />}
                    {r.sold > 0 && <Count n={r.sold} label="sold and shipped" />}
                    {r.returned > 0 && <Count n={r.returned} label="returned, to check" tone="amber" />}
                    {r.damaged > 0 && <Count n={r.damaged} label="damaged" tone="rose" />}
                    {r.missing > 0 && <Count n={r.missing} label="missing" tone="rose" />}
                  </div>
                  <Link href={itemsHref(r, show && show !== "listed" && show !== "not_listed" ? show : undefined)} className="mt-3 inline-flex min-h-11 items-center text-sm font-medium text-sage-deep underline">
                    See {r.total === 1 ? "the item" : `all ${r.total} items`} and where each is listed
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      <Pager page={list.page} pages={list.pages} total={list.total} noun={list.total === 1 ? "product" : "products"} href={(p) => link({ page: p })} />
      <p className="mt-6 text-xs text-taupe-deep">“Available” means in stock or listed, not on hold, and not already promised to a sale that is waiting for its exact item to be chosen. An item listed in two places counts once as available and once under each place. Donated, disposed and removed items aren&apos;t counted here. There is no money on this screen.</p>
    </div>
  );
}
