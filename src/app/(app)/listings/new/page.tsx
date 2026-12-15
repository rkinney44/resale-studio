import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { fileUrl } from "@/lib/storage";
import { Card, EmptyState, LinkButton, Notice, PageHeader, SectionTitle, Thumb } from "@/components/ui";
import { listChannels, listingBlockReason } from "@/server/channels";
import { availableIdentical, crossListCheck } from "@/server/listings";
import { ChoosePlace, type PlaceOption } from "./choose-place";

export const metadata = { title: "Start a draft" };
const UUID = /^[0-9a-f-]{36}$/i;

export default async function NewListingPage({ searchParams }: { searchParams: Promise<{ item?: string; product?: string; variant?: string; qty?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  if (!ctx.isAdmin) return (<div><PageHeader title="Start a draft" back="/listings" /><Notice tone="blush">Only the owner or a partner can write listings.</Notice></div>);

  if (sp.item && UUID.test(sp.item)) {
    const data = await ctx.db(async (tx) => {
      const item = (await tx`select id, item_code, display_name, brand, size, color, status, photo_path, photo_count from v_items where id = ${sp.item!}`)[0];
      if (!item) return null;
      const channels = await listChannels(tx);
      const open = await tx<{ id: string; channel_id: string | null }[]>`select id, channel_id from listings where item_id = ${item.id} and status in ('draft','ready','active')`;
      const places: PlaceOption[] = [];
      for (const c of channels) {
        if (c.account_status === "historical") continue;
        const existing = open.find((o) => o.channel_id === c.id);
        let blocked = listingBlockReason(c), note: string | null = existing ? "This item already has a listing here. Starting a draft opens it." : null;
        if (!blocked && !existing) {
          const cross = await crossListCheck(tx, item.id, c.id);
          blocked = cross.block; note = cross.warn;
          if (!blocked && c.requires_individual_photos && item.photo_count === 0) note = `${c.name} needs this item's own photos, and it has none yet. You can draft now and add photos before posting.`;
        }
        places.push({ id: c.id, name: c.name, blocked, note });
      }
      return { item, places, hasNeutral: open.some((o) => o.channel_id === null) };
    });
    if (!data) notFound();
    const { item, places } = data;
    const usable = places.filter((p) => !p.blocked);
    places.sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked));
    places.push({ id: null, name: "Not sure where yet", blocked: null, note: data.hasNeutral ? "You already have a draft like this. Starting opens it." : "Write it now and choose the place later. It needs a place before it can be approved." });
    return (
      <div>
        <PageHeader title="Start a draft" subtitle="Where will this be listed?" back="/listings" />
        <Card className="flex items-center gap-3">
          <Thumb src={await fileUrl(item.photo_path)} alt={item.display_name} className="h-20 w-20 shrink-0" />
          <div className="min-w-0"><div className="font-medium">{item.display_name}</div><div className="text-sm text-charcoal-soft">{item.item_code}{[item.brand, item.size, item.color].filter(Boolean).length ? ` · ${[item.brand, item.size, item.color].filter(Boolean).join(" · ")}` : ""}</div></div>
        </Card>
        {item.status === "reserved"
          ? <div className="mt-3"><Notice tone="amber" title="This item is on hold">It can&apos;t be listed while it&apos;s held. <Link href="/orders/hold" className="underline">Release the hold</Link> first.</Notice></div>
          : !["in_stock", "listed"].includes(item.status) && <div className="mt-3"><Notice tone="rose">This item is {String(item.status).replace(/_/g, " ")}, so it can&apos;t be listed right now.</Notice></div>}
        {usable.length === 0 && <div className="mt-3"><Notice tone="amber" title="No place to sell is turned on yet">Open <Link href="/channels" className="underline">Where I Sell</Link>, set the account status for a place and turn it on. You can still write a draft below without choosing a place.</Notice></div>}
        <SectionTitle>Choose a place</SectionTitle>
        <ChoosePlace target={{ itemId: item.id }} places={places} />
      </div>
    );
  }

  if (sp.product && UUID.test(sp.product)) {
    const variantId = sp.variant && UUID.test(sp.variant) ? sp.variant : null;
    const data = await ctx.db(async (tx) => {
      const p = (await tx`select p.id, p.name, p.brand, v.size, v.color from products p left join variants v on v.id = ${variantId} and v.product_id = p.id where p.id = ${sp.product!}`)[0];
      if (!p) return null;
      const available = await availableIdentical(tx, p.id, variantId);
      const places: PlaceOption[] = (await listChannels(tx)).filter((c) => c.account_status !== "historical").map((c) => ({
        id: c.id, name: c.name, note: null,
        blocked: listingBlockReason(c)
          ?? (c.quantity_listings === "no" ? "Marked as one listing per item." : c.quantity_listings === "unknown" ? "You haven't confirmed that this place allows one listing for several identical items. Set that under Where I Sell after checking its rules." : null)
          ?? (c.requires_individual_photos ? "Each item needs its own photos here, so list these one at a time." : null),
      }));
      return { p, available, places };
    });
    if (!data) notFound();
    const { p, available, places } = data;
    places.sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked));
    return (
      <div>
        <PageHeader title="List several together" subtitle="One listing with a quantity, for identical items." back="/listings" />
        <Card><div className="font-medium">{p.name}</div><div className="text-sm text-charcoal-soft">{[p.brand, p.size, p.color].filter(Boolean).join(" · ")}</div></Card>
        {available < 2
          ? <div className="mt-4"><EmptyState title={available === 1 ? "Only one of these is unlisted" : "None of these are in stock and unlisted"} body="List single items from the Ready to list tab." action={<LinkButton href="/listings" variant="secondary">Back to listings</LinkButton>} /></div>
          : <><SectionTitle>Choose a place</SectionTitle><ChoosePlace target={{ productId: p.id, variantId }} places={places} maxQty={available} /></>}
      </div>
    );
  }
  return (<div><PageHeader title="Start a draft" back="/listings" /><EmptyState title="Pick an item first" body="Choose an item from the Ready to list tab to start its draft." action={<LinkButton href="/listings">Ready to list</LinkButton>} /></div>);
}
