// Listing preparation: the "what's ready to list" queue, drafts, AI and template writing, price ideas, approval,
// and the manual "I posted it myself" confirmation. Nothing in this file publishes anything anywhere.
import type { Tx } from "@/lib/db";
import { bp } from "@/lib/money";
import { resolveProposal } from "@/server/aging";
import { estimateFees, UserError } from "@/server/core";
import { feesSet, listChannels, listingBlockReason, type Channel } from "@/server/channels";

export const CONDITION_LABEL: Record<string, string> = {
  new_with_tags: "New with tags", new_without_tags: "New without tags", like_new: "Like new", good: "Good", fair: "Fair", poor: "Poor", for_parts: "For parts",
};
export const LISTING_STATUS_LABEL: Record<string, string> = {
  draft: "Draft", ready: "Approved, ready to post", active: "Listed", sold: "Sold", ended: "Ended", delist_needed: "Take down now",
};
const OPEN = ["draft", "ready", "active"];
export const AI_FIELDS = ["title", "description", "keywords"] as const;
export type AiField = (typeof AI_FIELDS)[number];

// ---------- the preparation queue ----------

export type Bucket = "ready" | "photos" | "info" | "cost" | "price" | "eligibility";
export const BUCKET_LABEL: Record<Bucket, string> = {
  ready: "Ready to list", photos: "Missing photos", info: "Missing product info", cost: "Missing cost", price: "Missing price", eligibility: "Marketplace issues",
};
export type QueueRow = {
  id: string; item_code: string; display_name: string; brand: string | null; size: string | null; color: string | null; condition: string | null;
  product_id: string | null; variant_id: string | null; location_code: string | null; photo_path: string | null;
  photo_count: number; product_photo_count: number; shared_photos_ok: boolean | null; suggested_price_cents: number | null; age_days: number;
  drafts: { id: string; channel_id: string | null; status: string; price_cents: number | null }[];
  /** null when the viewer can't see costs: the cost bucket is then not computed at all */
  cost_known: boolean | null;
};
export type QueueItem = QueueRow & { buckets: Bucket[]; issues: string[] };
type QueueChannel = Pick<Channel, "id" | "name" | "enabled" | "account_status" | "requires_individual_photos">;

/**
 * Decide which buckets one item belongs in. An item can be in several.
 * "Ready" means photos, product info, a price and somewhere allowed to list it. A missing cost is flagged on its own
 * (profit can't be estimated) but doesn't hold an item back from being listed.
 */
export function classifyQueueItem(row: QueueRow, channels: QueueChannel[]): { buckets: Bucket[]; issues: string[] } {
  const buckets: Bucket[] = [], issues: string[] = [];
  const usesShared = row.photo_count === 0 && row.product_photo_count > 0 && !!row.shared_photos_ok;
  if (row.photo_count === 0 && !usesShared) { buckets.push("photos"); issues.push(row.product_photo_count > 0 ? "Only shared style photos, and this style isn't marked OK to share photos" : "No photos yet"); }
  const info: string[] = [];
  if (!row.product_id) info.push("not matched to a product yet");
  if (!row.condition) info.push("condition not set");
  if (info.length) { buckets.push("info"); issues.push(`Product info: ${info.join(", ")}`); }
  if (row.cost_known === false) { buckets.push("cost"); issues.push("Cost unknown, so profit can't be estimated"); }
  const priced = row.suggested_price_cents != null || row.drafts.some((d) => d.price_cents != null);
  if (!priced) { buckets.push("price"); issues.push("No price yet"); }

  const elig: string[] = [];
  const drafted = row.drafts.filter((d) => d.channel_id).map((d) => channels.find((c) => c.id === d.channel_id)).filter((c): c is QueueChannel => !!c);
  if (drafted.length) {
    for (const ch of drafted) {
      const why = listingBlockReason(ch);
      if (why) elig.push(why);
      else if (ch.requires_individual_photos && row.photo_count === 0)
        elig.push(usesShared ? `${ch.name} needs this item's own photos, and it only has shared style photos` : `${ch.name} needs this item's own photos, and it has none`);
    }
  } else {
    const usable = channels.filter((c) => !listingBlockReason(c));
    if (!usable.length) elig.push("No place to sell is turned on yet. Set one up under Where I Sell.");
    else if (usesShared && usable.every((c) => c.requires_individual_photos)) elig.push("It only has shared style photos, and every place you sell needs the item's own photos");
  }
  if (elig.length) { buckets.push("eligibility"); issues.push(...elig); }
  if (!buckets.some((b) => b !== "cost")) buckets.unshift("ready");
  return { buckets, issues };
}

/**
 * Items in stock that don't have a live listing, each sorted into its buckets. Costs are only looked at when canFin.
 * This loads every unlisted item, so screens must use getQueuePage instead. Kept for exports and as the reference the
 * paged version is tested against.
 */
export async function getQueue(tx: Tx, canFin: boolean): Promise<{ items: QueueItem[]; counts: Record<Bucket, number> }> {
  const channels = await listChannels(tx);
  const rows = await tx<QueueRow[]>`
    select i.id, i.item_code, i.display_name, i.brand, i.size, i.color, i.condition, i.product_id, i.variant_id, i.location_code, i.photo_path,
           i.photo_count, i.age_days, p.shared_photos_ok, p.suggested_price_cents,
           (select count(*)::int from photos ph where ph.product_id = i.product_id and ph.item_id is null) as product_photo_count,
           coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'channel_id', l.channel_id, 'status', l.status, 'price_cents', l.price_cents))
                     from listings l where l.item_id = i.id and l.status in ('draft','ready')), '[]'::jsonb) as drafts,
           ${canFin ? tx`(select c.cost_cents is not null from item_costs c where c.item_id = i.id)` : tx`null::boolean`} as cost_known
    from v_items i left join products p on p.id = i.product_id
    where i.status = 'in_stock' and not exists (select 1 from listings l where l.item_id = i.id and l.status = 'active')
      and not exists (select 1 from listing_items li join listings l on l.id = li.listing_id where li.item_id = i.id and l.status = 'active')
    order by i.item_seq`;
  const counts: Record<Bucket, number> = { ready: 0, photos: 0, info: 0, cost: 0, price: 0, eligibility: 0 };
  const items = rows.map((r) => {
    const c = classifyQueueItem(r, channels);
    for (const b of c.buckets) counts[b]++;
    return { ...r, ...c };
  });
  return { items, counts };
}

// ---------- reading a listing ----------

export type Listing = {
  id: string; status: string; item_id: string | null; product_id: string | null; variant_id: string | null; channel_id: string | null;
  title: string | null; description: string | null; keywords: string | null; price_cents: number | null; min_price_cents: number | null;
  price_basis: "comps" | "owner_rule" | "manual" | null; quantity: number; ai_fields: Record<string, unknown>;
  approved_by: string | null; approved_at: Date | null; published_at: Date | null; external_id: string | null; external_url: string | null;
  created_at: Date; updated_at: Date;
  channel_name: string | null; channel_key: string | null;
  item_code: string | null; item_status: string | null; location_code: string | null; photo_path: string | null; photo_count: number | null;
  condition: string | null; defects: string | null; measurements: Record<string, unknown> | null;
  product_name: string | null; brand: string | null; model: string | null; category: string | null; subcategory: string | null;
  product_material: string | null; retail_cents: number | null; authenticity_notes: string | null; shared_photos_ok: boolean | null;
  size: string | null; color: string | null; pattern: string | null; variant_material: string | null; style: string | null; quick_name: string | null;
  paused_at: Date | null;
  /** what her inventory records say (item and product). brand, category, size, color and condition above are what the listing will say. */
  verified: ListingDetails;
  /** only the details she changed for this one listing; null means "same as the item" */
  overrides: ListingDetails;
};
export const DETAIL_FIELDS = ["brand", "category", "size", "color", "material", "condition", "measurements"] as const;
export type DetailField = (typeof DETAIL_FIELDS)[number];
export type ListingDetails = Record<DetailField, string | null>;
const measurementsText = (m: Record<string, unknown> | null | undefined) =>
  m && Object.keys(m).length ? Object.entries(m).map(([k, v]) => `${k.replace(/_/g, " ")} ${String(v)}`).join(", ") : null;

export async function getListing(tx: Tx, id: string): Promise<Listing | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  type Raw = Omit<Listing, "verified" | "overrides"> & { [K in DetailField as `o_${K}`]: string | null };
  const r = (await tx<Raw[]>`
    select l.id, l.status, l.item_id, coalesce(l.product_id, i.product_id) as product_id, coalesce(l.variant_id, i.variant_id) as variant_id, l.channel_id,
           l.title, l.description, l.keywords, l.price_cents, l.min_price_cents, l.price_basis, l.quantity, l.ai_fields,
           l.approved_by, l.approved_at, l.published_at, l.external_id, l.external_url, l.created_at, l.updated_at,
           c.name as channel_name, c.key as channel_key,
           i.item_code, i.status as item_status, loc.code as location_code, i.condition, i.defects, i.measurements, i.quick_name,
           (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as photo_path,
           (select count(*)::int from photos ph where ph.item_id = i.id) as photo_count,
           p.name as product_name, p.brand, p.model, p.category, p.subcategory, p.material as product_material, p.retail_cents,
           p.authenticity_notes, p.shared_photos_ok,
           v.size, v.color, v.pattern, v.material as variant_material, v.style, l.paused_at,
           l.brand as o_brand, l.category as o_category, l.size as o_size, l.color as o_color, l.material as o_material,
           l.condition as o_condition, l.measurements as o_measurements
    from listings l
    left join channels c on c.id = l.channel_id
    left join items i on i.id = l.item_id
    left join locations loc on loc.id = i.location_id
    left join products p on p.id = coalesce(l.product_id, i.product_id)
    left join variants v on v.id = coalesce(l.variant_id, i.variant_id)
    where l.id = ${id}`)[0];
  if (!r) return null;
  const { o_brand, o_category, o_size, o_color, o_material, o_condition, o_measurements, ...row } = r;
  const verified: ListingDetails = {
    brand: row.brand, category: [row.category, row.subcategory].filter(Boolean).join(" / ") || null, size: row.size, color: row.color,
    material: row.variant_material || row.product_material, condition: row.condition, measurements: measurementsText(row.measurements),
  };
  const overrides: ListingDetails = { brand: o_brand, category: o_category, size: o_size, color: o_color, material: o_material, condition: o_condition, measurements: o_measurements };
  return {
    ...row, verified, overrides,
    brand: o_brand ?? row.brand, size: o_size ?? row.size, color: o_color ?? row.color, condition: o_condition ?? row.condition,
    category: o_category ?? row.category, subcategory: o_category ? null : row.subcategory,
  };
}

