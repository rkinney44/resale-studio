import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { Badge, EmptyState, LinkButton, Money, Notice, PageHeader, Row, SectionTitle, Thumb } from "@/components/ui";
import { BUCKET_LABEL, getQueue, LISTING_STATUS_LABEL, listListings, type Bucket } from "@/server/listings";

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

export default async function ListingsPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const ctx = await requireUser();
  const { show: raw } = await searchParams;
  const buckets = BUCKETS.filter((b) => b !== "cost" || ctx.canFin);
  const view = raw === "drafts" || raw === "listed" ? raw : buckets.includes(raw as Bucket) ? (raw as Bucket) : "ready";
  const { queue, drafts, live } = await ctx.db(async (tx) => ({
    queue: await getQueue(tx, ctx.canFin),
    drafts: await listListings(tx, ["draft", "ready"]),
    live: await listListings(tx, ["active", "delist_needed"]),
  }));
  const isBucket = view !== "drafts" && view !== "listed";
  const all = isBucket ? queue.items.filter((i) => i.buckets.includes(view)) : [];
  const shown = all.slice(0, 100);
  const listed = view === "drafts" ? drafts : view === "listed" ? live : [];
  const urls = await fileUrls(isBucket ? shown.map((i) => i.photo_path) : listed.map((l) => l.photo_path));

  // identical items (same product, size and color) that could share one listing where a place allows it
  const groups = new Map<string, { productId: string; variantId: string | null; name: string; n: number }>();
  if (view === "ready") for (const i of all) {
    if (!i.product_id) continue;
    const k = `${i.product_id}:${i.variant_id ?? ""}`, g = groups.get(k);
    if (g) g.n++; else groups.set(k, { productId: i.product_id, variantId: i.variant_id, name: [i.display_name, i.size, i.color].filter(Boolean).join(" · "), n: 1 });
  }
  const multi = [...groups.values()].filter((g) => g.n > 1).slice(0, 5);

  const tab = (key: string, label: string, n: number) => (
    <Link key={key} href={key === "ready" ? "/listings" : `/listings?show=${key}`} aria-current={view === key ? "page" : undefined}
      className={cn("flex h-11 shrink-0 items-center rounded-full px-4 text-sm font-medium transition", view === key ? "bg-charcoal text-ivory" : "border border-taupe-soft bg-paper hover:bg-ivory-deep")}>
      {label}<span className="ml-2 tabular-nums opacity-80">{n}</span>
    </Link>
  );

  return (
    <div>
      <PageHeader title="Listings" subtitle="What's ready to list, and what each item still needs."
        action={ctx.canFin ? <LinkButton href="/listings/pricing" variant="secondary" size="sm">Pricing rules</LinkButton> : undefined} />
      <nav aria-label="Listing preparation" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-2">
        {buckets.map((b) => tab(b, BUCKET_LABEL[b], queue.counts[b]))}
        {tab("drafts", "Drafts", drafts.length)}
        {tab("listed", "Listed now", live.length)}
      </nav>

      {isBucket && (
        <>
          <SectionTitle>{BUCKET_LABEL[view]}</SectionTitle>
          {NEXT_STEP[view] && shown.length > 0 && <p className="mb-3 text-sm text-charcoal-soft">{NEXT_STEP[view]}</p>}
          {multi.length > 0 && ctx.isAdmin && (
            <div className="mb-3 space-y-2">
              {multi.map((g) => (
                <Notice key={`${g.productId}:${g.variantId}`} tone="blush">
                  You have {g.n} identical: {g.name}. <Link className="underline" href={`/listings/new?product=${g.productId}${g.variantId ? `&variant=${g.variantId}` : ""}&qty=${g.n}`}>List them together</Link> where a place allows one listing for several.
                </Notice>
              ))}
            </div>
          )}
          {shown.length === 0 ? <EmptyState title={EMPTY[view].title} body={EMPTY[view].body} /> : (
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
          {all.length > shown.length && <p className="mt-3 text-center text-sm text-charcoal-soft">Showing the first {shown.length} of {all.length}.</p>}
        </>
      )}

      {!isBucket && (
        <>
          <SectionTitle>{view === "drafts" ? "Drafts and approvals" : "Listed now"}</SectionTitle>
          {listed.length === 0
            ? <EmptyState title={view === "drafts" ? "No drafts in progress" : "Nothing marked as listed"} body={view === "drafts" ? "Start a draft from the Ready to list tab." : "After you post an approved listing yourself, mark it as listed and it shows up here."} action={<LinkButton href="/listings" variant="secondary">Ready to list</LinkButton>} />
            : (
              <div className="space-y-2">
                {listed.map((l, n) => (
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
        </>
      )}
      <p className="mt-6 text-xs text-taupe-deep">Nothing here is posted to a marketplace for you. Drafts are approved here, then you post them yourself and mark them as listed.</p>
    </div>
  );
}
