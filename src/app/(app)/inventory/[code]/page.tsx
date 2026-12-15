import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { MapPin } from "lucide-react";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { fmtDate, fmtDateTime } from "@/lib/time";
import { PhotoView } from "@/components/offline/photo-view";
import { Badge, Card, CardTitle, LinkButton, Money, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { getItemDetail, getProductPick, intakeSuggestions, listLocations, normalizeItemCode, searchProducts } from "@/server/inventory";
import { MEASUREMENT_HINTS, allowedStatusChanges, conditionLabel, statusLabel, statusTone } from "../shared";
import { AddPhotos, CostForm, EditDetails, LinkProduct, MoveItem, SetSize, StatusActions } from "./item-client";

export const metadata = { title: "Item" };

// every date on this page is shown in the owner's time zone, wherever the server runs
const day = (d: Date | string | null | undefined) => (d ? fmtDate(d) : null);
const LISTING_STATUS: Record<string, string> = { draft: "Draft", ready: "Ready to post", active: "Live", sold: "Sold here", ended: "Ended", delist_needed: "Needs to come down" };
const ORDER_STATUS: Record<string, string> = { awaiting_fulfillment: "Waiting to be picked", picked: "Picked, ready to pack", packed: "Packed, ready to ship", shipped: "Shipped", delivered: "Delivered", returned: "Returned", refunded: "Refunded", canceled: "Canceled" };
const MOVE_REASON: Record<string, string> = { move: "Moved", batch: "Shelved with its batch", recovery: "Shelved while getting organized", donated: "Donated", disposed: "Disposed", audit: "Found during a count", pick: "Picked for an order" };
const COST_BADGE = { verified: { tone: "sage", label: "From a receipt" }, estimated: { tone: "amber", label: "Best guess" }, unknown: { tone: "neutral", label: "Unknown" } } as const;

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="flex justify-between gap-4 py-2"><dt className="shrink-0 text-charcoal-soft">{label}</dt><dd className="min-w-0 text-right">{children}</dd></div>;
}