/** What this listing will say for each detail: her change for this listing if she made one, otherwise the item's own value. */
export const effectiveDetails = (l: Pick<Listing, "verified" | "overrides">): ListingDetails =>
  Object.fromEntries(DETAIL_FIELDS.map((f) => [f, l.overrides[f] ?? l.verified[f]])) as ListingDetails;

export type ListingSummary = {
  id: string; status: string; title: string | null; price_cents: number | null; quantity: number; channel_name: string | null;
  item_code: string | null; display_name: string; photo_path: string | null; updated_at: Date; ai_pending: boolean;
};
export async function listListings(tx: Tx, statuses: string[], limit = 200): Promise<ListingSummary[]> {
  if (!statuses.length) return [];
  return tx<ListingSummary[]>`
    select l.id, l.status, l.title, l.price_cents, l.quantity, c.name as channel_name, i.item_code,
           coalesce(p.name, i.quick_name, 'Unidentified item') as display_name,
           coalesce((select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1),
                    (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.product_id = p.id and ph.item_id is null order by ph.sort, ph.created_at limit 1)) as photo_path,
           l.updated_at,
           (l.ai_fields ->> 'title' = 'true' or l.ai_fields ->> 'description' = 'true' or l.ai_fields ->> 'keywords' = 'true') as ai_pending
    from listings l left join channels c on c.id = l.channel_id left join items i on i.id = l.item_id
    left join products p on p.id = coalesce(l.product_id, i.product_id)
    where l.status in ${tx(statuses)} order by l.updated_at desc limit ${limit}`;
}

export const pendingAiFields = (ai: Record<string, unknown> | null | undefined): AiField[] => AI_FIELDS.filter((f) => ai?.[f] === true);

/** The confirmed facts about what is being listed. This is the only thing the AI writer or the template ever sees. */
export function listingFacts(l: Listing): Record<string, unknown> {
  const facts: Record<string, unknown> = {};
  const put = (k: string, v: unknown) => { if (v !== null && v !== undefined && String(v).trim() !== "") facts[k] = v; };
  put("brand", l.brand); put("name", l.product_name ?? l.quick_name); put("model", l.model);
  put("category", [l.category, l.subcategory].filter(Boolean).join(" / "));
  put("size", l.size); put("color", l.color); put("pattern", l.pattern); put("style", l.style);
  put("material", l.overrides?.material ?? (l.variant_material || l.product_material));
  put("condition", l.condition ? CONDITION_LABEL[l.condition] ?? l.condition : null);
  put("defects", l.defects);
  if (l.overrides?.measurements) facts.measurements = l.overrides.measurements;
  else if (l.measurements && Object.keys(l.measurements).length) facts.measurements = l.measurements;
  put("authenticity_documentation", l.authenticity_notes);
  if (l.quantity > 1) facts.quantity_available = l.quantity;
  return facts;
}

/** "Start from the facts": assembles brand + name + size + color + condition. No AI, nothing invented. */
export function templateFill(l: Listing): { title: string; description: string; keywords: string } {
  const f = listingFacts(l);
  const s = (k: string) => (typeof f[k] === "string" ? (f[k] as string) : "");
  const title = [s("brand"), s("name"), s("size") && `Size ${s("size")}`, s("color"), s("condition")].filter(Boolean).join(" ").slice(0, 80).trim();
  const lines: string[] = [];
  const head = [s("brand"), s("name")].filter(Boolean).join(" ");
  if (head) lines.push(head);
  for (const [label, key] of [["Size", "size"], ["Color", "color"], ["Pattern", "pattern"], ["Material", "material"], ["Condition", "condition"]] as const)
    if (s(key)) lines.push(`${label}: ${s(key)}`);
  if (s("defects")) lines.push(`Flaws: ${s("defects")}`);
  if (f.measurements) lines.push(`Measurements: ${typeof f.measurements === "string" ? f.measurements : measurementsText(f.measurements as Record<string, unknown>)}`);
  const keywords = [...new Set([s("brand"), s("name"), s("category").split(" / ")[0], s("color"), s("size")].filter(Boolean).map((x) => x.toLowerCase()))].join(", ");
  return { title, description: lines.join("\n"), keywords };
}

// ---------- creating drafts ----------

/** Can this item be on this place while it is also on others? Blocks when either side says no; warns when she hasn't confirmed. */
export async function crossListCheck(tx: Tx, itemId: string, channelId: string | null, excludeListingId?: string | null): Promise<{ block: string | null; warn: string | null }> {
  const others = await tx<{ channel_id: string | null; name: string | null; crosslist_allowed: string | null }[]>`
    select l.channel_id, c.name, c.crosslist_allowed from listings l left join channels c on c.id = l.channel_id
    where l.item_id = ${itemId} and l.status in ${tx(OPEN)} and l.channel_id is not null
      and l.channel_id is distinct from ${channelId} and l.id is distinct from ${excludeListingId ?? null}`;
  if (!channelId || !others.length) return { block: null, warn: null };
  const mine = (await tx<{ name: string; crosslist_allowed: string }[]>`select name, crosslist_allowed from channels where id = ${channelId}`)[0];
  if (!mine) return { block: null, warn: null };
  const names = [...new Set(others.map((o) => o.name))].join(" and ");
  if (mine.crosslist_allowed === "no") return { block: `${mine.name} is marked as not allowing the same item to be listed elsewhere, and this item already has a listing for ${names}.`, warn: null };
  const no = others.find((o) => o.crosslist_allowed === "no");
  if (no) return { block: `This item already has a listing for ${no.name}, which is marked as not allowing the same item to be listed elsewhere.`, warn: null };
  const unsure = [mine, ...others].filter((c) => c.crosslist_allowed === "unknown").map((c) => c.name);
  return { block: null, warn: unsure.length ? `You haven't confirmed whether ${[...new Set(unsure)].join(" and ")} allows listing the same item in more than one place. Worth a quick check.` : null };
}

async function assertChannelOpen(tx: Tx, channelId: string | null): Promise<Channel | null> {
  if (!channelId) return null;
  const ch = (await listChannels(tx)).find((c) => c.id === channelId);
  if (!ch) throw new UserError("That place to sell wasn't found.");
  const why = listingBlockReason(ch);
  if (why) throw new UserError(why);
  return ch;
}

/** How many identical items (same product and size/color) are in stock with no live listing. */
export async function availableIdentical(tx: Tx, productId: string, variantId: string | null): Promise<number> {
  return (await tx`
    select count(*)::int as n from items i
    where i.product_id = ${productId} and i.variant_id is not distinct from ${variantId} and i.status = 'in_stock'
      and not exists (select 1 from listings l where l.item_id = i.id and l.status = 'active')`)[0].n as number;
}

/**
 * Start a draft for one item, or for several identical items (product + size/color with a quantity) where that place allows it.
 * Refuses when the account there is restricted, suspended, closed, off or not set up, and says why.
 */
export async function createDraft(tx: Tx, a: { itemId?: string | null; productId?: string | null; variantId?: string | null; quantity?: number; channelId?: string | null }): Promise<{ id: string; existing: boolean; warn: string | null }> {
  const channelId = a.channelId || null;
  const channel = await assertChannelOpen(tx, channelId);
  if (a.itemId) {
    const item = (await tx`select i.id, i.item_code, i.status, p.suggested_price_cents from items i left join products p on p.id = i.product_id where i.id = ${a.itemId}`)[0];
    if (!item) throw new UserError("Item not found.");
    if (item.status === "reserved") throw new UserError(`${item.item_code} is on hold, so it can't be listed right now. Release the hold first.`);
    if (item.status === "returned") throw new UserError(`${item.item_code} came back as a return and hasn't been checked yet. Check it in under What's Available first.`);
    if (!["in_stock", "listed"].includes(item.status)) throw new UserError(`${item.item_code} can't be listed right now because it is ${String(item.status).replace(/_/g, " ")}.`);
    const same = (await tx`select id from listings where item_id = ${a.itemId} and channel_id is not distinct from ${channelId} and status in ${tx(OPEN)} order by created_at limit 1`)[0];
    if (same) return { id: same.id, existing: true, warn: null };
    const cross = await crossListCheck(tx, a.itemId, channelId);
    if (cross.block) throw new UserError(cross.block);
    const row = await tx`
      insert into listings (item_id, channel_id, price_cents, price_basis, quantity)
      values (${a.itemId}, ${channelId}, ${item.suggested_price_cents}, ${item.suggested_price_cents != null ? "manual" : null}, 1) returning id`;
    return { id: row[0].id, existing: false, warn: cross.warn };
  }
  if (!a.productId) throw new UserError("Choose an item to list.");
  const qty = a.quantity ?? 1;
  if (!channel) throw new UserError("Choose where this will be listed. Listing several identical items together depends on that place's rules.");
  if (channel.quantity_listings !== "yes") throw new UserError(channel.quantity_listings === "no"
    ? `${channel.name} is marked as one listing per item, so list these one at a time.`
    : `You haven't confirmed that ${channel.name} allows one listing for several identical items. Check its rules, then set that under Where I Sell.`);
  if (channel.requires_individual_photos) throw new UserError(`${channel.name} needs each item's own photos, so list these one at a time.`);
  const product = (await tx`select id, suggested_price_cents from products where id = ${a.productId}`)[0];
  if (!product) throw new UserError("Product not found.");
  const available = await availableIdentical(tx, a.productId, a.variantId ?? null);
  if (!Number.isInteger(qty) || qty < 1) throw new UserError("Enter how many to list.");
  if (qty > available) throw new UserError(available ? `Only ${available} of these ${available === 1 ? "is" : "are"} in stock and not already listed.` : "None of these are in stock and unlisted right now.");
  const row = await tx`
    insert into listings (product_id, variant_id, channel_id, price_cents, price_basis, quantity)
    values (${a.productId}, ${a.variantId ?? null}, ${channelId}, ${product.suggested_price_cents}, ${product.suggested_price_cents != null ? "manual" : null}, ${qty}) returning id`;
  return { id: row[0].id, existing: false, warn: null };
}

// ---------- editing ----------

export type DraftInput = {
  title?: string | null; description?: string | null; keywords?: string | null;
  priceCents?: number | null; minPriceCents?: number | null; priceBasis?: "comps" | "owner_rule" | "manual" | null; channelId?: string | null;
  /** details that should read differently on this listing than on the item. A value equal to the item's own is stored as "same as the item". */
  details?: Partial<Record<DetailField, string | null>>;
};

const norm = (v: string | null | undefined) => { const s = (v ?? "").trim(); return s === "" ? null : s; };

/**
 * Save edits to a draft. Editing an AI-written field clears its "please check" mark (she has now touched it).
 * Changing an approved listing sends it back to draft, so what gets posted is always what was approved.
 */
