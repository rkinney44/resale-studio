import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { Badge, Button, EmptyState, Input, LinkButton, Money, Notice, PageHeader, Row, SectionTitle, Thumb } from "@/components/ui";
import { BUCKET_LABEL, countUpdateTasks, getQueuePage, LISTING_STATUS_LABEL, listListingsPage, queueCounts, readyGroups, type Bucket } from "@/server/listings";
import { Pager } from "./_pager";

export const metadata = { title: "Listings" };

const BUCKETS: Bucket[] = ["ready", "photos", "info", "cost", "price", "eligibility"];
const EMPTY: Record<Bucket, { title: string; body: string }> = {
  ready: { title: "Nothing ready to list yet", body: "Items show up here once they have photos, product details, a price and a place to sell them. The other tabs show what each item still needs." },
  photos: { title: "No items are missing photos", body: "Every unlisted item in stock has photos." },
  info: { title: "No items are missing product info", body: "Every unlisted item in stock is matched to a product and has a condition." },
  cost: { title: "No items are missing a cost", body: "Every unlisted item in stock has a known cost." },
  price: { title: "No items are missing a price", body: "Every unlisted item in stock has a price on its product or on a draft." },
  eligibility: { title: "No marketplace issues", body: "Nothing is held up by a marketplace's status or photo rules." },
};
const NEXT_STEP: Partial<Record<Bucket, string>> = {
  photos: "Take photos from the Photos screen, then come back.", info: "Open the item to match it to a product and set its condition.",
  cost: "Costs come from purchases. An item can still be listed without one, but its profit can't be estimated.", price: "Start a draft and set a price there, or add a usual price to the product.",
  eligibility: "Check the place under Where I Sell, or add the item's own photos.",
};
const PAGE_SIZE = 25;