export default async function ItemPage({ params }: { params: Promise<{ code: string }> }) {
  const { code: raw } = await params;
  const ctx = await requireUser();
  const code = normalizeItemCode(raw);
  if (!code) notFound();
  if (code !== raw) redirect(`/inventory/${code}`);
  const canEdit = can(ctx, "inventory");

  const data = await ctx.db(async (tx) => {
    const d = await getItemDetail(tx, code, { canFin: ctx.canFin });
    if (!d) return null;
    const needsProduct = !d.item.product_id && canEdit;
    return {
      d,
      locations: await listLocations(tx),
      link: needsProduct ? { recent: await searchProducts(tx, "", 5), ...(await intakeSuggestions(tx)) } : null,
      // a product is set but this piece has no size yet: offer that product's sizes right on the page
      sizes: canEdit && d.item.product_id && !d.item.size ? (await getProductPick(tx, d.item.product_id))?.variants ?? [] : null,
    };
  });
  if (!data) notFound();
  const { d, locations, link, sizes } = data;
  const item = d.item;
  if (item.status === "reserved_label") redirect(`/recovery?label=${item.item_code}`);

  // the tap-through link opens the untouched original; the tile shows the viewable copy (a JPEG made from a HEIC) when there is one
  const allUrls = await fileUrls([...d.photos.map((p) => p.storage_path), ...d.photos.map((p) => p.display_path)]);
  const photoUrls = allUrls.slice(0, d.photos.length), displayUrls = allUrls.slice(d.photos.length);
  const canMove = ctx.profile.role !== "accountant";
  const sold = item.status === "sold";
  const gone = ["shipped", "donated", "disposed", "removed"].includes(item.status);
  const lastSeen = d.movements.find((m) => m.to_code)?.to_code ?? null;
  const measurements = (item.measurements ?? {}) as Record<string, string>;
  const quick = (item.quick_attrs ?? {}) as Record<string, string>;
  const statusOptions = canEdit ? allowedStatusChanges(item.status) : [];
  const details = [item.brand ?? quick.brand, item.size || quick.size, item.color, item.pattern, item.style].filter(Boolean).join(" · ");

  // "What this piece still needs": each one is a single tap to the place it gets fixed. Only things this person can fix are listed,
  // and cost is only ever mentioned to people cleared for financials. Nothing here is required before the piece can be shelved or sold.
  const here = ["in_stock", "processing", "listed", "reserved", "returned", "sold"].includes(item.status);
  const needs: { key: string; label: string; hint: string; href: string }[] = [];
  if (here && !gone) {
    if (!item.location_code && canMove) needs.push({ key: "bin", label: "Put it on a shelf", hint: "Scan or pick a bin so it can be found later.", href: "#where" });
    // a sold piece only needs finding: photos, product and size are for getting it listed, which is behind it now
    if (!sold && d.photos.length === 0 && can(ctx, "photo")) needs.push({ key: "photo", label: "Take its photos", hint: "Opens the camera steps for this piece.", href: `/photo/${item.item_code}` });
    if (!sold && !item.product_id && canEdit) needs.push({ key: "product", label: "Match it to a product", hint: "Fills in brand, size and color in one go.", href: "#product" });
    if (!sold && item.product_id && !item.size && canEdit) needs.push({ key: "size", label: "Add its size", hint: "Pick the size and color for this piece.", href: "#size" });
    if (d.finance && d.finance.cost.cost_status === "unknown" && ctx.isAdmin) needs.push({ key: "cost", label: "Fill in what it cost", hint: "Unknown isn't the same as free.", href: "#cost" });
  }

  return (
    <div className="space-y-4">
      <PageHeader title={item.display_name} subtitle={details || undefined} back="/inventory"
        action={<LinkButton href={`/labels?items=${item.item_code}`} variant="secondary" size="sm">Print label</LinkButton>} />

      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-charcoal px-3 py-1 font-display text-lg tabular-nums text-ivory">{item.item_code}</span>
        <Badge tone={statusTone(item.status)} className="px-3 py-1 text-sm">{statusLabel(item.status)}</Badge>
        {item.condition && <Badge className="px-3 py-1 text-sm">{conditionLabel(item.condition)}</Badge>}
      </div>

      {/* Where it physically is. For a sold item this is the whole point of the page, so it comes first and it's big. */}
      <Card id="where" className={`scroll-mt-4 ${sold ? "border-amber bg-amber-soft" : ""}`}>
        {sold && <p className="mb-1 font-semibold text-[#8a6420]">Sold. Go get it from:</p>}
        {!sold && <CardTitle className="mb-1">Where it is</CardTitle>}
        {item.location_code ? (
          <div className="flex items-center gap-3">
            <MapPin className="h-9 w-9 shrink-0 text-sage-deep" aria-hidden />
            <div className="min-w-0">
              <div className="font-display text-5xl leading-none tracking-tight sm:text-6xl" data-testid="item-location">{item.location_code}</div>
              {item.location_name && <div className="mt-1 text-charcoal-soft">{item.location_name}</div>}
            </div>
          </div>
        ) : gone ? (
          <p className="text-charcoal-soft">{item.status === "shipped" ? "It has shipped, so it's no longer on a shelf." : `It was ${statusLabel(item.status).toLowerCase()}, so it's no longer on a shelf.`}{lastSeen ? ` It was last in ${lastSeen}.` : ""}</p>
        ) : (
          <div>
            <p className="font-display text-2xl">No shelf yet</p>
            <p className="text-charcoal-soft">{lastSeen ? `It was last in ${lastSeen}.` : "Scan it into a bin so it's easy to find later."}</p>
          </div>
        )}
        {item.status === "missing" && item.location_code && <p className="mt-2 text-sm text-charcoal-soft">This is where it was last seen.</p>}
        {sold && d.order && (
          <p className="mt-3 text-sm">
            {ORDER_STATUS[d.order.status] ?? d.order.status}
            {d.order.ship_by ? ` · ship by ${day(d.order.ship_by)}` : ""}{" "}
            <Link href={`/orders/${d.order.order_id}`} className="font-semibold underline">Open the order</Link>
          </p>
        )}
        {canMove && !gone && <div className="mt-4"><MoveItem itemId={item.id} hasLocation={!!item.location_code} locations={locations} /></div>}
      </Card>

      {needs.length > 0 && (
        <Card className="bg-blush-soft/60" data-testid="item-needs">
          <CardTitle className="mb-1">{needs.length === 1 ? "One thing left for this piece" : `${needs.length} things left for this piece`}</CardTitle>
          <ul className="space-y-2">
            {needs.map((x) => (
              <li key={x.key}>
                <Link href={x.href} className="flex min-h-14 items-center justify-between gap-3 rounded-2xl border border-taupe-soft/70 bg-paper px-4 py-2 hover:border-taupe active:scale-[0.99]">
                  <span className="min-w-0"><span className="block font-medium">{x.label}</span><span className="block text-sm text-charcoal-soft">{x.hint}</span></span>
                  <span aria-hidden className="shrink-0 text-xl text-taupe-deep">›</span>
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-taupe-deep">None of these hold anything up. Do them whenever it suits.</p>
        </Card>
      )}

      {/* Photos */}
      <Card id="photos" className="scroll-mt-4">
        <CardTitle className="mb-3">Photos</CardTitle>
        {d.photos.length ? (
          <ul className="-mx-1 flex snap-x gap-2 overflow-x-auto px-1 pb-2">
            {d.photos.map((p, i) => (
              <li key={p.id} className="w-[70%] shrink-0 snap-start sm:w-64">
                <a href={photoUrls[i] ?? "#"} target="_blank" rel="noreferrer" className="block aspect-square overflow-hidden rounded-2xl bg-ivory-deep">
                  <PhotoView src={photoUrls[i]} displaySrc={displayUrls[i]} needsDisplayCopy={p.needs_display_copy} alt={`${item.display_name}, photo ${i + 1} of ${d.photos.length}`} loading={i ? "lazy" : "eager"} />
                </a>
              </li>
            ))}
          </ul>
        ) : <p className="mb-3 text-charcoal-soft">No photos of this item yet.</p>}
        {d.photos.length >= 60 && <p className="mb-2 text-xs text-taupe-deep">Showing the first 60 photos.</p>}
        {can(ctx, "photo") && <AddPhotos code={item.item_code} />}
      </Card>

      {/* Product */}
      <Card id="product" className="scroll-mt-4">
        <CardTitle className="mb-1">Product</CardTitle>
        {item.product_id ? (
          <Link href={`/products/${item.product_id}`} className="flex min-h-11 items-center justify-between gap-3">
            <span className="min-w-0"><span className="block truncate font-medium">{item.product_name}</span><span className="block truncate text-sm text-charcoal-soft">{[item.brand, item.model, item.category, item.product_code].filter(Boolean).join(" · ")}</span></span>
            <span className="shrink-0 text-sm text-sage-deep">Open</span>
          </Link>
        ) : (
          <div className="space-y-3">
            <p className="text-charcoal-soft">{item.quick_name ? `So far it's just "${item.quick_name}".` : "Nothing is written down about it yet."} Matching it to a product fills in the brand, size and color.</p>
            {link && <LinkProduct itemId={item.id} code={item.item_code} recent={link.recent} brands={link.brands} categories={link.categories} quick={quick} />}
          </div>
        )}
      </Card>

      {/* Details */}
      <Card>
        <CardTitle className="mb-1">Details</CardTitle>
        <dl className="divide-y divide-taupe-soft/70">
          <Fact label="Condition">{conditionLabel(item.condition)}</Fact>
          {(item.size || quick.size) && <Fact label="Size">{item.size || quick.size}</Fact>}
          {item.color && <Fact label="Color">{item.color}</Fact>}
          {item.variant_material && <Fact label="Material">{item.variant_material}</Fact>}
          <Fact label="Flaws">{item.defects || <span className="text-taupe-deep">None noted</span>}</Fact>
          {Object.entries(measurements).map(([k, v]) => <Fact key={k} label={k}>{v}</Fact>)}
          {Object.keys(measurements).length === 0 && <Fact label="Measurements"><span className="text-taupe-deep">Not measured yet</span></Fact>}
          {item.notes && <Fact label="Notes"><span className="whitespace-pre-wrap">{item.notes}</span></Fact>}
          <Fact label="Added">{day(item.received_at ?? item.created_at)} · {item.age_days} {item.age_days === 1 ? "day" : "days"} ago</Fact>
          {item.listed_at && <Fact label="First listed">{day(item.listed_at)}</Fact>}
          {item.sold_at && <Fact label="Sold">{day(item.sold_at)}</Fact>}
          {item.lot_code && (
            <Fact label="From purchase">
              {ctx.canFin ? <Link href={`/purchases/${item.lot_id}`} className="underline">{item.lot_code}</Link> : item.lot_code}
              {item.supplier_name ? ` · ${item.supplier_name}` : ""}
            </Fact>
          )}
        </dl>
        {canEdit && sizes && item.product_id && !["shipped", "donated", "disposed", "removed"].includes(item.status) && (
          <div id="size" className="mt-3 scroll-mt-4">
            <p className="mb-2 text-sm font-medium text-charcoal-soft">This piece has no size yet</p>
            <SetSize itemId={item.id} code={item.item_code} productId={item.product_id} variants={sizes} />
          </div>
        )}
        {canEdit && (
          <div className="mt-3">
            <EditDetails itemId={item.id} code={item.item_code} hints={MEASUREMENT_HINTS[item.photo_template ?? "general"] ?? MEASUREMENT_HINTS.general}
              initial={{ condition: item.condition, defects: item.defects, notes: item.notes, measurements }} />
          </div>
        )}
      </Card>

      {/* Status */}
      {canEdit && (
        <Card>
          <CardTitle className="mb-1">Something changed?</CardTitle>
          {statusOptions.length ? (
            <>
              <p className="mb-3 text-sm text-charcoal-soft">Items are never deleted. Their number and history stay, whatever happens to them.</p>
              <StatusActions itemId={item.id} code={item.item_code} options={statusOptions} />
            </>
          ) : (
            <p className="text-charcoal-soft">This item has been sold, so changes happen from its order: shipping, a return or a refund.</p>
          )}
        </Card>
      )}

      {/* Cost: only for people cleared to see money */}
      {d.finance && (
        <Card id="cost" className="scroll-mt-4">
          <div className="mb-1 flex items-center justify-between gap-2">
            <CardTitle>What it cost</CardTitle>
            <Badge tone={COST_BADGE[d.finance.cost.cost_status].tone}>{COST_BADGE[d.finance.cost.cost_status].label}</Badge>
          </div>
          <div className="font-display text-3xl"><Money cents={d.finance.cost.cost_cents} /></div>
          <p className="mt-1 text-sm text-charcoal-soft">
            {d.finance.cost.cost_status === "unknown" ? "Unknown isn't the same as free. Profit for this item stays blank until a cost is entered."
              : d.finance.cost.method === "manual" ? "Entered by hand for this item."
              : d.finance.cost.method ? "Its share of the purchase it came from, including shipping and tax." : null}
          </p>
          {ctx.isAdmin && <div className="mt-3"><CostForm itemId={item.id} code={item.item_code} cents={d.finance.cost.cost_cents} status={d.finance.cost.cost_status} /></div>}
        </Card>
      )}

      {/* Listings */}
      <SectionTitle>Where it&apos;s listed</SectionTitle>
      {d.listings.length ? (
        <ul className="space-y-2">
          {d.listings.map((l) => (
            <li key={l.id}>
              <Link href={`/listings/${l.id}`} className="flex min-h-14 items-center justify-between gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3 hover:border-taupe">
                <span className="min-w-0"><span className="block truncate font-medium">{l.channel_name ?? "Draft, not posted anywhere yet"}</span><span className="block truncate text-sm text-charcoal-soft">{l.title ?? "No title yet"}</span></span>
                <span className="flex shrink-0 items-center gap-2">
                  {l.price_cents != null && <Money cents={l.price_cents} />}
                  <Badge tone={l.status === "active" ? "sage" : l.status === "delist_needed" ? "rose" : "neutral"}>{LISTING_STATUS[l.status] ?? l.status}</Badge>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : <p className="text-charcoal-soft">Not listed anywhere yet.</p>}

      {/* Sales and returns: money, so only when allowed */}
      {d.finance && (
        <>
          <SectionTitle>Sales and returns</SectionTitle>
          {d.finance.sales.length === 0 ? <p className="text-charcoal-soft">It hasn&apos;t sold yet.</p> : (
            <ul className="space-y-2">
              {d.finance.sales.map((s) => {
                const refunds = d.finance!.refunds.filter((r) => r.sale_id === s.sale_id);
                return (
                  <li key={s.sale_id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-medium">{day(s.sold_at)}{s.channel_name ? ` · ${s.channel_name}` : ""}</span>
                      {s.status !== "completed" && <Badge tone="amber">{s.status === "refunded" ? "Refunded" : "Partly refunded"}</Badge>}
                    </div>
                    <dl className="mt-1 divide-y divide-taupe-soft/70 text-sm">
                      <Fact label="Buyer paid, after refunds"><Money cents={Number(s.net_revenue_cents)} /></Fact>
                      <Fact label={s.fees_estimated ? "Fees (estimate)" : "Fees"}><Money cents={Number(s.fees_cents)} /></Fact>
                      <Fact label="Shipping you paid"><Money cents={Number(s.shipping_cost_cents)} /></Fact>
                      <Fact label="Cost of the item"><Money cents={s.cogs_cents == null ? null : Number(s.cogs_cents)} /></Fact>
                      <Fact label="Profit"><Money cents={s.profit_cents == null ? null : Number(s.profit_cents)} unknown="Not known until the cost is" className="font-semibold" /></Fact>
                    </dl>
                    {s.fees_estimated && <p className="mt-1 text-xs text-taupe-deep">Fees are an estimate until the marketplace&apos;s real numbers are imported, so this profit is provisional.</p>}
                    {refunds.map((r) => (
                      <p key={r.id} className="mt-2 rounded-xl bg-ivory-deep px-3 py-2 text-sm">
                        {day(r.refunded_at)}: refunded <Money cents={Number(r.amount_cents)} />
                        {r.item_returned ? (r.restocked ? ", item came back and went back in stock" : ", item came back") : ", buyer kept the item"}
                        {r.reason ? `. ${r.reason}` : ""}
                      </p>
                    ))}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      {/* Movement history */}
      <SectionTitle>Where it&apos;s been</SectionTitle>
      {d.movements.length >= 40 && <p className="-mt-1 mb-2 text-xs text-taupe-deep">Showing the 40 most recent moves.</p>}
      {d.movements.length ? (
        <ol className="space-y-2">
          {d.movements.map((m) => (
            <li key={m.id} className="flex items-center justify-between gap-3 rounded-2xl border border-taupe-soft/70 bg-paper px-4 py-3 text-sm">
              <span className="min-w-0">
                <span className="block font-medium">{m.from_code ?? "Not shelved"} → {m.to_code ?? "Off the shelf"}</span>
                <span className="block text-charcoal-soft">{MOVE_REASON[m.reason] ?? "Moved"}{m.moved_by_name ? ` by ${m.moved_by_name}` : ""}</span>
              </span>
              <time className="shrink-0 text-taupe-deep" dateTime={new Date(m.moved_at).toISOString()}>{fmtDateTime(m.moved_at)}</time>
            </li>
          ))}
        </ol>
      ) : <p className="text-charcoal-soft">It hasn&apos;t been put on a shelf yet.</p>}

      {!canEdit && <Notice tone="blush">Your account can look at items but not change them.</Notice>}
    </div>
  );
}