export async function saveDraft(tx: Tx, id: string, a: DraftInput): Promise<{ status: string; reopened: boolean }> {
  const l = (await tx`select * from listings where id = ${id} for update`)[0];
  if (!l) throw new UserError("Listing not found.");
  if (!OPEN.includes(l.status)) throw new UserError(`This listing is ${LISTING_STATUS_LABEL[l.status]?.toLowerCase() ?? l.status} and can't be edited.`);
  const next = {
    title: a.title === undefined ? l.title : norm(a.title), description: a.description === undefined ? l.description : norm(a.description),
    keywords: a.keywords === undefined ? l.keywords : norm(a.keywords),
    price_cents: a.priceCents === undefined ? l.price_cents : a.priceCents, min_price_cents: a.minPriceCents === undefined ? l.min_price_cents : a.minPriceCents,
    channel_id: a.channelId === undefined ? l.channel_id : a.channelId || null,
  };
  if (next.title && next.title.length > 200) throw new UserError("That title is very long. Most places cut titles off around 80 characters.");
  if (next.price_cents != null && next.price_cents < 0) throw new UserError("The price can't be negative.");
  if (next.min_price_cents != null && next.price_cents != null && next.min_price_cents > next.price_cents) throw new UserError("The lowest price you'd take is higher than the asking price.");
  const channelChanged = next.channel_id !== l.channel_id;
  if (channelChanged) {
    if (l.status !== "draft") throw new UserError("To move this to a different place, end this listing and start a new draft.");
    await assertChannelOpen(tx, next.channel_id);
    if (l.item_id) { const cross = await crossListCheck(tx, l.item_id, next.channel_id, id); if (cross.block) throw new UserError(cross.block); }
    if (next.channel_id && (await tx`select 1 from listings where item_id = ${l.item_id} and channel_id = ${next.channel_id} and id <> ${id} and status in ${tx(OPEN)}`).length && l.item_id)
      throw new UserError("This item already has a listing for that place.");
  }
  // per-listing details: only what differs from the item is stored
  const det: ListingDetails = { brand: l.brand, category: l.category, size: l.size, color: l.color, material: l.material, condition: l.condition, measurements: l.measurements };
  let detailsChanged = false;
  if (a.details) {
    const verified = (await getListing(tx, id))!.verified;
    for (const f of DETAIL_FIELDS) {
      if (a.details[f] === undefined) continue;
      let v = norm(a.details[f]);
      if (f === "condition" && v && !CONDITION_LABEL[v]) throw new UserError("Choose a condition from the list.");
      if (v && v.length > (f === "measurements" ? 500 : 120)) throw new UserError(`That ${f} is too long.`);
      if (v !== null && v === (verified[f] ?? null)) v = null;
      if (v !== det[f]) { det[f] = v; detailsChanged = true; }
    }
  }
  const ai: Record<string, unknown> = { ...(l.ai_fields ?? {}) };
  for (const f of AI_FIELDS) if (ai[f] === true && next[f] !== l[f]) { delete ai[f]; ai._edited = true; }
  const priceChanged = Number(next.price_cents ?? -1) !== Number(l.price_cents ?? -1);
  const basis = next.price_cents == null ? null : priceChanged ? a.priceBasis ?? "manual" : l.price_basis ?? "manual";
  const contentChanged = next.title !== l.title || next.description !== l.description || next.keywords !== l.keywords || priceChanged
    || Number(next.min_price_cents ?? -1) !== Number(l.min_price_cents ?? -1) || channelChanged || detailsChanged;
  const reopened = l.status === "ready" && contentChanged;
  const r = await tx`
    update listings set title = ${next.title}, description = ${next.description}, keywords = ${next.keywords},
      price_cents = ${next.price_cents}, min_price_cents = ${next.min_price_cents}, price_basis = ${basis}, channel_id = ${next.channel_id},
      ai_fields = ${tx.json(ai as never)},
      brand = ${det.brand}, category = ${det.category}, size = ${det.size}, color = ${det.color}, material = ${det.material},
      condition = ${det.condition}, measurements = ${det.measurements},
      status = ${reopened ? "draft" : l.status}, approved_by = ${reopened ? null : l.approved_by}, approved_at = ${reopened ? null : l.approved_at}
    where id = ${id} returning status`;
  if (!r.length) throw new UserError("That couldn't be saved. Only the owner or a partner can edit listings.");
  await settleSuggestion(tx, ai);
  return { status: r[0].status, reopened };
}

async function settleSuggestion(tx: Tx, ai: Record<string, unknown>) {
  if (typeof ai._suggestion !== "string" || pendingAiFields(ai).length) return;
  await tx`update ai_suggestions set status = ${ai._edited ? "partially_accepted" : "accepted"}, reviewed_by = app.uid(), reviewed_at = now() where id = ${ai._suggestion} and status = 'pending'`;
}

/** "Looks good": she has read an AI-written field and is keeping it as is. */
export async function confirmAiField(tx: Tx, id: string, field: AiField): Promise<void> {
  if (!AI_FIELDS.includes(field)) throw new UserError("Unknown field.");
  const l = (await tx`select ai_fields from listings where id = ${id} for update`)[0];
  if (!l) throw new UserError("Listing not found.");
  const ai: Record<string, unknown> = { ...(l.ai_fields ?? {}) };
  delete ai[field];
  const r = await tx`update listings set ai_fields = ${tx.json(ai as never)} where id = ${id} returning id`;
  if (!r.length) throw new UserError("Only the owner or a partner can confirm AI suggestions.");
  await settleSuggestion(tx, ai);
}

/** Fill the title, description and keywords from the facts on file. Only fills blanks unless overwrite is set. */
export async function fillFromFacts(tx: Tx, id: string, overwrite = false): Promise<void> {
  const l = await getListing(tx, id);
  if (!l) throw new UserError("Listing not found.");
  const t = templateFill(l);
  if (!t.title) throw new UserError("There aren't enough facts on file yet. Add the brand, name, size or condition to the item first.");
  await saveDraft(tx, id, {
    title: overwrite || !l.title ? t.title : undefined, description: overwrite || !l.description ? t.description : undefined,
    keywords: overwrite || !l.keywords ? t.keywords : undefined,
  });
}

/**
 * Store what the AI wrote as a suggestion and put it in the draft, marked "please check" field by field.
 * The AI call itself happens outside the database transaction; this only records its result.
 */
export type DraftConfidence = Partial<Record<"title" | "description" | "keywords", "high" | "medium" | "low">>;
/** The AI's confidence per field of a draft, as stored in ai_fields._confidence. Unknown or missing values come back as absent. */
export function draftConfidence(aiFields: Record<string, unknown> | null | undefined): DraftConfidence {
  const c = (aiFields?._confidence ?? {}) as Record<string, unknown>;
  const out: DraftConfidence = {};
  for (const k of ["title", "description", "keywords"] as const) if (c[k] === "high" || c[k] === "medium" || c[k] === "low") out[k] = c[k];
  return out;
}

export async function applyAiDraft(tx: Tx, id: string, draft: { title?: string; description?: string; keywords?: string[]; unverified?: string[]; confidence?: DraftConfidence }, model: string): Promise<string> {
  const l = (await tx`select id, item_id, product_id, status from listings where id = ${id} for update`)[0];
  if (!l) throw new UserError("Listing not found.");
  if (l.status !== "draft") throw new UserError("AI writing is for drafts. Edit this one by hand, or end it and start a new draft.");
  const title = norm(draft.title)?.slice(0, 200) ?? null, description = norm(draft.description);
  const keywords = norm(Array.isArray(draft.keywords) ? draft.keywords.filter((k) => typeof k === "string").join(", ") : null);
  if (!title && !description) throw new UserError("The AI answer came back empty. Nothing was changed.");
  const suggestion = {
    title: { value: title }, description: { value: description }, keywords: { value: keywords },
    unverified: Array.isArray(draft.unverified) ? draft.unverified.filter((u) => typeof u === "string") : [],
    confidence: draftConfidence({ _confidence: draft.confidence }),
  };
  const s = (await tx`
    insert into ai_suggestions (item_id, product_id, kind, model, suggestion) values (${l.item_id}, ${l.product_id}, 'listing', ${model}, ${tx.json(suggestion as never)}) returning id`)[0];
  const ai: Record<string, unknown> = { _suggestion: s.id, _unverified: suggestion.unverified, _confidence: suggestion.confidence };
  if (title) ai.title = true; if (description) ai.description = true; if (keywords) ai.keywords = true;
  const r = await tx`
    update listings set title = coalesce(${title}, title), description = coalesce(${description}, description), keywords = coalesce(${keywords}, keywords),
      ai_fields = ${tx.json(ai as never)} where id = ${id} returning id`;
  if (!r.length) throw new UserError("Only the owner or a partner can edit listings.");
  return s.id;
}

// ---------- approval and the manual "I posted it" steps ----------

/** Owner or partner approval: draft becomes ready. Nothing is sent anywhere. */
export async function approveListing(tx: Tx, id: string, userId: string): Promise<void> {
  if (!(await tx`select app.is_admin() as ok`)[0].ok) throw new UserError("Only the owner or a partner can approve a listing.");
  const l = await getListing(tx, id);
  if (!l) throw new UserError("Listing not found.");
  if (l.status !== "draft") throw new UserError(l.status === "ready" ? "This listing is already approved." : "Only a draft can be approved.");
  if (!l.title) throw new UserError("Add a title before approving.");
  if (l.price_cents == null) throw new UserError("Add an asking price before approving.");
  if (!l.channel_id) throw new UserError("Choose where this will be listed before approving.");
  await assertChannelOpen(tx, l.channel_id);
  const pending = pendingAiFields(l.ai_fields);
  if (pending.length) throw new UserError(`Check the AI-written ${pending.join(" and ")} first: edit ${pending.length === 1 ? "it" : "them"} or tap "Looks good".`);
  if (l.item_id && !["in_stock", "listed"].includes(l.item_status ?? "")) throw new UserError(`${l.item_code} isn't available to list right now (${String(l.item_status).replace(/_/g, " ")}).`);
  if (l.item_id) { const cross = await crossListCheck(tx, l.item_id, l.channel_id, id); if (cross.block) throw new UserError(cross.block); }
  await tx`update listings set status = 'ready', approved_by = ${userId}, approved_at = now() where id = ${id} and status = 'draft'`;
}

