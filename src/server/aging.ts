// Inventory aging and liquidation. Also home to the small helpers the other ops files share
// (settings access, "on hand" definition, business-day helpers). No Next.js imports.
import type { Tx } from "@/lib/db";
import { bp, fmtCents } from "@/lib/money";
import { tz as appTz } from "@/lib/time";
import { estimateFees, UserError, type ChannelFees } from "@/server/core";

/** Statuses that mean "physically here and still ours". Same list reports.inventorySnapshot uses. */
export const ON_HAND = ["in_stock", "processing", "listed", "reserved", "returned"];
/** On hand and not spoken for: safe to mark down, bundle, donate and so on. */
export const FREE = ["in_stock", "processing", "listed", "returned"];

export async function getSetting<T>(tx: Tx, key: string, fallback: T): Promise<T> {
  const r = await tx`select value from settings where key = ${key}`;
  return r.length && r[0].value !== null ? (r[0].value as T) : fallback;
}
export async function setSetting(tx: Tx, key: string, value: unknown): Promise<void> {
  const r = await tx`insert into settings(key, value, updated_at) values (${key}, ${tx.json(value as never)}, now())
                     on conflict (key) do update set value = excluded.value, updated_at = now() returning key`;
  if (!r.length) throw new UserError("Only the owner can change this setting.");
}
/**
 * The owner's time zone, straight from the database (app.tz(), which reads settings.business.timezone).
 * This is the one zone every day boundary in the ops files uses. A name this server can't use falls back to the app-wide zone.
 */