export default async function ListingsPage({ searchParams }: { searchParams: Promise<{ show?: string; page?: string; q?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const buckets = BUCKETS.filter((b) => b !== "cost" || ctx.canFin);
  const view = sp.show === "drafts" || sp.show === "listed" ? sp.show : buckets.includes(sp.show as Bucket) ? (sp.show as Bucket) : "ready";
  const isBucket = view !== "drafts" && view !== "listed";
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const q = (sp.q ?? "").trim().slice(0, 80);

  // Only the page being looked at is loaded; the tab counts are counted by the database.
  const data = await ctx.db(async (tx) => {
    const queue = isBucket ? await getQueuePage(tx, ctx.canFin, { bucket: view, q, page, pageSize: PAGE_SIZE }) : null;
    return {
      queue,
      counts: queue?.counts ?? await queueCounts(tx, ctx.canFin),
      listed: !isBucket ? await listListingsPage(tx, view === "drafts" ? ["draft", "ready"] : ["active", "delist_needed"], { page, pageSize: PAGE_SIZE }) : null,
      nDrafts: (await tx`select count(*)::int as n from listings where status in ('draft','ready')`)[0].n as number,
      nLive: (await tx`select count(*)::int as n from listings where status in ('active','delist_needed')`)[0].n as number,
      multi: view === "ready" && !q && ctx.isAdmin ? await readyGroups(tx, ctx.canFin) : [],
      updates: await countUpdateTasks(tx),
    };
  });
  const { queue, counts, listed, nDrafts, nLive, multi, updates } = data;
  const shown = queue?.items ?? [];
  const urls = await fileUrls(isBucket ? shown.map((i) => i.photo_path) : (listed?.rows ?? []).map((l) => l.photo_path));
  const link = (show: string, p = 1, query = q) => {
    const params = new URLSearchParams();
    if (show !== "ready") params.set("show", show);
    if (query && show !== "drafts" && show !== "listed") params.set("q", query);
    if (p > 1) params.set("page", String(p));
    const s = params.toString();
    return s ? `/listings?${s}` : "/listings";
  };

  const tab = (key: string, label: string, n: number) => (
    <Link key={key} href={link(key)} aria-current={view === key ? "page" : undefined}
      className={cn("flex h-11 shrink-0 items-center rounded-full px-4 text-sm font-medium transition", view === key ? "bg-charcoal text-ivory" : "border border-taupe-soft bg-paper hover:bg-ivory-deep")}>
      {label}<span className="ml-2 tabular-nums opacity-80">{n}</span>
    </Link>
  );

  return (
    <div>
      <PageHeader title="Listings" subtitle="What's ready to list, and what each item still needs."
        action={ctx.canFin ? <LinkButton href="/listings/pricing" variant="secondary" size="sm">Pricing rules</LinkButton> : undefined} />

      {updates.total > 0 && (
        <Link href="/listings/tasks" className={cn("mb-4 flex min-h-14 items-center justify-between gap-3 rounded-[var(--radius-card)] border-2 px-4 py-3", updates.urgent ? "border-rose bg-rose-soft text-rose" : "border-taupe-soft bg-paper")}>
          <span><span className="font-display text-lg">Listings to update now</span><br />
            <span className="text-sm">{updates.total === 1 ? "1 change" : `${updates.total} changes`} to make on a marketplace{updates.urgent ? `, ${updates.urgent} urgent` : ""}{updates.overdue ? `, ${updates.overdue} waiting over an hour` : ""}</span></span>
          <span aria-hidden className="text-2xl">›</span>
        </Link>
      )}

      <nav aria-label="Listing preparation" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-2">
        {buckets.map((b) => tab(b, BUCKET_LABEL[b], counts[b]))}
        {tab("drafts", "Drafts", nDrafts)}
        {tab("listed", "Listed now", nLive)}
      </nav>

      {isBucket && queue && (
        <>
          <form action="/listings" method="get" role="search" className="mt-3 flex gap-2">
            {view !== "ready" && <input type="hidden" name="show" value={view} />}
            <Input name="q" defaultValue={q} placeholder="Search by name, brand or item number" aria-label="Search the queue" className="min-w-0 flex-1" enterKeyHint="search" />
            <Button type="submit" variant="secondary">Search</Button>
          </form>
          {q && <p className="mt-2 text-sm text-charcoal-soft">Showing matches for “{q}”. <Link href={link(view, 1, "")} className="underline">Clear search</Link></p>}

          <SectionTitle>{BUCKET_LABEL[view]}</SectionTitle>
          {NEXT_STEP[view] && shown.length > 0 && <p className="mb-3 text-sm text-charcoal-soft">{NEXT_STEP[view]}</p>}
          {multi.length > 0 && (
            <div className="mb-3 space-y-2">
              {multi.map((g) => (
                <Notice key={`${g.productId}:${g.variantId}`} tone="blush">
                  You have {g.n} identical: {g.name}. <Link className="underline" href={`/listings/new?product=${g.productId}${g.variantId ? `&variant=${g.variantId}` : ""}&qty=${g.n}`}>List them together</Link> where a place allows one listing for several.
                </Notice>
              ))}
            </div>
          )}
          {shown.length === 0
            ? (q ? <EmptyState title="Nothing matches that search" body="Try fewer letters, or the item number from the label." action={<LinkButton href={link(view, 1, "")} variant="secondary">Clear search</LinkButton>} />
                 : <EmptyState title={EMPTY[view].title} body={EMPTY[view].body} />)
            : (
              <div className="space-y-2">
                {shown.map((i, n) => {
                  const draft = i.drafts[0];
                  return (
                    <Row key={i.id} href={draft ? `/listings/${draft.id}` : ctx.isAdmin ? `/listings/new?item=${i.id}` : `/inventory/${i.item_code}`}>
                      <Thumb src={urls[n]} alt={i.display_name} className="h-16 w-16 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{i.display_name}</div>
                        <div className="text-sm text-charcoal-soft">{i.item_code}{[i.brand, i.size, i.color].filter(Boolean).length ? ` · ${[i.brand, i.size, i.color].filter(Boolean).join(" · ")}` : ""}</div>
                        {view !== "ready" && <ul className="mt-1 text-sm text-[#8a6420]">{i.issues.map((s) => <li key={s}>{s}</li>)}</ul>}
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          {draft && <Badge tone="blush">{draft.status === "ready" ? "Approved, ready to post" : "Draft started"}</Badge>}
                          {view === "ready" && i.buckets.includes("cost") && <Badge tone="amber">Cost unknown</Badge>}
                        </div>
                      </div>
                      <span className="shrink-0 text-sm font-medium text-sage-deep">{draft ? "Open draft" : ctx.isAdmin ? "Start a draft" : "View"}</span>
                    </Row>
                  );
                })}
              </div>
            )}
          <Pager page={queue.page} pages={queue.pages} total={queue.total} noun={queue.total === 1 ? "item" : "items"} href={(p) => link(view, p)} />
        </>
      )}

      {!isBucket && listed && (
        <>
          <SectionTitle>{view === "drafts" ? "Drafts and approvals" : "Listed now"}</SectionTitle>
          {view === "drafts" && listed.total > 1 && <p className="mb-3 text-sm text-charcoal-soft">Oldest first. Open one and use Next to work through them without coming back here.</p>}
          {listed.rows.length === 0
            ? <EmptyState title={view === "drafts" ? "No drafts in progress" : "Nothing marked as listed"} body={view === "drafts" ? "Start a draft from the Ready to list tab." : "After you post an approved listing yourself, mark it as listed and it shows up here."} action={<LinkButton href="/listings" variant="secondary">Ready to list</LinkButton>} />
            : (
              <div className="space-y-2">
                {listed.rows.map((l, n) => (
                  <Row key={l.id} href={`/listings/${l.id}`}>
                    <Thumb src={urls[n]} alt={l.display_name} className="h-16 w-16 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{l.title || l.display_name}</div>
                      <div className="text-sm text-charcoal-soft">{l.item_code ?? `${l.quantity} identical items`} · {l.channel_name ?? "No place chosen yet"}</div>
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        <Badge tone={l.status === "delist_needed" ? "rose" : l.status === "draft" ? "neutral" : "sage"}>{LISTING_STATUS_LABEL[l.status]}</Badge>
                        {l.ai_pending && <Badge tone="amber">AI suggestion, please check</Badge>}
                      </div>
                    </div>
                    <Money cents={l.price_cents} unknown="No price" className="shrink-0" />
                  </Row>
                ))}
              </div>
            )}
          <Pager page={listed.page} pages={listed.pages} total={listed.total} noun={listed.total === 1 ? "listing" : "listings"} href={(p) => link(view, p)} />
        </>
      )}
      <p className="mt-6 text-xs text-taupe-deep">Nothing here is posted to a marketplace for you. Drafts are approved here, then you post them yourself and mark them as listed. Items on hold, returned or damaged are left out of this queue; see <Link href="/stock" className="underline">What&apos;s available</Link>.</p>
    </div>
  );
}