/** "I posted it": a manual confirmation after she lists it herself. Only an approved listing can be marked listed. */
export async function markListed(tx: Tx, id: string, a: { externalId?: string | null; externalUrl?: string | null } = {}): Promise<void> {
  const l = await getListing(tx, id);
  if (!l) throw new UserError("Listing not found.");
  if (l.status === "draft") throw new UserError("This listing needs the owner's approval before it can be marked as listed.");
  if (l.status !== "ready") throw new UserError("Only an approved listing can be marked as listed.");
  await assertChannelOpen(tx, l.channel_id);
  const url = norm(a.externalUrl);
  if (url && !/^https:\/\/\S+$/i.test(url)) throw new UserError("The link should start with https://");
  const ext = norm(a.externalId);
  if (ext && (await tx`select 1 from listings where channel_id = ${l.channel_id} and external_id = ${ext} and id <> ${id}`).length) throw new UserError("Another listing already uses that listing number.");
  if (l.item_id) {
    const cross = await crossListCheck(tx, l.item_id, l.channel_id, id);
    if (cross.block) throw new UserError(cross.block);
    const moved = await tx`update items set status = 'listed', listed_at = coalesce(listed_at, now()) where id = ${l.item_id} and status in ('in_stock','listed') returning id`;
    if (!moved.length) throw new UserError(`${l.item_code} isn't available any more (${String(l.item_status).replace(/_/g, " ")}), so this can't be marked as listed.`);
  } else {
    const picks = await tx<{ id: string }[]>`
      select i.id from items i
      where i.product_id = ${l.product_id} and i.variant_id is not distinct from ${l.variant_id} and i.status = 'in_stock'
        and not exists (select 1 from listings x where x.item_id = i.id and x.status = 'active')
      order by i.item_seq limit ${l.quantity} for update of i`;
    if (picks.length < l.quantity) throw new UserError(`Only ${picks.length} of these ${picks.length === 1 ? "is" : "are"} still in stock and unlisted. Lower the quantity first.`);
    const ids = picks.map((p) => p.id);
    await tx`insert into listing_items (listing_id, item_id) select ${id}, unnest(${ids}::uuid[])`;
    await tx`update items set status = 'listed', listed_at = coalesce(listed_at, now()) where id in ${tx(ids)}`;
  }
  const r = await tx`update listings set status = 'active', published_at = now(), external_id = ${ext}, external_url = ${url} where id = ${id} and status = 'ready' returning id`;
  if (!r.length) throw new UserError("Only the owner or a partner can mark a listing as listed.");
}

/** End a listing. Its item goes back in stock unless it sold or is still listed somewhere else. */
export async function endListing(tx: Tx, id: string): Promise<void> {
  const l = (await tx`select id, status, item_id from listings where id = ${id} for update`)[0];
  if (!l) throw new UserError("Listing not found.");
  if (!["draft", "ready", "active", "delist_needed"].includes(l.status)) throw new UserError("This listing is already closed.");
  const r = await tx`update listings set status = 'ended' where id = ${id} returning id`;
  if (!r.length) throw new UserError("Only the owner or a partner can end a listing.");
  await tx`update tasks set status = 'done', done_by = app.uid(), done_at = now() where listing_id = ${id} and kind = 'delist' and status = 'open'`;
  // nothing is left to change on a listing that is down
  await tx`update tasks set status = 'dismissed', done_at = now() where listing_id = ${id} and kind in ('update_quantity','pause_listing','resume_listing','update_price') and status = 'open'`;
  if (l.status !== "active") return;
  await tx`
    update items i set status = 'in_stock'
    where i.status = 'listed'
      and (i.id = ${l.item_id} or i.id in (select li.item_id from listing_items li where li.listing_id = ${id}))
      and not exists (select 1 from listings x where x.item_id = i.id and x.status = 'active')
      and not exists (select 1 from listing_items li join listings x on x.id = li.listing_id where li.item_id = i.id and x.status = 'active')`;
}

/** For a "several identical items" listing that is live: how many of its items are still unsold. */
export async function quantityRemaining(tx: Tx, listingId: string): Promise<{ total: number; remaining: number }> {
  const r = (await tx`
    select count(*)::int as total, count(*) filter (where i.status = 'listed')::int as remaining
    from listing_items li join items i on i.id = li.item_id where li.listing_id = ${listingId}`)[0];
  return { total: r.total, remaining: r.remaining };
}

// ---------- money estimates (canFin only) ----------

export type MoneyEstimate = {
  feesSet: boolean; feesCents: number | null; feesVerified: boolean;
  costCents: number | null; costNote: string | null; profitCents: number | null;
};
/** Estimated fees and profit for a draft. Only call for people with money access: it reads item costs. */
export async function estimateListing(tx: Tx, l: Listing, channel: Channel | null): Promise<MoneyEstimate> {
  const set = feesSet(channel);
  const fees = set && l.price_cents != null ? (() => { const f = estimateFees(channel, l.price_cents!); return f.marketplace + f.processing; })() : null;
  let costCents: number | null = null, costNote: string | null = null;
  if (l.item_id) {
    costCents = (await tx`select cost_cents from item_costs where item_id = ${l.item_id}`)[0]?.cost_cents ?? null;
    if (costCents === null) costNote = "This item's cost is unknown, so profit can't be estimated.";
  } else if (l.product_id) {
    const c = (await tx`
      select count(*)::int as n, count(c.cost_cents)::int as known, min(c.cost_cents) as lo, max(c.cost_cents) as hi
      from items i join item_costs c on c.item_id = i.id
      where i.product_id = ${l.product_id} and i.variant_id is not distinct from ${l.variant_id} and i.status in ('in_stock','listed')`)[0];
    if (c.n > 0 && c.known === c.n && Number(c.lo) === Number(c.hi)) costCents = Number(c.lo);
    else costNote = c.known < c.n ? "Some of these items have no known cost, so profit can't be estimated." : "These items cost different amounts, so profit varies by item.";
  }
  const profit = costCents !== null && fees !== null && l.price_cents != null ? l.price_cents - fees - costCents : null;
  return { feesSet: set, feesCents: fees, feesVerified: !!channel?.fees_verified, costCents, costNote, profitCents: profit };
}

// ---------- price ideas: only from her comps, her own sales, or her own rules ----------

/** Median in whole cents (the middle value; for an even count, the average of the middle two, rounded half up). */
export function medianCents(values: number[]): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b), mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.floor((v[mid - 1] + v[mid] + 1) / 2);
}

export type Comp = { id: string; product_id: string | null; item_id: string | null; source: string; sold_price_cents: number; sold_on: string | null; url: string | null; note: string | null };
export type PriceRule = {
  id: string; name: string; brand: string | null; category: string | null; multiple_of_cost_bp: number | null; percent_of_retail_bp: number | null;
  min_margin_bp: number | null; floor_cents: number | null; active: boolean;
};
export type PriceSuggestion = {
  comps: { count: number; entered: number; ownSales: number; medianCents: number; lowCents: number; highCents: number } | null;
  rule: { id: string; name: string; askingCents: number | null; minimumCents: number | null; lines: string[] } | null;
  /** why there is no suggestion, in plain words */
  why: string[];
};

export async function listComps(tx: Tx, productId: string | null, itemId: string | null): Promise<Comp[]> {
  if (!productId && !itemId) return [];
  return tx<Comp[]>`
    select id, product_id, item_id, source, sold_price_cents, sold_on::text as sold_on, url, note from comps
    where source <> 'own_sales' and ((${productId}::uuid is not null and product_id = ${productId}) or (${itemId}::uuid is not null and item_id = ${itemId}))
    order by sold_on desc nulls last, created_at desc`;
}

export async function addComp(tx: Tx, a: { productId?: string | null; itemId?: string | null; source: string; soldPriceCents: number | null; soldOn?: string | null; url?: string | null; note?: string | null }): Promise<string> {
  if (!a.productId && !a.itemId) throw new UserError("A sold example needs to be tied to an item or product.");
  const source = a.source.trim();
  if (!source) throw new UserError("Say where you saw this sold price, like the marketplace name.");
  if (source.toLowerCase() === "own_sales") throw new UserError("Your own sales are counted automatically. Enter where else you saw this price.");
  if (a.soldPriceCents == null || a.soldPriceCents < 0) throw new UserError("Enter the price it sold for.");
  const on = norm(a.soldOn);
  if (on && !/^\d{4}-\d{2}-\d{2}$/.test(on)) throw new UserError("Pick the date it sold, or leave it blank.");
  const url = norm(a.url);
  if (url && !/^https?:\/\/\S+$/i.test(url)) throw new UserError("The link should start with https://");
  const r = await tx`
    insert into comps (product_id, item_id, source, sold_price_cents, sold_on, url, note)
    values (${a.productId ?? null}, ${a.productId ? null : a.itemId ?? null}, ${source}, ${a.soldPriceCents}, ${on}, ${url}, ${norm(a.note)}) returning id`;
  return r[0].id;
}
export async function deleteComp(tx: Tx, id: string): Promise<void> {
  const r = await tx`delete from comps where id = ${id} returning id`;
  if (!r.length) throw new UserError("That example couldn't be removed.");
}

export async function listPriceRules(tx: Tx): Promise<PriceRule[]> {
  return tx<PriceRule[]>`select id, name, brand, category, multiple_of_cost_bp, percent_of_retail_bp, min_margin_bp, floor_cents, active from price_rules order by active desc, created_at desc`;
}

/** "3" or "2.5" (times cost) to basis points of cost (30000, 25000). Blank is null. */
export function parseMultipleBp(input: string | null | undefined): number | null {
  const s = String(input ?? "").trim().replace(/x$/i, "").trim();
  if (s === "") return null;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) throw new UserError("The multiple should be a number like 3 or 2.5.");
  const [whole, frac = ""] = s.split(".");
  const n = (Number(whole) * 100 + Number((frac + "00").slice(0, 2))) * 100;
  if (n <= 0) throw new UserError("The multiple should be more than zero.");
  return n;
}

export async function savePriceRule(tx: Tx, a: { id?: string | null; name: string; brand?: string | null; category?: string | null; multipleOfCostBp?: number | null; percentOfRetailBp?: number | null; minMarginBp?: number | null; floorCents?: number | null; active?: boolean }): Promise<string> {
  const name = a.name.trim();
  if (!name) throw new UserError("Give this rule a name.");
  if (a.multipleOfCostBp == null && a.percentOfRetailBp == null && a.minMarginBp == null && a.floorCents == null) throw new UserError("Fill in at least one part of the rule.");
  if (a.minMarginBp != null && a.minMarginBp >= 10000) throw new UserError("The margin has to be under 100%.");
  if (a.floorCents != null && a.floorCents < 0) throw new UserError("The lowest price can't be negative.");
  const v = [name, norm(a.brand), norm(a.category), a.multipleOfCostBp ?? null, a.percentOfRetailBp ?? null, a.minMarginBp ?? null, a.floorCents ?? null, a.active ?? true] as const;
  const r = a.id
    ? await tx`update price_rules set name = ${v[0]}, brand = ${v[1]}, category = ${v[2]}, multiple_of_cost_bp = ${v[3]}, percent_of_retail_bp = ${v[4]}, min_margin_bp = ${v[5]}, floor_cents = ${v[6]}, active = ${v[7]} where id = ${a.id} returning id`
    : await tx`insert into price_rules (name, brand, category, multiple_of_cost_bp, percent_of_retail_bp, min_margin_bp, floor_cents, active) values (${v[0]}, ${v[1]}, ${v[2]}, ${v[3]}, ${v[4]}, ${v[5]}, ${v[6]}, ${v[7]}) returning id`;
  if (!r.length) throw new UserError("That rule couldn't be saved.");
  return r[0].id;
}
export async function setPriceRuleActive(tx: Tx, id: string, active: boolean): Promise<void> {
  const r = await tx`update price_rules set active = ${active} where id = ${id} returning id`;
  if (!r.length) throw new UserError("That rule couldn't be changed.");
}
export async function deletePriceRule(tx: Tx, id: string): Promise<void> {
  const r = await tx`delete from price_rules where id = ${id} returning id`;
  if (!r.length) throw new UserError("That rule couldn't be removed.");
}

