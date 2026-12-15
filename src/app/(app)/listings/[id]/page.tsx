import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { fmtCents } from "@/lib/money";
import { aiConfigured } from "@/server/ai";
import { Badge, Card, CardTitle, Money, Notice, PageHeader, Thumb } from "@/components/ui";
import { fmtDate } from "@/lib/time";
import { getChannelById, listChannels, listingBlockReason, listingSync } from "@/server/channels";
import {
  crossListCheck, draftNeighbors, effectiveDetails, estimateListing, getListing, getPriceSuggestion, LISTING_STATUS_LABEL, listComps, listingPhotos,
  listUpdateTasks, pendingAiFields, draftConfidence, quantityRemaining, type Comp, type MoneyEstimate, type PriceSuggestion,
} from "@/server/listings";
import { activeHold, describeHold } from "@/server/orders";
import { ChoosePlaceLater, ListingEditor } from "./editor";
import { PricingPanel } from "./pricing-panel";

export const metadata = { title: "Listing" };
const dollars = (c: number | null) => (c == null ? "" : (c / 100).toFixed(2));
const BASIS: Record<string, string> = { comps: "from sold examples", owner_rule: "from your pricing rule", manual: "set by you" };

export default async function ListingPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ note?: string }> }) {
  const ctx = await requireUser();
  const { id } = await params; const { note } = await searchParams;
  const data = await ctx.db(async (tx) => {
    const l = await getListing(tx, id);
    if (!l) return null;
    const channel = l.channel_id ? await getChannelById(tx, l.channel_id) : null;
    const photos = (await listingPhotos(tx, id))?.photos ?? [];
    const cross = l.item_id && ["draft", "ready"].includes(l.status) ? await crossListCheck(tx, l.item_id, l.channel_id, l.id) : { block: null, warn: null };
    const others = l.item_id ? await tx<{ id: string; status: string; name: string | null }[]>`
      select x.id, x.status, c.name from listings x left join channels c on c.id = x.channel_id
      where x.item_id = ${l.item_id} and x.id <> ${l.id} and x.status in ('draft','ready','active','delist_needed') order by x.created_at` : [];
    const qty = !l.item_id && l.status === "active" ? await quantityRemaining(tx, l.id) : null;
    // money: only looked up for people with money access
    let est: MoneyEstimate | null = null, suggestion: PriceSuggestion | null = null, comps: Comp[] = [];
    if (ctx.canFin) {
      est = await estimateListing(tx, l, channel);
      suggestion = await getPriceSuggestion(tx, { productId: l.product_id, itemId: l.item_id, brand: l.brand, category: l.category, retailCents: l.retail_cents, channel }, true);
      comps = await listComps(tx, l.product_id, l.item_id);
    }
    const places = !l.channel_id && l.status === "draft" && ctx.isAdmin
      ? (await listChannels(tx)).filter((c) => c.account_status !== "historical").map((c) => ({ id: c.id, name: c.name, blocked: listingBlockReason(c) })) : [];
    const nav = await draftNeighbors(tx, id);
    const hold = l.item_id && l.item_status === "reserved" ? await activeHold(tx, l.item_id) : null;
    const todo = ["active", "delist_needed"].includes(l.status) ? (await listUpdateTasks(tx)).filter((t) => t.listing_id === l.id) : [];
    return { l, channel, photos, cross, others, qty, est, suggestion, comps, places, nav, hold, todo };
  });
  if (!data) notFound();
  const { l, channel, photos, cross, others, qty, est, suggestion, comps, places, nav, hold, todo } = data;
  const sync = channel ? listingSync(channel) : null;
  const urls = await fileUrls(photos.slice(0, 8).map((p) => p.display_path ?? p.storage_path)); // the viewable copy; the zip download keeps the originals
  const name = l.product_name ?? l.quick_name ?? "Unidentified item";
  const hard = channel && ["draft", "ready"].includes(l.status) ? listingBlockReason(channel) : null;
  const blocked = hard ?? cross.block;
  const facts: [string, string | null][] = [["Flaws", l.defects], ["Authenticity paperwork", l.authenticity_notes]];
  const ai = (l.ai_fields ?? {}) as Record<string, unknown>;
  const needsOwnPhotos = !!channel?.requires_individual_photos && l.item_id && (l.photo_count ?? 0) === 0;

  return (
    <div className="space-y-4">
      <PageHeader title={l.title || name} back="/listings" subtitle={`${l.item_code ?? `${l.quantity} identical items`} · ${l.channel_name ?? "No place chosen yet"}`} />
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={l.status === "delist_needed" ? "rose" : l.status === "draft" ? "neutral" : l.status === "ended" ? "neutral" : "sage"}>{LISTING_STATUS_LABEL[l.status]}</Badge>
        {pendingAiFields(ai).length > 0 && <Badge tone="amber">AI suggestion, please check</Badge>}
        {l.external_id && <span className="text-sm text-charcoal-soft">Listing {l.external_id}</span>}
        {l.external_url && /^https:\/\//i.test(l.external_url) && <a className="text-sm underline" href={l.external_url} target="_blank" rel="noreferrer noopener">Open on {l.channel_name ?? "the marketplace"}</a>}
        {sync && <Badge tone={sync.automatic ? "sage" : "neutral"}>{sync.label}</Badge>}
        {l.paused_at && l.status === "active" && <Badge tone="amber">Paused on {l.channel_name ?? "the marketplace"} since {fmtDate(l.paused_at)}</Badge>}
      </div>
      {sync && !sync.automatic && ["ready", "active", "delist_needed"].includes(l.status) && <p className="text-xs text-taupe-deep">{sync.detail}</p>}

      {note && <Notice tone="amber">{note.slice(0, 300)}</Notice>}
      {l.status === "delist_needed" && <Notice tone="rose" title="Take this down now">This item sold somewhere else. Remove this listing on {l.channel_name ?? "the marketplace"} so it can&apos;t sell twice, then end it below.</Notice>}
      {blocked && <Notice tone="rose" title="This can't be listed there right now">{blocked}</Notice>}
      {!blocked && cross.warn && <Notice tone="amber">{cross.warn}</Notice>}
      {needsOwnPhotos && <Notice tone="amber">{l.channel_name} needs this item&apos;s own photos, and it has none yet.</Notice>}
      {todo.length > 0 && (
        <Notice tone={todo.some((t) => t.urgency === "urgent") ? "rose" : "amber"} title={`To do on ${l.channel_name ?? "the marketplace"}`}>
          {todo.map((t) => t.change_to).join(" ")} <Link href="/listings/tasks" className="underline">Open Listings to update</Link> to mark it done.
        </Notice>
      )}
      {hold && <Notice tone="amber" title="This item is on hold">{describeHold(hold)}. It can&apos;t be sold here while it&apos;s held. <Link href="/orders/hold" className="underline">See holds</Link></Notice>}
      {!hold && l.item_id && l.item_status && !["in_stock", "listed"].includes(l.item_status) && ["draft", "ready", "active"].includes(l.status) && <Notice tone="amber">This item is now {l.item_status.replace(/_/g, " ")}.</Notice>}
      {qty && qty.remaining < qty.total && <Notice tone="amber" title={`${qty.total - qty.remaining} of ${qty.total} have sold`}>Update the quantity on {l.channel_name ?? "the marketplace"} to {qty.remaining}. This app doesn&apos;t change it for you.</Notice>}
      {others.length > 0 && (
        <Notice tone="blush" title="Also listed or drafted elsewhere">
          {others.map((o, n) => <span key={o.id}>{n > 0 ? ", " : ""}<Link className="underline" href={`/listings/${o.id}`}>{o.name ?? "No place yet"} ({LISTING_STATUS_LABEL[o.status].toLowerCase()})</Link></span>)}
        </Notice>
      )}

      {photos.length > 0 && (
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4">
          {urls.map((u, n) => <Thumb key={n} src={u} alt={`${name}, photo ${n + 1}`} className="h-28 w-28 shrink-0" />)}
        </div>
      )}

      <Card>
        <div className="flex items-center justify-between gap-2"><CardTitle>From your records</CardTitle><Badge tone="sage">Verified by you</Badge></div>
        <p className="mt-1 text-sm text-charcoal-soft">Brand, size, color, condition and the rest come from your inventory, not from AI, and can be adjusted for this one listing under “Details for this listing” below. Flaws always come straight from the item.</p>
        <dl className="mt-3 grid grid-cols-1 gap-y-2 text-sm">
          {facts.map(([k, v]) => (<div key={k}><dt className="text-taupe-deep">{k}</dt><dd className={v ? "" : "italic text-taupe-deep"}>{v ?? "Not recorded"}</dd></div>))}
        </dl>
        {l.item_code && <Link href={`/inventory/${l.item_code}`} className="mt-3 inline-block text-sm underline">Fix or add details on the item</Link>}
      </Card>

      {places.length > 0 && <ChoosePlaceLater id={l.id} places={places} />}

      <ListingEditor id={l.id} status={l.status} canEdit={ctx.isAdmin} aiReady={aiConfigured()} hasPhotos={photos.length > 0} photosShared={photos.some((p) => p.shared)}
        initial={{ title: l.title ?? "", description: l.description ?? "", keywords: l.keywords ?? "", price: dollars(l.price_cents), minPrice: dollars(l.min_price_cents) }}
        aiPending={pendingAiFields(ai)} aiConfidence={draftConfidence(ai)} aiNotes={Array.isArray(ai._unverified) ? (ai._unverified as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 10) : []}
        verified={l.verified} details={effectiveDetails(l)} nav={nav}
        blocked={blocked} hasChannel={!!l.channel_id} channelName={l.channel_name} external={{ id: l.external_id ?? "", url: l.external_url ?? "" }} />

      <Card>
        <CardTitle>Fees and profit</CardTitle>
        {l.price_basis && l.price_cents != null && <p className="mt-1 text-sm text-charcoal-soft">Asking price {fmtCents(l.price_cents)}, {BASIS[l.price_basis]}.</p>}
        {!ctx.canFin ? <p className="mt-2 text-sm text-charcoal-soft">Fee and profit estimates are shown to people with money access.</p> : est && (
          <dl className="mt-3 space-y-2 text-sm">
            <div className="flex justify-between gap-3"><dt>Estimated fees{channel ? ` on ${channel.name}` : ""}</dt>
              <dd>{!channel ? <span className="italic text-taupe-deep">No place chosen</span> : !est.feesSet ? <span className="italic text-taupe-deep">Not set</span> : l.price_cents == null ? <span className="italic text-taupe-deep">Needs a price</span> : <Money cents={est.feesCents} />}</dd></div>
            <div className="flex justify-between gap-3"><dt>Your cost</dt><dd><Money cents={est.costCents} unknown={l.item_id ? "Unknown" : "Varies"} /></dd></div>
            <div className="flex justify-between gap-3 border-t border-taupe-soft pt-2 font-medium"><dt>Estimated profit, before shipping</dt>
              <dd>{est.profitCents != null ? <Money cents={est.profitCents} /> : <span className="italic text-taupe-deep">Can&apos;t estimate yet</span>}</dd></div>
          </dl>
        )}
        {ctx.canFin && est && (
          <div className="mt-2 space-y-1 text-xs text-taupe-deep">
            {channel && !est.feesSet && <p>Fees for {channel.name} haven&apos;t been entered. <Link className="underline" href={`/channels/${channel.key}`}>Set them under Where I Sell</Link> and this fills in.</p>}
            {est.feesSet && !est.feesVerified && <p>These fee numbers haven&apos;t been marked as checked against {channel?.name}&apos;s fee page.</p>}
            {est.costNote && <p>{est.costNote}</p>}
            {est.feesCents != null && <p>An estimate from the fee settings you entered, based on the saved asking price. Real fees can differ, and shipping isn&apos;t included.</p>}
          </div>
        )}
      </Card>

      {ctx.canFin && suggestion && ["draft", "ready", "active"].includes(l.status) && (
        <PricingPanel listingId={l.id} suggestion={suggestion} comps={comps} productId={l.product_id} itemId={l.item_id} canWrite={can(ctx, "finance")}
          canUse={ctx.isAdmin && ["draft", "ready", "active"].includes(l.status)} />
      )}
      {!ctx.canFin && <Notice tone="blush">Price ideas come from sales history, costs and pricing rules, which your account can&apos;t see. You can still set a price by hand.</Notice>}
    </div>
  );
}
