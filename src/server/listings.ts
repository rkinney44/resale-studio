// Listing preparation: the "what's ready to list" queue, drafts, AI and template writing, price ideas, approval,
// and the manual "I posted it myself" confirmation. Nothing in this file publishes anything anywhere.
import type { Tx } from "@/lib/db";
import { bp } from "@/lib/money";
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

/** Items in stock that don't have a live listing, each sorted into its buckets. Costs are only looked at when canFin. */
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
};

export async function getListing(tx: Tx, id: string): Promise<Listing | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return (await tx<Listing[]>`
    select l.id, l.status, l.item_id, coalesce(l.product_id, i.product_id) as product_id, coalesce(l.variant_id, i.variant_id) as variant_id, l.channel_id,
           l.title, l.description, l.keywords, l.price_cents, l.min_price_cents, l.price_basis, l.quantity, l.ai_fields,
           l.approved_by, l.approved_at, l.published_at, l.external_id, l.external_url, l.created_at, l.updated_at,
           c.name as channel_name, c.key as channel_key,
           i.item_code, i.status as item_status, loc.code as location_code, i.condition, i.defects, i.measurements, i.quick_name,
           (select ph.storage_path from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as photo_path,
           (select count(*)::int from photos ph where ph.item_id = i.id) as photo_count,
           p.name as product_name, p.brand, p.model, p.category, p.subcategory, p.material as product_material, p.retail_cents,
           p.authenticity_notes, p.shared_photos_ok,
           v.size, v.color, v.pattern, v.material as variant_material, v.style
    from listings l
    left join channels c on c.id = l.channel_id
    left join items i on i.id = l.item_id
    left join locations loc on loc.id = i.location_id
    left join products p on p.id = coalesce(l.product_id, i.product_id)
    left join variants v on v.id = coalesce(l.variant_id, i.variant_id)
    where l.id = ${id}`)[0] ?? null;
}

export type ListingSummary = {
  id: string; status: string; title: string | null; price_cents: number | null; quantity: number; channel_name: string | null;
  item_code: string | null; display_name: string; photo_path: string | null; updated_at: Date; ai_pending: boolean;
};
export async function listListings(tx: Tx, statuses: string[], limit = 200): Promise<ListingSummary[]> {
  if (!statuses.length) return [];
  return tx<ListingSummary[]>`
    select l.id, l.status, l.title, l.price_cents, l.quantity, c.name as channel_name, i.item_code,
           coalesce(p.name, i.quick_name, 'Unidentified item') as display_name,
           coalesce((select ph.storage_path from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1),
                    (select ph.storage_path from photos ph where ph.product_id = p.id and ph.item_id is null order by ph.sort, ph.created_at limit 1)) as photo_path,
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
  put("material", l.variant_material || l.product_material);
  put("condition", l.condition ? CONDITION_LABEL[l.condition] ?? l.condition : null);
  put("defects", l.defects);
  if (l.measurements && Object.keys(l.measurements).length) facts.measurements = l.measurements;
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
  if (f.measurements) lines.push(`Measurements: ${Object.entries(f.measurements as Record<string, unknown>).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(", ")}`);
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
  const ai: Record<string, unknown> = { ...(l.ai_fields ?? {}) };
  for (const f of AI_FIELDS) if (ai[f] === true && next[f] !== l[f]) { delete ai[f]; ai._edited = true; }
  const priceChanged = Number(next.price_cents ?? -1) !== Number(l.price_cents ?? -1);
  const basis = next.price_cents == null ? null : priceChanged ? a.priceBasis ?? "manual" : l.price_basis ?? "manual";
  const contentChanged = next.title !== l.title || next.description !== l.description || next.keywords !== l.keywords || priceChanged
    || Number(next.min_price_cents ?? -1) !== Number(l.min_price_cents ?? -1) || channelChanged;
  const reopened = l.status === "ready" && contentChanged;
  const r = await tx`
    update listings set title = ${next.title}, description = ${next.description}, keywords = ${next.keywords},
      price_cents = ${next.price_cents}, min_price_cents = ${next.min_price_cents}, price_basis = ${basis}, channel_id = ${next.channel_id},
      ai_fields = ${tx.json(ai as never)},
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
export async function applyAiDraft(tx: Tx, id: string, draft: { title?: string; description?: string; keywords?: string[]; unverified?: string[] }, model: string): Promise<string> {
  const l = (await tx`select id, item_id, product_id, status from listings where id = ${id} for update`)[0];
  if (!l) throw new UserError("Listing not found.");
  if (l.status !== "draft") throw new UserError("AI writing is for drafts. Edit this one by hand, or end it and start a new draft.");
  const title = norm(draft.title)?.slice(0, 200) ?? null, description = norm(draft.description);
  const keywords = norm(Array.isArray(draft.keywords) ? draft.keywords.filter((k) => typeof k === "string").join(", ") : null);
  if (!title && !description) throw new UserError("The AI answer came back empty. Nothing was changed.");
  const suggestion = {
    title: { value: title }, description: { value: description }, keywords: { value: keywords },
    unverified: Array.isArray(draft.unverified) ? draft.unverified.filter((u) => typeof u === "string") : [],
  };
  const s = (await tx`
    insert into ai_suggestions (item_id, product_id, kind, model, suggestion) values (${l.item_id}, ${l.product_id}, 'listing', ${model}, ${tx.json(suggestion as never)}) returning id`)[0];
  const ai: Record<string, unknown> = { _suggestion: s.id, _unverified: suggestion.unverified };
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
export async function listingPhotos(tx: Tx, id: string): Promise<{ code: string; photos: { storage_path: string; shot_type: string; shared: boolean }[] } | null> {
  const l = await getListing(tx, id);
  if (!l) return null;
  let photos: { storage_path: string; shot_type: string; shared: boolean }[] = [];
  if (l.item_id) photos = await tx`select storage_path, shot_type, false as shared from photos where item_id = ${l.item_id} and is_original order by sort, created_at`;
  if (!photos.length && l.product_id && (l.shared_photos_ok || !l.item_id))
    photos = await tx`select storage_path, shot_type, true as shared from photos where product_id = ${l.product_id} and item_id is null and is_original order by sort, created_at`;
  return { code: l.item_code ?? "listing", photos };
}