/** Apply one of her rules. Pure math, integer cents. Parts that need a cost or retail price she hasn't entered are skipped and explained. */
export function applyPriceRule(rule: PriceRule, a: { costCents: number | null; retailCents: number | null; fees: { fee_percent_bp: number; processing_percent_bp: number; processing_fixed_cents: number } | null }): { askingCents: number | null; minimumCents: number | null; lines: string[] } {
  const lines: string[] = [], asks: number[] = [], mins: number[] = [];
  const money = (c: number) => `$${Math.floor(c / 100).toLocaleString("en-US")}.${String(c % 100).padStart(2, "0")}`;
  const times = (b: number) => String(b / 10000).replace(/\.0+$/, "");
  const pct = (b: number) => String(b / 100).replace(/\.0+$/, "");
  if (rule.multiple_of_cost_bp != null) {
    if (a.costCents == null) lines.push(`${times(rule.multiple_of_cost_bp)} times cost: skipped, this item's cost is unknown`);
    else { const v = bp(a.costCents, rule.multiple_of_cost_bp); asks.push(v); lines.push(`${times(rule.multiple_of_cost_bp)} times your cost of ${money(a.costCents)} = ${money(v)}`); }
  }
  if (rule.percent_of_retail_bp != null) {
    if (a.retailCents == null) lines.push(`${pct(rule.percent_of_retail_bp)}% of retail: skipped, no retail price on the product`);
    else { const v = bp(a.retailCents, rule.percent_of_retail_bp); asks.push(v); lines.push(`${pct(rule.percent_of_retail_bp)}% of the ${money(a.retailCents)} retail price = ${money(v)}`); }
  }
  if (rule.min_margin_bp != null) {
    if (a.costCents == null) lines.push(`Keep at least ${pct(rule.min_margin_bp)}%: skipped, this item's cost is unknown`);
    else {
      const den = 10000 - rule.min_margin_bp - (a.fees ? a.fees.fee_percent_bp + a.fees.processing_percent_bp : 0);
      if (den <= 0) lines.push(`Keep at least ${pct(rule.min_margin_bp)}%: not possible with this place's fees`);
      else {
        const num = BigInt(a.costCents + (a.fees?.processing_fixed_cents ?? 0)) * 10000n, d = BigInt(den);
        const v = Number((num + d - 1n) / d);
        mins.push(v);
        lines.push(`To keep at least ${pct(rule.min_margin_bp)}% after ${a.fees ? "estimated fees" : "cost (fees for this place aren't set, so they're left out)"}: no lower than ${money(v)}`);
      }
    }
  }
  if (rule.floor_cents != null) { mins.push(rule.floor_cents); lines.push(`Never below ${money(rule.floor_cents)}`); }
  const minimum = mins.length ? Math.max(...mins) : null;
  let asking = asks.length ? Math.max(...asks) : null;
  if (asking != null && minimum != null && asking < minimum) { asking = minimum; lines.push(`Asking price raised to your minimum of ${money(minimum)}`); }
  return { askingCents: asking, minimumCents: minimum, lines };
}

/**
 * Price ideas for a listing. Sources are limited to: sold examples she entered, her own completed sales of the same product,
 * and her own pricing rules. With none of those there is no suggestion, and the reasons say why.
 * Reads comps, sales and costs, so without money access it returns nothing and says so.
 */
export async function getPriceSuggestion(tx: Tx, a: { productId: string | null; itemId: string | null; brand: string | null; category: string | null; retailCents: number | null; channel: Channel | null }, canFin: boolean): Promise<PriceSuggestion> {
  if (!canFin) return { comps: null, rule: null, why: ["Price ideas come from sales history, costs and pricing rules, which this account can't see."] };
  const why: string[] = [];
  const entered = (await listComps(tx, a.productId, a.itemId)).map((c) => Number(c.sold_price_cents));
  const own = a.productId ? (await tx<{ price: number }[]>`
    select (s.gross_cents - s.discount_cents) as price from v_sale_profit s join items i on i.id = s.item_id
    where i.product_id = ${a.productId} and s.status = 'completed'`).map((r) => Number(r.price)) : [];
  const all = [...entered, ...own];
  const comps = all.length ? { count: all.length, entered: entered.length, ownSales: own.length, medianCents: medianCents(all)!, lowCents: Math.min(...all), highCents: Math.max(...all) } : null;
  if (!comps) why.push(a.productId ? "No sold examples entered and no past sales of this product yet." : "No sold examples entered yet.");

  const rules = (await listPriceRules(tx)).filter((r) => r.active
    && (!r.brand || r.brand.toLowerCase() === (a.brand ?? "").toLowerCase())
    && (!r.category || r.category.toLowerCase() === (a.category ?? "").toLowerCase()));
  rules.sort((x, y) => (Number(!!y.brand) + Number(!!y.category)) - (Number(!!x.brand) + Number(!!x.category)));
  let rule: PriceSuggestion["rule"] = null;
  if (rules.length) {
    const costCents = a.itemId ? (await tx`select cost_cents from item_costs where item_id = ${a.itemId}`)[0]?.cost_cents ?? null : null;
    const r = applyPriceRule(rules[0], { costCents, retailCents: a.retailCents, fees: feesSet(a.channel) ? a.channel : null });
    rule = { id: rules[0].id, name: rules[0].name, ...r };
    if (r.askingCents == null && r.minimumCents == null) why.push(`Your rule "${rules[0].name}" needs a cost or retail price that isn't on file yet.`);
  } else why.push("No pricing rule of yours matches this item.");
  return { comps, rule, why: comps || (rule && (rule.askingCents != null || rule.minimumCents != null)) ? [] : why };
}

// ---------- photos for manual posting ----------

/** Original photos for a listing: the item's own, or the shared style photos when the item has none and sharing is marked OK. */
export async function listingPhotos(tx: Tx, id: string): Promise<{ code: string; photos: { storage_path: string; display_path: string | null; shot_type: string; shared: boolean }[] } | null> {
  const l = await getListing(tx, id);
  if (!l) return null;
  let photos: { storage_path: string; display_path: string | null; shot_type: string; shared: boolean }[] = [];
  if (l.item_id) photos = await tx`select storage_path, display_path, shot_type, false as shared from photos where item_id = ${l.item_id} and is_original order by sort, created_at`;
  if (!photos.length && l.product_id && (l.shared_photos_ok || !l.item_id))
    photos = await tx`select storage_path, display_path, shot_type, true as shared from photos where product_id = ${l.product_id} and item_id is null and is_original order by sort, created_at`;
  return { code: l.item_code ?? "listing", photos };
}

// ---------- the preparation queue, paged in the database ----------

export type QueuePage = { items: QueueItem[]; counts: Record<Bucket, number>; total: number; page: number; pages: number; pageSize: number };
const BUCKET_FLAG: Record<Bucket, string> = { ready: "b_ready", photos: "b_photos", info: "b_info", cost: "b_cost", price: "b_price", eligibility: "b_elig" };
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * The same sorting into buckets as classifyQueueItem, done by the database so a screen never loads every unlisted item.
 * Items on hold, damaged, returned or otherwise not plain "in stock" are not in the queue at all.
 */
function queueCte(tx: Tx, canFin: boolean, q: string | null) {
  const search = q ? tx`and (i.item_code ilike ${like(q)} or i.quick_name ilike ${like(q)} or p.name ilike ${like(q)} or p.brand ilike ${like(q)})` : tx``;
  return tx`
    with ch as (select id, requires_individual_photos, (enabled and account_status = 'active') as usable from channels),
    base as (
      select i.id, i.item_seq, i.product_id, i.variant_id, i.condition, p.suggested_price_cents, coalesce(p.shared_photos_ok, false) as shared_ok,
             (select count(*)::int from photos ph where ph.item_id = i.id) as photo_count,
             (select count(*)::int from photos ph where ph.product_id = i.product_id and ph.item_id is null) as product_photo_count,
             ${canFin ? tx`(select c.cost_cents is null from item_costs c where c.item_id = i.id)` : tx`false`} as cost_unknown
      from items i left join products p on p.id = i.product_id
      where i.status = 'in_stock'
        and not exists (select 1 from listings l where l.item_id = i.id and l.status = 'active')
        and not exists (select 1 from listing_items li join listings l on l.id = li.listing_id where li.item_id = i.id and l.status = 'active')
        ${search}
    ),
    f as (select b.*, (b.photo_count = 0 and b.product_photo_count > 0 and b.shared_ok) as uses_shared from base b),
    g as (
      select f.id, f.item_seq, f.product_id, f.variant_id,
        (f.photo_count = 0 and not f.uses_shared) as b_photos,
        (f.product_id is null or f.condition is null) as b_info,
        coalesce(f.cost_unknown, false) as b_cost,
        (f.suggested_price_cents is null and not exists (select 1 from listings l where l.item_id = f.id and l.status in ('draft','ready') and l.price_cents is not null)) as b_price,
        case when exists (select 1 from listings l join ch on ch.id = l.channel_id where l.item_id = f.id and l.status in ('draft','ready'))
             then exists (select 1 from listings l join ch on ch.id = l.channel_id where l.item_id = f.id and l.status in ('draft','ready')
                            and (not ch.usable or (ch.requires_individual_photos and f.photo_count = 0)))
             else (not exists (select 1 from ch where usable)) or (f.uses_shared and not exists (select 1 from ch where usable and not requires_individual_photos))
        end as b_elig
      from f
    ),
    queue as (select g.*, not (g.b_photos or g.b_info or g.b_price or g.b_elig) as b_ready from g)`;
}