export async function businessTz(tx: Tx): Promise<string> {
  const z = (await tx`select app.tz() as tz`)[0]?.tz as string | null;
  try { if (z) { new Intl.DateTimeFormat("en-US", { timeZone: z }); return z; } } catch { /* not a zone this server knows */ }
  return appTz();
}
/** The calendar day (YYYY-MM-DD) it is for the business at this instant. */
export function localDay(now: Date, tz: string = appTz()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
/** Add whole days to a YYYY-MM-DD day. Plain calendar arithmetic: no clock and no time zone involved. */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** The zone and the business day for an instant, read once per request. */
export async function businessDay(tx: Tx, now: Date = new Date()): Promise<{ tz: string; day: string }> {
  const tz = await businessTz(tx);
  return { tz, day: localDay(now, tz) };
}

/** The Monday (YYYY-MM-DD) of the week containing this business day. Used as a "once per week" key. */
export function weekKey(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

// ---------- buckets and recommended actions ----------

export type Bucket = { key: string; from: number; to: number | null; label: string };
export const DEFAULT_EDGES = [30, 60, 90, 180, 365];

export function cleanEdges(raw: unknown): number[] {
  const list = Array.isArray(raw) ? raw : [];
  const out = [...new Set(list.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0 && n < 36500))].sort((a, b) => a - b);
  return out.length ? out : DEFAULT_EDGES;
}
/** [30,60] becomes 0 to 30, 31 to 60, over 60. A bucket's key is its first day, as text. */
export function makeBuckets(edges: number[]): Bucket[] {
  const out: Bucket[] = [];
  let from = 0;
  for (const e of edges) { out.push({ key: String(from), from, to: e, label: `${from} to ${e} days` }); from = e + 1; }
  out.push({ key: String(from), from, to: null, label: `Over ${from - 1} days` });
  return out;
}
export async function getBuckets(tx: Tx): Promise<Bucket[]> {
  return makeBuckets(cleanEdges(await getSetting<unknown>(tx, "aging_buckets", DEFAULT_EDGES)));
}

export const ACTIONS = [
  { key: "list", label: "List it", hint: "Get it photographed and listed." },
  { key: "update_description", label: "Refresh the description", hint: "A new title or better keywords can wake a listing up." },
  { key: "review_price", label: "Review the price", hint: "Check what similar pieces sold for lately." },
  { key: "markdown", label: "Mark it down", hint: "Suggest a lower price. Nothing changes until you approve it." },
  { key: "live_show", label: "Include in a live show", hint: "Add it to the queue for an upcoming show." },
  { key: "bundle", label: "Bundle it", hint: "Group it with similar pieces and sell them together." },
  { key: "wholesale", label: "Sell wholesale", hint: "Move a group at once to another reseller." },
  { key: "return_supplier", label: "Return to supplier (if eligible)", hint: "Only for purchases still inside their return window." },
  { key: "donate", label: "Donate", hint: "Free the space. It stays in your records." },
  { key: "dispose", label: "Dispose", hint: "For pieces that can't be sold or donated." },
] as const;
export type ActionKey = (typeof ACTIONS)[number]["key"];
const ACTION_KEYS = ACTIONS.map((a) => a.key) as string[];
export const actionLabel = (k: string) => ACTIONS.find((a) => a.key === k)?.label ?? "Review it";
const FALLBACK_ACTIONS: ActionKey[] = ["list", "update_description", "review_price", "markdown", "live_show", "bundle"];

/** Recommended action per bucket key. If the owner changed the day ranges, a bucket inherits the nearest earlier choice. */
export async function getActions(tx: Tx, buckets: Bucket[]): Promise<Record<string, ActionKey>> {
  const saved = await getSetting<Record<string, string>>(tx, "aging_actions", {});
  const known = Object.entries(saved).filter(([k, v]) => Number.isInteger(Number(k)) && ACTION_KEYS.includes(v)).map(([k, v]) => [Number(k), v] as const).sort((a, b) => a[0] - b[0]);
  const out: Record<string, ActionKey> = {};
  buckets.forEach((b, i) => {
    const exact = saved[b.key];
    if (exact && ACTION_KEYS.includes(exact)) { out[b.key] = exact as ActionKey; return; }
    const earlier = known.filter(([k]) => k <= b.from).pop();
    out[b.key] = (earlier?.[1] as ActionKey) ?? FALLBACK_ACTIONS[Math.min(i, FALLBACK_ACTIONS.length - 1)];
  });
  return out;
}

export async function saveAgingConfig(tx: Tx, a: { edges?: number[]; actions?: Record<string, string> }): Promise<void> {
  if (a.edges) {
    const edges = [...new Set(a.edges)].sort((x, y) => x - y);
    if (!edges.length || edges.some((n) => !Number.isInteger(n) || n < 1 || n > 3650)) throw new UserError("Enter day counts like 30, 60, 90.");
    if (edges.length > 8) throw new UserError("Up to eight ranges keeps this readable.");
    await setSetting(tx, "aging_buckets", edges);
  }
  if (a.actions) {
    for (const [k, v] of Object.entries(a.actions)) if (!Number.isInteger(Number(k)) || !ACTION_KEYS.includes(v)) throw new UserError("Choose an idea from the list for each range.");
    await setSetting(tx, "aging_actions", a.actions);
  }
}

// ---------- summary and item lists ----------

export type BucketSummary = Bucket & { count: number; action: ActionKey; cost?: { knownCents: number; unknownUnits: number } };

/** Items on hand per age range. Age is v_items.age_days: whole days since received (or first recorded when never marked received). */
export async function agingSummary(tx: Tx, canFin: boolean): Promise<BucketSummary[]> {
  const buckets = await getBuckets(tx);
  const actions = await getActions(tx, buckets);
  const lows = buckets.slice(1).map((b) => b.from);
  const rows = canFin
    ? await tx`select width_bucket(v.age_days, ${lows}::int[]) as b, count(*)::int as n,
                      coalesce(sum(c.cost_cents),0)::bigint as cost, count(*) filter (where c.cost_cents is null)::int as unknown
               from v_items v join item_costs c on c.item_id = v.id where v.status in ${tx(ON_HAND)} group by 1`
    : await tx`select width_bucket(v.age_days, ${lows}::int[]) as b, count(*)::int as n from v_items v where v.status in ${tx(ON_HAND)} group by 1`;
  return buckets.map((b, i) => {
    const r = rows.find((x) => x.b === i);
    const base: BucketSummary = { ...b, count: r?.n ?? 0, action: actions[b.key] };
    if (canFin) base.cost = { knownCents: Number(r?.cost ?? 0), unknownUnits: r?.unknown ?? 0 };
    return base;
  });
}

export type AgedItem = {
  id: string; item_code: string; item_seq: number; display_name: string; brand: string | null; category: string | null; size: string | null; color: string | null;
  status: string; age_days: number; location_code: string | null; photo_path: string | null;
  price_cents: number | null; has_active_listing: boolean;
  cost_cents?: number | null; cost_status?: string; return_ok?: boolean;
};
/** `after` is the keyset cursor "ageDays.itemSeq" of the last row already shown (see agedItemsPage). */
export type ItemFilter = { bucket?: Bucket | null; category?: string | null; brand?: string | null; ids?: string[] | null; limit?: number; after?: string | null };
export const AGED_PAGE = 50;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function agedWhere(tx: Tx, f: ItemFilter): any {
  const age = f.bucket ? (f.bucket.to === null ? tx`and v.age_days >= ${f.bucket.from}` : tx`and v.age_days between ${f.bucket.from} and ${f.bucket.to}`) : tx``;
  const cat = f.category ? tx`and lower(v.category) = lower(${f.category})` : tx``;
  const brand = f.brand ? tx`and lower(v.brand) = lower(${f.brand})` : tx``;
  const ids = f.ids ? tx`and v.id in ${tx(f.ids)}` : tx``;
  return { w: tx`v.status in ${tx(ON_HAND)} ${age} ${cat} ${brand} ${ids}` };
}
/** How many on-hand items match a filter: counted in the database over the whole set, never the length of a page. */
export async function agedItemsTotal(tx: Tx, f: ItemFilter): Promise<number> {
  if (f.ids && !f.ids.length) return 0;
  return (await tx`select count(*)::int as n from v_items v where ${agedWhere(tx, f).w}`)[0].n as number;
}
/** One page, oldest first, with the total for the whole filter and the cursor for the next page (null on the last one). */
export async function agedItemsPage(tx: Tx, f: ItemFilter, canFin: boolean): Promise<{ items: AgedItem[]; total: number; next: string | null }> {
  const limit = Math.min(Math.max(f.limit ?? AGED_PAGE, 1), 200);
  const [total, rows] = [await agedItemsTotal(tx, f), await agedItems(tx, { ...f, limit: limit + 1 }, canFin)];
  const items = rows.slice(0, limit), last = items[items.length - 1];
  return { items, total, next: rows.length > limit && last ? `${last.age_days}.${last.item_seq}` : null };
}

/**
 * On-hand items matching a filter, oldest first. Cost and return eligibility are only read for people cleared for financials.
 * Always bounded: at most `limit` rows (default 200, never more than 2,000). Use agedItemsPage for lists and agedItemsTotal for counts.
 */
export async function agedItems(tx: Tx, f: ItemFilter, canFin: boolean): Promise<AgedItem[]> {
  if (f.ids && !f.ids.length) return [];
  const m = /^(\d{1,7})\.(\d{1,15})$/.exec(f.after ?? "");
  const after = m ? tx`and (v.age_days < ${Number(m[1])} or (v.age_days = ${Number(m[1])} and v.item_seq > ${Number(m[2])}))` : tx``;
  const finCols = canFin ? tx`, c.cost_cents, c.cost_status, coalesce(pl.return_eligible and (pl.return_deadline is null or pl.return_deadline >= app.today()), false) as return_ok` : tx``;
  const finJoin = canFin ? tx`left join item_costs c on c.item_id = v.id left join purchase_lots pl on pl.id = v.lot_id` : tx``;
  return tx<AgedItem[]>`
    select v.id, v.item_code, v.item_seq, v.display_name, v.brand, v.category, v.size, v.color, v.status, v.age_days, v.location_code, v.photo_path,
           coalesce((select max(l.price_cents) from listings l where l.item_id = v.id and l.status in ('active','ready','draft')), p.suggested_price_cents)::bigint as price_cents,
           exists (select 1 from listings l where l.item_id = v.id and l.status = 'active') as has_active_listing
           ${finCols}
    from v_items v left join products p on p.id = v.product_id ${finJoin}
    where ${agedWhere(tx, f).w} ${after}
    order by v.age_days desc, v.item_seq limit ${Math.min(f.limit ?? 200, 2000)}`;
}

export const SCENARIO_CAP = 20000;
/**
 * Just the two numbers a what-if needs (cost and current price) for a whole set, longest-waiting first.
 * Bounded at SCENARIO_CAP rows; `total` is the true size of the set so the page can say "the 20,000 longest-waiting of N" when it is larger.
 */
export async function scenarioItems(tx: Tx, f: ItemFilter): Promise<{ items: ScenarioItem[]; total: number }> {
  if (f.ids && !f.ids.length) return { items: [], total: 0 };
  const total = await agedItemsTotal(tx, f);
  const rows = await tx<{ cost_cents: number | null; price_cents: number | null }[]>`
    select c.cost_cents,
           coalesce((select max(l.price_cents) from listings l where l.item_id = v.id and l.status in ('active','ready','draft')), p.suggested_price_cents)::bigint as price_cents
    from v_items v left join products p on p.id = v.product_id left join item_costs c on c.item_id = v.id
    where ${agedWhere(tx, f).w} order by v.age_days desc, v.item_seq limit ${SCENARIO_CAP}`;
  return { items: rows.map((r) => ({ cost_cents: r.cost_cents === null ? null : Number(r.cost_cents), price_cents: r.price_cents === null ? null : Number(r.price_cents) })), total };
}

/** Brands and categories that have something on hand, for the "choose a set" pickers. */
export const FACET_CAP = 300;
export async function onHandFacets(tx: Tx): Promise<{ brands: string[]; categories: string[]; moreBrands: boolean; moreCategories: boolean }> {
  const r = await tx`select array(select distinct p.brand from items i join products p on p.id = i.product_id where i.status in ${tx(ON_HAND)} and p.brand is not null and p.brand <> '' order by 1 limit ${FACET_CAP + 1}) as brands,
                            array(select distinct p.category from items i join products p on p.id = i.product_id where i.status in ${tx(ON_HAND)} and p.category is not null and p.category <> '' order by 1 limit ${FACET_CAP + 1}) as categories`;
  const brands = (r[0].brands ?? []) as string[], categories = (r[0].categories ?? []) as string[];
  return { brands: brands.slice(0, FACET_CAP), categories: categories.slice(0, FACET_CAP), moreBrands: brands.length > FACET_CAP, moreCategories: categories.length > FACET_CAP };
}

// ---------- actions on items (each one either creates a to-do or makes a safe internal change) ----------

async function freeItems(tx: Tx, itemIds: string[]) {
  if (!itemIds.length) throw new UserError("Choose at least one item first.");
  return tx<{ id: string; item_code: string; status: string }[]>`select id, item_code, status from items where id in ${tx(itemIds)} and status in ${tx(FREE)} order by item_seq`;
}

export async function planningShows(tx: Tx) {
  return tx<{ id: string; title: string; scheduled_at: Date | null; status: string; queued: number }[]>`
    select s.id, s.title, s.scheduled_at, s.status, (select count(*)::int from show_items si where si.show_id = s.id) as queued
    from shows s where s.status in ('planning','ready') order by s.scheduled_at nulls last, s.created_at limit 50`;
}

/** Put items at the end of a show's line-up. Only shows still being planned; items already in the line-up are left alone. */
export async function addToShow(tx: Tx, itemIds: string[], showId: string): Promise<{ added: number; alreadyThere: number; notAvailable: number }> {
  const show = (await tx`select id, status from shows where id = ${showId}`)[0];
  if (!show) throw new UserError("Choose a show first.");
  if (!["planning", "ready"].includes(show.status)) throw new UserError("That show has already started or finished. Choose one you're still planning.");
  const items = await freeItems(tx, itemIds);
  const there = new Set((await tx`select item_id from show_items where show_id = ${showId}`).map((r) => r.item_id as string));
  const fresh = items.filter((i) => !there.has(i.id));
  if (fresh.length) {
    const start = Number((await tx`select coalesce(max(position),0)::int as n from show_items where show_id = ${showId}`)[0].n);
    const r = await tx`insert into show_items (show_id, item_id, position)
                       select ${showId}, x.id, ${start} + x.ord::int from unnest(${fresh.map((i) => i.id)}::uuid[]) with ordinality as x(id, ord) returning id`;
    if (r.length !== fresh.length) throw new UserError("Your account can't change show line-ups. Ask the owner.");
  }
  return { added: fresh.length, alreadyThere: items.length - fresh.length, notAvailable: itemIds.length - items.length };
}

export type MarkdownResult = { proposals: number; marketplaceTasks: number; noListing: number; noPrice: number; notAvailable: number };

/**
 * Suggest a lower price. This never changes a price by itself:
 *  - a listing that is not live yet (draft or ready) gets a proposal that waits for an explicit Approve;
 *  - a live listing gets a to-do "Update price on <marketplace>", because only she can change it there.
 */
export async function proposeMarkdown(tx: Tx, itemIds: string[], percentOffBp: number): Promise<MarkdownResult> {
  if (!Number.isInteger(percentOffBp) || percentOffBp < 100 || percentOffBp > 9000) throw new UserError("Choose a markdown between 1% and 90%.");
  const items = await freeItems(tx, itemIds);
  const out: MarkdownResult = { proposals: 0, marketplaceTasks: 0, noListing: 0, noPrice: 0, notAvailable: itemIds.length - items.length };
  for (const it of items) {
    const listings = await tx`select l.id, l.status, l.price_cents, l.min_price_cents, (select name from channels c where c.id = l.channel_id) as channel_name
                              from listings l where l.item_id = ${it.id} and l.status in ('draft','ready','active') order by l.created_at`;
    if (!listings.length) { out.noListing++; continue; }
    let any = false;
    for (const l of listings) {
      if (l.price_cents === null || Number(l.price_cents) <= 0) continue;
      const from = Number(l.price_cents);
      const to = Math.max(from - bp(from, percentOffBp), l.min_price_cents === null ? 0 : Number(l.min_price_cents));
      if (to >= from) continue; // already at her lowest price
      any = true;
      const kind = l.status === "active" ? "update_price" : "markdown_proposal";
      await tx`update tasks set status = 'dismissed' where listing_id = ${l.id} and kind = ${kind} and status = 'open'`; // a newer suggestion replaces an older one
      const where = l.channel_name ?? "the marketplace";
      if (kind === "update_price") {
        await tx`insert into tasks (kind, title, detail, item_id, listing_id, data)
                 values ('update_price', ${`Update price on ${where}: ${it.item_code}`},
                         ${`Suggested new price ${fmtCents(to)} (now ${fmtCents(from)}). It's live there, so change it on ${where} yourself, then tap "I changed it".`},
                         ${it.id}, ${l.id}, ${tx.json({ from, to })})`;
        out.marketplaceTasks++;
      } else {
        await tx`insert into tasks (kind, title, detail, item_id, listing_id, data)
                 values ('markdown_proposal', ${`New price for ${it.item_code}: ${fmtCents(from)} to ${fmtCents(to)}`},
                         'A suggestion only. The price changes when you approve it.', ${it.id}, ${l.id}, ${tx.json({ from, to })})`;
        out.proposals++;
      }
    }
    if (!any) out.noPrice++;
  }
  return out;
}

export type Proposal = { id: string; kind: string; title: string; detail: string | null; item_code: string | null; display_name: string | null; from_cents: number | null; to_cents: number | null; channel_name: string | null; created_at: Date };
export const PROPOSAL_PAGE = 50;
/** How many price suggestions are waiting in all (the list below shows them a page at a time). */
export async function openProposalsTotal(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from tasks where status = 'open' and kind in ('markdown_proposal','update_price')`)[0].n as number;
}
export async function openProposals(tx: Tx, limit = PROPOSAL_PAGE): Promise<Proposal[]> {
  return tx<Proposal[]>`
    select t.id, t.kind, t.title, t.detail, v.item_code, v.display_name, (t.data->>'from')::bigint as from_cents, (t.data->>'to')::bigint as to_cents,
           (select c.name from listings l join channels c on c.id = l.channel_id where l.id = t.listing_id) as channel_name, t.created_at
    from tasks t left join v_items v on v.id = t.item_id
    where t.status = 'open' and t.kind in ('markdown_proposal','update_price') order by t.created_at desc, t.id limit ${Math.min(Math.max(limit, 1), 500)}`;
}

/** The explicit approval. Applies a proposed price to a listing that is not live yet, or records that she changed a live one herself. */
export async function resolveProposal(tx: Tx, taskId: string, decision: "approve" | "decline", userId?: string | null): Promise<{ applied: boolean }> {
  const t = (await tx`select id, kind, listing_id, data from tasks where id = ${taskId} and status = 'open' and kind in ('markdown_proposal','update_price')`)[0];
  if (!t) throw new UserError("That suggestion was already handled.");
  if (decision === "decline") {
    await tx`update tasks set status = 'dismissed', done_by = ${userId ?? null}, done_at = now() where id = ${taskId}`;
    return { applied: false };
  }
  const to = Number(t.data?.to);
  if (!Number.isInteger(to) || to < 0 || !t.listing_id) throw new UserError("That suggestion is missing its price. Decline it and make a new one.");
  const l = (await tx`select id, status from listings where id = ${t.listing_id}`)[0]; // no row lock: people who can't edit listings must still get the clear message below
  if (!l) throw new UserError("That listing no longer exists.");
  if (t.kind === "markdown_proposal" && !["draft", "ready"].includes(l.status))
    throw new UserError("That listing has gone live since this was suggested, so the price has to be changed on the marketplace. Decline this and suggest the markdown again.");
  if (t.kind === "update_price" && l.status !== "active") throw new UserError("That listing isn't live any more. You can decline this suggestion.");
  const r = await tx`update listings set price_cents = ${to} where id = ${l.id} returning id`;
  if (!r.length) throw new UserError("Only the owner can approve a price change.");
  await tx`update tasks set status = 'done', done_by = ${userId ?? null}, done_at = now() where id = ${taskId}`;
  return { applied: true };
}

/** Donated or disposed: a status change only. The item, its cost and its history all stay in the records. */
export async function markGone(tx: Tx, itemIds: string[], status: "donated" | "disposed", userId?: string | null): Promise<{ changed: number; delistTasks: number; notAvailable: number }> {
  const admin = (await tx`select app.is_admin() as ok`)[0].ok;
  if (!admin) throw new UserError("Only the owner can mark items donated or disposed.");
  const items = await freeItems(tx, itemIds);
  const today = (await businessDay(tx)).day;
  let delistTasks = 0;
  for (const it of items) {
    await tx`update items set status = ${status}, notes = concat_ws(E'\n', notes, ${`Marked ${status} on ${today}`}::text) where id = ${it.id}`;
    await tx`update listings set status = 'ended' where item_id = ${it.id} and status in ('draft','ready')`;
    const live = await tx`update listings l set status = 'delist_needed' where l.item_id = ${it.id} and l.status = 'active'
                          returning l.id, (select name from channels c where c.id = l.channel_id) as channel_name`;
    for (const l of live) {
      await tx`insert into tasks (kind, title, detail, urgency, item_id, listing_id, due_at)
               values ('delist', ${`Take ${it.item_code} down from ${l.channel_name ?? "the marketplace"}`}, ${`It was ${status}, so it can't be sold. Remove this listing.`}, 'urgent', ${it.id}, ${l.id}, now())`;
      delistTasks++;
    }
    await tx`update tasks set status = 'dismissed', done_by = ${userId ?? null}, done_at = now() where item_id = ${it.id} and status = 'open' and kind in ('markdown_proposal','update_price')`;
  }
  return { changed: items.length, delistTasks, notAvailable: itemIds.length - items.length };
}

export async function createBundleTask(tx: Tx, itemIds: string[]): Promise<{ taskId: string; items: number }> {
  const items = await freeItems(tx, itemIds);
  if (items.length < 2) throw new UserError("Choose at least two available items to bundle.");
  const codes = items.map((i) => i.item_code);
  const r = await tx`insert into tasks (kind, title, detail, urgency, data)
                     values ('bundle', ${`Bundle ${items.length} items together`}, ${`Gather ${codes.slice(0, 12).join(", ")}${codes.length > 12 ? ` and ${codes.length - 12} more` : ""}, then list them as one.`}, 'low', ${tx.json({ item_ids: items.map((i) => i.id), item_codes: codes })})
                     returning id`;
  if (!r.length) throw new UserError("Your account can't add to-dos. Ask the owner.");
  return { taskId: r[0].id, items: items.length };
}

/** A to-do for the ideas that have no button of their own (refresh description, review price, wholesale, return). */
export async function createActionTask(tx: Tx, itemIds: string[], action: ActionKey): Promise<{ taskId: string; items: number }> {
  const items = await freeItems(tx, itemIds);
  if (!items.length) throw new UserError("None of those items are available.");
  if (action === "return_supplier") {
    const ok = await tx`select i.id from items i join purchase_lots pl on pl.id = i.lot_id
                        where i.id in ${tx(items.map((i) => i.id))} and pl.return_eligible and (pl.return_deadline is null or pl.return_deadline >= app.today())`;
    if (ok.length !== items.length) throw new UserError("Some of those can't go back: their purchase isn't marked returnable, or the return window has closed.");
  }
  const codes = items.map((i) => i.item_code);
  const r = await tx`insert into tasks (kind, title, detail, urgency, item_id, data)
                     values (${`aging_${action}`}, ${`${actionLabel(action)}: ${items.length === 1 ? codes[0] : `${items.length} items`}`}, ${codes.slice(0, 12).join(", ") + (codes.length > 12 ? ` and ${codes.length - 12} more` : "")},
                             'low', ${items.length === 1 ? items[0].id : null}, ${tx.json({ item_ids: items.map((i) => i.id), item_codes: codes })}) returning id`;
  if (!r.length) throw new UserError("Your account can't add to-dos. Ask the owner.");
  return { taskId: r[0].id, items: items.length };
}

// ---------- liquidation scenarios (estimates only; nothing here changes any data) ----------

export type ScenarioItem = { cost_cents?: number | null; price_cents: number | null };
export type ScenarioInput = {
  label: string;
  /** "price": every item sells for priceCents. "percent": every item sells for percentBp of its current price. */
  mode: "price" | "percent"; priceCents?: number; percentBp?: number;
  fees?: ChannelFees | null; shippingPerItemCents?: number;
};
export type ScenarioResult = {
  label: string;
  units: number;               // items included in the math
  unitsNoPrice: number;        // percent mode only: items with no current price are left out entirely
  knownCostCents: number; unknownCostUnits: number;
  revenueCents: number; feesCents: number; shippingCents: number;
  recoveryCents: number;       // revenue - fees - shipping, all included items
  profitCents: number | null;  // for items whose cost is known: their recovery - their cost. null when no cost is known
  recoveryPctBp: number | null; // those same items' recovery as a share of their cost, in basis points
};

/**
 * Per item: expected price, minus estimated fees on that price (core.estimateFees), minus shipping.
 * Profit and "percent of cost recovered" only use items whose cost is known, so an unknown cost never inflates them.
 */
export function liquidationScenario(items: ScenarioItem[], s: ScenarioInput): ScenarioResult {
  const ship = Math.max(0, s.shippingPerItemCents ?? 0);
  const r: ScenarioResult = { label: s.label, units: 0, unitsNoPrice: 0, knownCostCents: 0, unknownCostUnits: 0, revenueCents: 0, feesCents: 0, shippingCents: 0, recoveryCents: 0, profitCents: null, recoveryPctBp: null };
  let recoveryKnown = 0, knownUnits = 0;
  for (const it of items) {
    let price: number;
    if (s.mode === "price") price = Math.max(0, s.priceCents ?? 0);
    else { if (it.price_cents === null) { r.unitsNoPrice++; continue; } price = bp(Number(it.price_cents), Math.max(0, s.percentBp ?? 0)); }
    const f = estimateFees(s.fees ?? null, price);
    const fees = f.marketplace + f.processing;
    const net = price - fees - ship;
    r.units++; r.revenueCents += price; r.feesCents += fees; r.shippingCents += ship; r.recoveryCents += net;
    if (it.cost_cents === null || it.cost_cents === undefined) r.unknownCostUnits++;
    else { r.knownCostCents += Number(it.cost_cents); recoveryKnown += net; knownUnits++; }
  }
  if (knownUnits > 0) {
    r.profitCents = recoveryKnown - r.knownCostCents;
    r.recoveryPctBp = r.knownCostCents > 0 ? Math.round((recoveryKnown * 10000) / r.knownCostCents) : null;
  }
  return r;
}

export async function channelFeeList(tx: Tx) {
  return tx<(ChannelFees & { id: string; name: string; key: string })[]>`
    select id, key, name, fee_percent_bp, processing_percent_bp, processing_fixed_cents, fees_verified from channels where account_status <> 'historical' order by sort`;
}