/** Bucket counts for the tabs, counted by the database. */
export async function queueCounts(tx: Tx, canFin: boolean, q?: string | null): Promise<Record<Bucket, number>> {
  const r = (await tx`${queueCte(tx, canFin, q?.trim() || null)}
    select count(*) filter (where b_ready)::int as ready, count(*) filter (where b_photos)::int as photos, count(*) filter (where b_info)::int as info,
           count(*) filter (where b_cost)::int as cost, count(*) filter (where b_price)::int as price, count(*) filter (where b_elig)::int as eligibility from queue`)[0];
  return { ready: r.ready, photos: r.photos, info: r.info, cost: r.cost, price: r.price, eligibility: r.eligibility };
}

/**
 * One page of one bucket of the preparation queue, oldest item number first so pages don't shuffle between visits.
 * Filtering, searching, counting and paging all happen in the database.
 */
export async function getQueuePage(tx: Tx, canFin: boolean, a: { bucket: Bucket; q?: string | null; page?: number; pageSize?: number }): Promise<QueuePage> {
  const q = a.q?.trim() || null;
  const pageSize = Math.min(Math.max(a.pageSize ?? 25, 1), 100);
  const bucket: Bucket = a.bucket === "cost" && !canFin ? "ready" : a.bucket;
  const counts = await queueCounts(tx, canFin, q);
  const total = counts[bucket], pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Math.floor(a.page ?? 1), 1), pages);
  const ids = (await tx<{ id: string }[]>`${queueCte(tx, canFin, q)}
    select id from queue where ${tx(BUCKET_FLAG[bucket])} order by item_seq limit ${pageSize} offset ${(page - 1) * pageSize}`).map((r) => r.id);
  if (!ids.length) return { items: [], counts, total, page, pages, pageSize };
  const channels = await listChannels(tx);
  const rows = await tx<QueueRow[]>`
    select i.id, i.item_code, i.display_name, i.brand, i.size, i.color, i.condition, i.product_id, i.variant_id, i.location_code, i.photo_path,
           i.photo_count, i.age_days, p.shared_photos_ok, p.suggested_price_cents,
           (select count(*)::int from photos ph where ph.product_id = i.product_id and ph.item_id is null) as product_photo_count,
           coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'channel_id', l.channel_id, 'status', l.status, 'price_cents', l.price_cents))
                     from listings l where l.item_id = i.id and l.status in ('draft','ready')), '[]'::jsonb) as drafts,
           ${canFin ? tx`(select c.cost_cents is not null from item_costs c where c.item_id = i.id)` : tx`null::boolean`} as cost_known
    from v_items i left join products p on p.id = i.product_id where i.id in ${tx(ids)} order by i.item_seq`;
  return { items: rows.map((r) => ({ ...r, ...classifyQueueItem(r, channels) })), counts, total, page, pages, pageSize };
}

/** Ready items that are identical (same product, size and color), for the "list them together" hint. Top few only. */
export async function readyGroups(tx: Tx, canFin: boolean, limit = 5): Promise<{ productId: string; variantId: string | null; name: string; n: number }[]> {
  return tx<{ productId: string; variantId: string | null; name: string; n: number }[]>`${queueCte(tx, canFin, null)}
    select x.product_id as "productId", x.variant_id as "variantId", x.n,
           concat_ws(' · ', p.name, nullif(v.size, ''), nullif(v.color, '')) as name
    from (select product_id, variant_id, count(*)::int as n from queue where b_ready and product_id is not null group by product_id, variant_id having count(*) > 1) x
    join products p on p.id = x.product_id left join variants v on v.id = x.variant_id
    order by x.n desc, p.name limit ${limit}`;
}

/** Drafts or live listings, one page at a time, with the total. */
export async function listListingsPage(tx: Tx, statuses: string[], a: { page?: number; pageSize?: number } = {}): Promise<{ rows: ListingSummary[]; total: number; page: number; pages: number }> {
  const pageSize = Math.min(Math.max(a.pageSize ?? 25, 1), 100);
  const total = statuses.length ? ((await tx`select count(*)::int as n from listings where status in ${tx(statuses)}`)[0].n as number) : 0;
  const pages = Math.max(1, Math.ceil(total / pageSize)), page = Math.min(Math.max(Math.floor(a.page ?? 1), 1), pages);
  if (!total) return { rows: [], total, page, pages };
  const rows = await tx<ListingSummary[]>`
    select l.id, l.status, l.title, l.price_cents, l.quantity, c.name as channel_name, i.item_code,
           coalesce(p.name, i.quick_name, 'Unidentified item') as display_name,
           coalesce((select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1),
                    (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.product_id = p.id and ph.item_id is null order by ph.sort, ph.created_at limit 1)) as photo_path,
           l.updated_at,
           (l.ai_fields ->> 'title' = 'true' or l.ai_fields ->> 'description' = 'true' or l.ai_fields ->> 'keywords' = 'true') as ai_pending
    from listings l left join channels c on c.id = l.channel_id left join items i on i.id = l.item_id
    left join products p on p.id = coalesce(l.product_id, i.product_id)
    where l.status in ${tx(statuses)} order by l.created_at, l.id limit ${pageSize} offset ${(page - 1) * pageSize}`;
  return { rows, total, page, pages };
}

/** The draft before and after this one (oldest first), so she can work through drafts with Next and Previous. */
export async function draftNeighbors(tx: Tx, id: string): Promise<{ prev: string | null; next: string | null; position: number; total: number }> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { prev: null, next: null, position: 0, total: 0 };
  // compared inside the database: a timestamp read into JavaScript loses its microseconds
  const r = (await tx`
    select (select l.id from listings l where l.status in ('draft','ready') and (l.created_at, l.id) < (me.created_at, me.id) order by l.created_at desc, l.id desc limit 1) as prev,
           (select l.id from listings l where l.status in ('draft','ready') and (l.created_at, l.id) > (me.created_at, me.id) order by l.created_at, l.id limit 1) as next,
           (select count(*)::int from listings l where l.status in ('draft','ready') and (l.created_at, l.id) <= (me.created_at, me.id)) as position,
           (select count(*)::int from listings l where l.status in ('draft','ready')) as total
    from listings me where me.id = ${id} and me.status in ('draft','ready')`)[0];
  if (!r) return { prev: null, next: null, position: 0, total: 0 };
  return { prev: r.prev, next: r.next, position: r.position, total: r.total };
}

// ---------- listing to-dos raised by holds, and putting things right after a sale is undone ----------

type ItemRef = { id: string; item_code: string };
/** Units of a "several identical items" listing that can still be sold right now (in stock or listed; not held, sold, returned or damaged). */
const unitsLeft = (tx: Tx) => tx`(select count(*)::int from listing_items x join items xi on xi.id = x.item_id where x.listing_id = l.id and xi.status in ('in_stock','listed','processing'))`;

/** Live listings that include this item: its own listing, or a quantity listing it is part of. */
async function coveringListings(tx: Tx, itemId: string) {
  return tx<{ id: string; channel_id: string | null; channel_name: string | null; multi: boolean; left: number }[]>`
    select l.id, l.channel_id, c.name as channel_name, (l.item_id is null) as multi, ${unitsLeft(tx)} as left
    from listings l left join channels c on c.id = l.channel_id
    where l.status = 'active' and (l.item_id = ${itemId} or exists (select 1 from listing_items li where li.listing_id = l.id and li.item_id = ${itemId}))`;
}

/**
 * An item just went on hold. For every live listing that includes it, raise an urgent to-do: pause or remove the listing,
 * or for a quantity listing with other units still available, lower its quantity. Returns how many were raised.
 */
export async function raiseHoldTasks(tx: Tx, item: ItemRef): Promise<number> {
  const live = await coveringListings(tx, item.id);
  for (const l of live) {
    const where = l.channel_name ?? "the marketplace";
    const qty = l.multi && l.left > 0;
    await tx`insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
             values (${qty ? "update_quantity" : "pause_listing"},
                     ${qty ? `Lower the quantity on ${where} to ${l.left}: ${item.item_code} is on hold` : `Pause or remove the ${where} listing: ${item.item_code} is on hold`},
                     ${`${item.item_code} was put on hold, but it can still sell on ${where} until you change the listing there. This app doesn't change the marketplace for you.`},
                     'urgent', ${item.id}, ${l.id}, now())`;
  }
  return live.length;
}

/**
 * A hold was lifted. To-dos it raised that are still open are no longer needed. Where she had already paused a listing
 * or lowered a quantity for the hold, a to-do is raised to put it back.
 */
export async function settleHoldTasks(tx: Tx, item: ItemRef, since: Date | null): Promise<number> {
  const live = await coveringListings(tx, item.id);
  let raised = 0;
  for (const l of live) {
    const open = await tx`
      update tasks set status = 'dismissed', done_at = now()
      where listing_id = ${l.id} and item_id = ${item.id} and kind in ('pause_listing','update_quantity') and status = 'open' returning id`;
    if (open.length || !since) continue;
    const did = (await tx`select 1 from tasks where listing_id = ${l.id} and item_id = ${item.id} and kind in ('pause_listing','update_quantity') and status = 'done' and created_at >= ${since} limit 1`).length;
    if (!did) continue;
    const where = l.channel_name ?? "the marketplace";
    await tx`insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
             values (${l.multi ? "update_quantity" : "resume_listing"},
                     ${l.multi ? `Raise the quantity on ${where} to ${l.left}: ${item.item_code} is off hold` : `Turn the ${where} listing back on: ${item.item_code} is off hold`},
                     ${`The hold on ${item.item_code} was lifted, so it can be sold on ${where} again.`}, 'normal', ${item.id}, ${l.id}, now())`;
    raised++;
  }
  return raised;
}

/** A held item was sold anyway: the "pause for the hold" to-dos are moot. core.recordSale raises the take-downs that matter now. */
export async function dismissHoldTasks(tx: Tx, itemId: string): Promise<void> {
  await tx`update tasks set status = 'dismissed', done_at = now() where item_id = ${itemId} and kind in ('pause_listing','resume_listing','update_quantity') and status = 'open'`;
}

// Undoing a sale: core.cancelSale puts quantity listings back itself (see restoreQuantityListings in core.ts).

// ---------- "Listings to update now": one inbox for everything she has to change on a marketplace by hand ----------

export const UPDATE_KINDS = ["delist", "update_quantity", "update_price", "pause_listing", "resume_listing"] as const;
export type UpdateKind = (typeof UPDATE_KINDS)[number];
export const UPDATE_KIND_LABEL: Record<UpdateKind, string> = {
  delist: "Take down", update_quantity: "Change quantity", update_price: "Change price", pause_listing: "Pause for a hold", resume_listing: "Turn back on",
};
export type UpdateTask = {
  id: string; kind: UpdateKind; title: string; detail: string | null; urgency: "urgent" | "normal" | "low"; created_at: Date; due_at: Date | null;
  /** urgent and waiting more than an hour */
  overdue: boolean; waiting_minutes: number;
  listing_id: string | null; listing_status: string | null; channel_id: string | null; channel_name: string | null; channel_key: string | null;
  external_id: string | null; external_url: string | null;
  item_code: string | null; display_name: string | null; photo_path: string | null;
  units_left: number | null; from_cents: number | null; to_cents: number | null;
  /** exactly what to change on the marketplace, in plain words */
  change_to: string;
};
const money = (c: number) => `$${Math.floor(c / 100).toLocaleString("en-US")}.${String(c % 100).padStart(2, "0")}`;
function changeTo(t: Pick<UpdateTask, "kind" | "units_left" | "from_cents" | "to_cents">): string {
  if (t.kind === "delist") return "Remove this listing.";
  if (t.kind === "update_quantity") return (t.units_left ?? 0) > 0 ? `Set the quantity to ${t.units_left}.` : "None are left to sell. Remove this listing, or set its quantity to 0.";
  if (t.kind === "update_price") return t.to_cents != null ? `Change the price to ${money(t.to_cents)}${t.from_cents != null ? ` (it is ${money(t.from_cents)} now)` : ""}.` : "Change the price.";
  if (t.kind === "pause_listing") return "Pause or remove this listing until the hold is lifted.";
  return "Turn this listing back on.";
}

/** Every open to-do that means "go change something on a marketplace", most urgent and oldest first. */
export async function listUpdateTasks(tx: Tx, limit = 300): Promise<UpdateTask[]> {
  const rows = await tx<Omit<UpdateTask, "change_to">[]>`
    select t.id, t.kind, t.title, t.detail, t.urgency, t.created_at, t.due_at,
           (t.urgency = 'urgent' and coalesce(t.due_at, t.created_at) < now() - interval '1 hour') as overdue,
           greatest(0, floor(extract(epoch from (now() - t.created_at)) / 60))::int as waiting_minutes,
           t.listing_id, l.status as listing_status, l.channel_id, c.name as channel_name, c.key as channel_key, l.external_id, l.external_url,
           i.item_code, coalesce(i.display_name, lp.name) as display_name,
           coalesce(i.photo_path, (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.product_id = l.product_id and ph.item_id is null order by ph.sort, ph.created_at limit 1)) as photo_path,
           case when t.kind = 'update_quantity' and l.id is not null then ${unitsLeft(tx)} end as units_left,
           (t.data ->> 'from')::bigint as from_cents, (t.data ->> 'to')::bigint as to_cents
    from tasks t left join listings l on l.id = t.listing_id left join channels c on c.id = l.channel_id
    left join v_items i on i.id = t.item_id left join products lp on lp.id = l.product_id
    where t.status = 'open' and t.kind in ${tx(UPDATE_KINDS as unknown as string[])}
    order by (t.urgency = 'urgent') desc, t.created_at, t.id limit ${limit}`;
  return rows.map((r) => ({ ...r, change_to: changeTo(r) }));
}

export type UpdateGroup = { channelId: string | null; channelName: string; channelKey: string | null; tasks: UpdateTask[]; urgent: number; overdue: number };
/** Group the inbox by marketplace so she can do one site at a time. The site with the most pressing work comes first. */
export function groupUpdateTasks(tasks: UpdateTask[]): UpdateGroup[] {
  const groups = new Map<string, UpdateGroup>();
  for (const t of tasks) {
    const k = t.channel_id ?? "none";
    let g = groups.get(k);
    if (!g) { g = { channelId: t.channel_id, channelName: t.channel_name ?? "No marketplace on file", channelKey: t.channel_key, tasks: [], urgent: 0, overdue: 0 }; groups.set(k, g); }
    g.tasks.push(t);
    if (t.urgency === "urgent") g.urgent++;
    if (t.overdue) g.overdue++;
  }
  return [...groups.values()].sort((a, b) => b.overdue - a.overdue || b.urgent - a.urgent || a.channelName.localeCompare(b.channelName));
}

export async function countUpdateTasks(tx: Tx): Promise<{ total: number; urgent: number; overdue: number }> {
  const r = (await tx`
    select count(*)::int as total, count(*) filter (where urgency = 'urgent')::int as urgent,
           count(*) filter (where urgency = 'urgent' and coalesce(due_at, created_at) < now() - interval '1 hour')::int as overdue
    from tasks where status = 'open' and kind in ${tx(UPDATE_KINDS as unknown as string[])}`)[0];
  return { total: r.total, urgent: r.urgent, overdue: r.overdue };
}

/**
 * One-tap "Done": she has made the change on the marketplace.
 *  - take down: the listing is ended here;
 *  - quantity: the listing's quantity here is set to the units still available;
 *  - price: the listing's price here is set to the new price (same step as approving it on Move It Along; owner or partner);
 *  - pause / turn back on: the listing is marked paused / not paused.
 */
export async function completeUpdateTask(tx: Tx, taskId: string, userId?: string | null): Promise<{ kind: UpdateKind }> {
  if (!/^[0-9a-f-]{36}$/i.test(taskId)) throw new UserError("That one was already taken care of.");
  const t = (await tx<{ kind: UpdateKind }[]>`select kind from tasks where id = ${taskId} and status = 'open' and kind in ${tx(UPDATE_KINDS as unknown as string[])}`)[0];
  if (!t) throw new UserError("That one was already taken care of.");
  if (t.kind === "update_price") { await resolveProposal(tx, taskId, "approve", userId); return { kind: t.kind }; }
  const kind = (await tx`select app.complete_listing_task(${taskId}) as kind`)[0].kind as UpdateKind | null;
  if (!kind) throw new UserError("That one was already taken care of.");
  return { kind };
}

// ---------- "What's available": one view of every unit, with no money on it ----------

export const STOCK_BUCKETS = ["available", "on_hold", "reserved", "sold", "returned", "damaged", "missing"] as const;
export type StockBucket = (typeof STOCK_BUCKETS)[number];
export const STOCK_BUCKET_LABEL: Record<StockBucket, string> = {
  available: "Available", on_hold: "On hold", reserved: "Sold, waiting to ship", sold: "Sold and shipped", returned: "Returned, to check", damaged: "Damaged", missing: "Missing",
};

/**
 * THE ONE PLACE that decides which bucket a unit is in. Everything on the What's Available screen reads from this.
 * It is worked out from item status alone, which needs no access to sales, and it matches v_availability.available
 * (migration 0210) exactly; tests/integration.test.ts checks the two agree:
 *   available = in stock, being processed, or listed (and not on hold); on_hold = held; reserved = sold, not yet shipped;
 *   sold = shipped; returned = came back and not yet checked; damaged; missing.
 * A return is not available until someone has checked it; core.bindSaleItem refuses one unless told otherwise.
 * Unattached labels and items that are gone for good (donated, disposed, removed) are not counted.
 */
function stockSource(tx: Tx) {
  return tx`(
    select i.id as item_id, i.product_id, i.variant_id,
           case i.status when 'in_stock' then 'available' when 'processing' then 'available' when 'listed' then 'available'
                         when 'reserved' then 'on_hold' when 'sold' then 'reserved' when 'shipped' then 'sold'
                         when 'returned' then 'returned' when 'damaged' then 'damaged' when 'missing' then 'missing' end as bucket
    from items i where i.status in ('in_stock','processing','listed','reserved','sold','shipped','returned','damaged','missing'))`;
}
/**
 * Sales of "one of these" where the exact unit hasn't been chosen yet, per product and size/color. Each one takes a unit
 * out of what can be promised to anyone else, even though no particular item has changed status. Read from the
 * money-free order_lines view (it has product_id once the ledger migration is in; before that there are no such sales).
 */
const unchosenSales = (tx: Tx) => tx`(
  select (to_jsonb(ol) ->> 'product_id')::uuid as product_id, (to_jsonb(ol) ->> 'variant_id')::uuid as variant_id, count(*)::int as n
  from order_lines ol where ol.item_id is null and ol.status in ('completed','partially_refunded') group by 1, 2)`;
/** Which live listing covers which unit: an item's own listing, or a quantity listing it is part of. */
const liveLinks = (tx: Tx) => tx`(
  select l.id as listing_id, l.channel_id, l.item_id from listings l where l.status = 'active' and l.item_id is not null
  union all
  select l.id, l.channel_id, li.item_id from listings l join listing_items li on li.listing_id = l.id where l.status = 'active')`;

export type StockRow = {
  product_id: string | null; variant_id: string | null; name: string; brand: string | null; size: string | null; color: string | null;
  /** what can be promised to a buyer right now: units in stock or listed, minus sales still waiting for a unit to be chosen */
  available: number;
  /** sold as "one of these", exact unit not chosen yet. Already taken out of available. */
  unchosen: number;
  on_hold: number; reserved: number; sold: number; returned: number; damaged: number; missing: number; total: number;
  /** available units with a live listing anywhere, and how many per marketplace (a unit listed in two places counts in both) */
  listed: number; listed_by: Record<string, number>; not_listed: number;
};
export type StockFilter = { q?: string | null; bucket?: StockBucket | "listed" | "not_listed" | null; channelId?: string | null; page?: number; pageSize?: number };

function stockCte(tx: Tx, a: StockFilter) {
  const q = a.q?.trim() || null;
  const search = q ? tx`and (p.name ilike ${like(q)} or p.brand ilike ${like(q)} or v.size ilike ${like(q)} or v.color ilike ${like(q)}
      or exists (select 1 from items si where si.product_id is not distinct from g.product_id and si.variant_id is not distinct from g.variant_id and (si.item_code ilike ${like(q)} or si.quick_name ilike ${like(q)})))` : tx``;
  const bucket = !a.bucket ? tx`` : a.bucket === "listed" ? tx`and g.listed > 0` : a.bucket === "not_listed" ? tx`and g.available - g.listed > 0`
    : a.bucket === "reserved" ? tx`and (g.reserved > 0 or g.unchosen > 0)`
    : (STOCK_BUCKETS as readonly string[]).includes(a.bucket) ? tx`and g.${tx(a.bucket)} > 0` : tx``;
  const channel = a.channelId && /^[0-9a-f-]{36}$/i.test(a.channelId)
    ? tx`and exists (select 1 from src s2 join links k on k.item_id = s2.item_id where k.channel_id = ${a.channelId} and s2.bucket = 'available'
                      and s2.product_id is not distinct from g.product_id and s2.variant_id is not distinct from g.variant_id)` : tx``;
  return tx`
    with src as ${stockSource(tx)}, links as ${liveLinks(tx)}, unchosen as ${unchosenSales(tx)},
    units as (
      select s.product_id, s.variant_id, count(*)::int as total,
             count(*) filter (where s.bucket = 'available')::int as on_shelf, count(*) filter (where s.bucket = 'on_hold')::int as on_hold,
             count(*) filter (where s.bucket = 'reserved')::int as reserved, count(*) filter (where s.bucket = 'sold')::int as sold,
             count(*) filter (where s.bucket = 'returned')::int as returned, count(*) filter (where s.bucket = 'damaged')::int as damaged,
             count(*) filter (where s.bucket = 'missing')::int as missing,
             count(*) filter (where s.bucket = 'available' and exists (select 1 from links k where k.item_id = s.item_id))::int as listed
      from src s group by s.product_id, s.variant_id
    ),
    g as (
      select u.product_id, u.variant_id, u.total, u.on_hold, u.reserved, u.sold, u.returned, u.damaged, u.missing, u.listed,
             coalesce(n.n, 0) as unchosen, greatest(u.on_shelf - coalesce(n.n, 0), 0) as available
      from units u left join unchosen n on n.product_id is not distinct from u.product_id and n.variant_id is not distinct from u.variant_id
    ),
    rows as (
      select g.*, coalesce(p.name, 'Not matched to a product yet') as name, p.brand, nullif(v.size, '') as size, nullif(v.color, '') as color
      from g left join products p on p.id = g.product_id left join variants v on v.id = g.variant_id
      where true ${search} ${bucket} ${channel}
    )`;
}

/** Per product and size/color: how many units are in each state, and where the available ones are listed. Searched, filtered and paged in the database. */
export async function getAvailability(tx: Tx, a: StockFilter = {}): Promise<{ rows: StockRow[]; total: number; page: number; pages: number; pageSize: number }> {
  const pageSize = Math.min(Math.max(a.pageSize ?? 25, 1), 100);
  const total = (await tx`${stockCte(tx, a)} select count(*)::int as n from rows`)[0].n as number;
  const pages = Math.max(1, Math.ceil(total / pageSize)), page = Math.min(Math.max(Math.floor(a.page ?? 1), 1), pages);
  const rows = await tx<StockRow[]>`${stockCte(tx, a)}
    select r.*, greatest(r.available - r.listed, 0) as not_listed,
           coalesce((select jsonb_object_agg(x.name, x.n) from (
             select c.name, count(distinct s2.item_id)::int as n from src s2 join links k on k.item_id = s2.item_id join channels c on c.id = k.channel_id
             where s2.bucket = 'available' and s2.product_id is not distinct from r.product_id and s2.variant_id is not distinct from r.variant_id group by c.name) x), '{}'::jsonb) as listed_by
    from rows r order by (r.product_id is null), lower(r.name), r.product_id, r.size nulls first, r.color nulls first, r.variant_id
    limit ${pageSize} offset ${(page - 1) * pageSize}`;
  return { rows, total, page, pages, pageSize };
}

/** Whole-studio totals for the top of the screen: the same rows as the list, added up. */
export async function availabilityTotals(tx: Tx): Promise<Record<StockBucket | "listed" | "unchosen", number>> {
  const r = (await tx`${stockCte(tx, {})}
    select coalesce(sum(available), 0)::int as available, coalesce(sum(on_hold), 0)::int as on_hold, coalesce(sum(reserved), 0)::int as reserved,
           coalesce(sum(sold), 0)::int as sold, coalesce(sum(returned), 0)::int as returned, coalesce(sum(damaged), 0)::int as damaged,
           coalesce(sum(missing), 0)::int as missing, coalesce(sum(listed), 0)::int as listed, coalesce(sum(unchosen), 0)::int as unchosen
    from rows`)[0];
  return { available: r.available, on_hold: r.on_hold, reserved: r.reserved, sold: r.sold, returned: r.returned, damaged: r.damaged, missing: r.missing, listed: r.listed, unchosen: r.unchosen };
}

export type StockItem = {
  id: string; item_code: string; display_name: string; status: string; bucket: StockBucket; condition: string | null; defects: string | null;
  location_code: string | null; photo_path: string | null;
  hold_reason: string | null; hold_until: string | null;
  /** every open listing that includes this unit: drafts, approved, live, and ones waiting to be taken down */
  listings: { id: string; status: string; channel_name: string | null; shared: boolean; paused: boolean }[];
};
/** The individual units behind one row of What's Available, with each unit's hold and its listings. */
export async function getStockItems(tx: Tx, a: { productId: string | null; variantId: string | null; bucket?: StockBucket | null; page?: number; pageSize?: number }): Promise<{ items: StockItem[]; total: number; page: number; pages: number }> {
  const pageSize = Math.min(Math.max(a.pageSize ?? 50, 1), 100);
  const bucket = a.bucket && (STOCK_BUCKETS as readonly string[]).includes(a.bucket) ? tx`and s.bucket = ${a.bucket}` : tx``;
  const where = tx`s.product_id is not distinct from ${a.productId} and s.variant_id is not distinct from ${a.variantId} ${bucket}`;
  const total = (await tx`select count(*)::int as n from ${stockSource(tx)} s where ${where}`)[0].n as number;
  const pages = Math.max(1, Math.ceil(total / pageSize)), page = Math.min(Math.max(Math.floor(a.page ?? 1), 1), pages);
  const items = await tx<StockItem[]>`
    select i.id, i.item_code, i.display_name, i.status, s.bucket, i.condition, i.defects, i.location_code, i.photo_path,
           case when i.status = 'reserved' then coalesce(h.reason, 'Set aside (no reason recorded)') end as hold_reason,
           case when i.status = 'reserved' then h.until::text end as hold_until,
           coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'status', l.status, 'channel_name', c.name, 'shared', l.item_id is null, 'paused', l.paused_at is not null) order by l.created_at)
                     from listings l left join channels c on c.id = l.channel_id
                     where l.status in ('draft','ready','active','delist_needed')
                       and (l.item_id = i.id or exists (select 1 from listing_items li where li.listing_id = l.id and li.item_id = i.id))), '[]'::jsonb) as listings
    from ${stockSource(tx)} s join v_items i on i.id = s.item_id left join item_holds h on h.item_id = i.id and h.released_at is null
    where ${where} order by i.item_seq limit ${pageSize} offset ${(page - 1) * pageSize}`;
  return { items, total, page, pages };
}

// ---------- returns and damaged items: the inspection step ----------

export type InspectRow = { id: string; item_code: string; display_name: string; status: string; condition: string | null; defects: string | null; location_code: string | null; photo_path: string | null; updated_at: Date };
/** Items that came back and haven't been looked over yet, plus items marked damaged. */
export async function listToInspect(tx: Tx, a: { status?: "returned" | "damaged"; page?: number; pageSize?: number } = {}): Promise<{ rows: InspectRow[]; total: number; page: number; pages: number; counts: { returned: number; damaged: number } }> {
  const pageSize = Math.min(Math.max(a.pageSize ?? 25, 1), 100);
  const status = a.status === "damaged" ? "damaged" : "returned";
  const c = (await tx`select count(*) filter (where status = 'returned')::int as returned, count(*) filter (where status = 'damaged')::int as damaged from items where status in ('returned','damaged')`)[0];
  const total = c[status] as number, pages = Math.max(1, Math.ceil(total / pageSize)), page = Math.min(Math.max(Math.floor(a.page ?? 1), 1), pages);
  const rows = await tx<InspectRow[]>`
    select id, item_code, display_name, status, condition, defects, location_code, photo_path, updated_at
    from v_items where status = ${status} order by updated_at, item_seq limit ${pageSize} offset ${(page - 1) * pageSize}`;
  return { rows, total, page, pages, counts: { returned: c.returned, damaged: c.damaged } };
}

/**
 * The outcome of looking over a returned (or damaged) item:
 *  - "restock": back in stock as it is, or with a new condition and flaws noted;
 *  - "damaged": set aside as damaged. It leaves the available count and the listing queue, any drafts are closed, and a
 *    take-down to-do is raised for any listing that is still live.
 * Writing an item off for good (with its cost) is a money step and belongs to the item's own page, not here.
 * Owner, partner or inventory assistant.
 */
export async function inspectItem(tx: Tx, itemId: string, a: { outcome: "restock" | "damaged"; condition?: string | null; defects?: string | null }): Promise<{ itemCode: string; status: string; delistTasks: number }> {
  if (!(await tx`select app.has_role('owner','partner','inventory_assistant') as ok`)[0].ok) throw new UserError("Checking returns in needs the owner, a partner or an inventory assistant.");
  const item = (await tx`select id, item_code, status, condition, defects from items where id = ${itemId} for update`)[0];
  if (!item) throw new UserError("Item not found.");
  if (!["returned", "damaged"].includes(item.status)) throw new UserError(`${item.item_code} isn't waiting to be checked (it is ${String(item.status).replace(/_/g, " ")}).`);
  const condition = norm(a.condition), defects = a.defects === undefined ? item.defects : norm(a.defects);
  if (condition && !CONDITION_LABEL[condition]) throw new UserError("Choose a condition from the list.");
  if (defects && defects.length > 1000) throw new UserError("Keep the flaws note under 1,000 characters.");
  const day = (await tx`select app.today()::text as d`)[0].d as string;
  if (a.outcome === "restock") {
    await tx`update items set status = 'in_stock', sold_at = null, condition = ${condition ?? item.condition}, defects = ${defects},
               notes = concat_ws(E'\n', notes, ${`Checked on ${day}: back in stock${condition && condition !== item.condition ? `, condition now ${CONDITION_LABEL[condition]}` : ""}`}::text)
             where id = ${itemId}`;
    return { itemCode: item.item_code, status: "in_stock", delistTasks: 0 };
  }
  if (item.status === "damaged") throw new UserError(`${item.item_code} is already marked damaged.`);
  if (!defects) throw new UserError("Say what's wrong with it, so the damage is on record.");
  // the "damaged" status is added by a database update; say so plainly if this database doesn't have it yet
  const ready = (await tx`select 1 from pg_constraint where conrelid = 'items'::regclass and conname = 'items_status_check' and pg_get_constraintdef(oid) like '%''damaged''%'`).length > 0;
  if (!ready) throw new UserError("Marking items damaged isn't switched on in this database yet. Note the damage under flaws and leave it as returned for now.");
  await tx`update items set status = 'damaged', condition = ${condition ?? item.condition}, defects = ${defects},
             notes = concat_ws(E'\n', notes, ${`Checked on ${day}: marked damaged`}::text) where id = ${itemId}`;
  // drafts are closed and a take-down is raised for anything still live (a database function, so an inventory assistant can do it)
  const delistTasks = (await tx`select app.take_down_damaged(${itemId}) as n`)[0].n as number;
  return { itemCode: item.item_code, status: "damaged", delistTasks };
}
