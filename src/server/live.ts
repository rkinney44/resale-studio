// Live Sale mode: planning a show, running it from an iPad, and closing it out afterwards.
// Plain functions that take a transaction running as the signed-in user. No Next.js imports, so tests call them directly.
// Anything that reads costs, sales or price rules is only run when `fin` is true (the caller passes ctx.canFin).
import type { Tx } from "@/lib/db";
import { classifyScan } from "@/lib/codes";
import { UserError, cancelSale, estimateFees, recordSale, type ChannelFees } from "@/server/core";
import { completenessOf, type Completeness } from "@/server/reports";

export type ShowStatus = "planning" | "ready" | "live" | "ended" | "reconciled";
export type Show = {
  id: string; title: string; scheduled_at: Date | null; status: ShowStatus; channel_id: string | null; channel_name: string | null; channel_key: string | null;
  external_id: string | null; notes: string | null; started_at: Date | null; ended_at: Date | null;
};
export type ShowListRow = Show & { item_count: number; sold_count: number };

// ---------- shows ----------

export async function listShows(tx: Tx): Promise<ShowListRow[]> {
  return tx<ShowListRow[]>`
    select s.id, s.title, s.scheduled_at, s.status, s.channel_id, c.name as channel_name, c.key as channel_key, s.external_id, s.notes, s.started_at, s.ended_at,
           (select count(*)::int from show_items si where si.show_id = s.id) as item_count,
           (select count(*)::int from show_items si where si.show_id = s.id and si.result = 'sold') as sold_count
    from shows s left join channels c on c.id = s.channel_id
    order by case s.status when 'live' then 0 when 'ready' then 1 when 'planning' then 2 when 'ended' then 3 else 4 end, s.scheduled_at desc nulls last, s.created_at desc`;
}
export async function getShow(tx: Tx, id: string): Promise<Show | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return (await tx<Show[]>`
    select s.id, s.title, s.scheduled_at, s.status, s.channel_id, c.name as channel_name, c.key as channel_key, s.external_id, s.notes, s.started_at, s.ended_at
    from shows s left join channels c on c.id = s.channel_id where s.id = ${id}`)[0] ?? null;
}
async function mustShow(tx: Tx, id: string): Promise<Show> {
  const s = await getShow(tx, id);
  if (!s) throw new UserError("Show not found.");
  return s;
}
/** Create a show. It is a Whatnot show unless another place to sell is chosen. */
export async function createShow(tx: Tx, a: { title: string; scheduledAt?: Date | string | null; channelId?: string | null; notes?: string | null }): Promise<string> {
  const title = a.title.trim();
  if (!title) throw new UserError("Give the show a name.");
  const when = a.scheduledAt ? new Date(a.scheduledAt) : null;
  if (when && Number.isNaN(when.getTime())) throw new UserError("That date and time didn't make sense.");
  const channelId = a.channelId ?? (await tx`select id from channels where key = 'whatnot'`)[0]?.id ?? null;
  return (await tx`insert into shows (title, scheduled_at, channel_id, notes) values (${title}, ${when}, ${channelId}, ${a.notes?.trim() || null}) returning id`)[0].id;
}
export async function updateShow(tx: Tx, id: string, a: { title?: string; scheduledAt?: Date | string | null; notes?: string | null }) {
  const s = await mustShow(tx, id);
  const title = a.title !== undefined ? a.title.trim() : s.title;
  if (!title) throw new UserError("Give the show a name.");
  const when = a.scheduledAt === undefined ? s.scheduled_at : a.scheduledAt ? new Date(a.scheduledAt) : null;
  await tx`update shows set title = ${title}, scheduled_at = ${when}, notes = ${a.notes === undefined ? s.notes : a.notes?.trim() || null} where id = ${id}`;
}
export async function setReady(tx: Tx, id: string, ready: boolean) {
  const s = await mustShow(tx, id);
  if (!["planning", "ready"].includes(s.status)) throw new UserError("This show has already started.");
  if (ready && !(await tx`select 1 from show_items where show_id = ${id} limit 1`).length) throw new UserError("Add at least one item before marking the show ready.");
  await tx`update shows set status = ${ready ? "ready" : "planning"} where id = ${id}`;
}

// ---------- break-even ----------

export function feesAreSet(ch: ChannelFees | null | undefined): boolean {
  return !!ch && (ch.fees_verified || ch.fee_percent_bp > 0 || ch.processing_percent_bp > 0 || ch.processing_fixed_cents > 0);
}
const netAfterFees = (ch: ChannelFees | null | undefined, price: number) => { const f = estimateFees(ch, price); return price - f.marketplace - f.processing; };
/**
 * The lowest sale price where price minus estimated fees minus cost is zero or more. Exact, by integer search.
 * Each fee is rounded to the cent, so "what's left" can dip by a cent as the price rises; the search starts
 * below any price that could possibly work and walks up, so the first hit is the true minimum.
 * Returns null when cost is unknown, or when fees take 100% or more.
 */
export function breakEvenCents(ch: ChannelFees | null | undefined, costCents: number | null | undefined): number | null {
  if (costCents === null || costCents === undefined) return null;
  if (costCents <= 0) return 0;
  const rate = (ch?.fee_percent_bp ?? 0) + (ch?.processing_percent_bp ?? 0);
  if (rate >= 10000) return null;
  const fixed = ch?.processing_fixed_cents ?? 0;
  // any price p that works satisfies p*(1-rate) >= cost + fixed - 1 (each of the two rounded fees is at most half a cent over)
  const lower = Math.max(0, Math.floor(((costCents + fixed - 1) * 10000) / (10000 - rate)) - 2);
  const upper = Math.ceil(((costCents + fixed + 1) * 10000) / (10000 - rate)) + 2;
  for (let p = lower; p <= upper; p++) if (netAfterFees(ch, p) - costCents >= 0) return p;
  return null;
}

// ---------- the queue ----------

export type QueueMoney = {
  costCents: number | null; costStatus: string; breakEvenCents: number | null; feesSet: boolean;
  ruleName: string | null; ruleStartBidCents: number | null; rulePriceCents: number | null;
  expectedProfitCents: number | null; saleId: string | null; feesEstimated: boolean | null;
};
export type QueueItem = {
  showItemId: string; itemId: string; itemCode: string; name: string; brand: string | null; size: string | null; color: string | null;
  condition: string | null; defects: string | null; description: string | null; photoPath: string | null; photoCount: number; ageDays: number; itemStatus: string;
  position: number; lotNumber: number | null; startBidCents: number | null; plannedPriceCents: number | null;
  result: "queued" | "current" | "sold" | "unsold" | "skipped"; soldPriceCents: number | null; buyer: string | null; externalOrderRef: string | null;
  money: QueueMoney | null;
};
type Rule = { name: string; brand: string | null; category: string | null; multiple_of_cost_bp: number | null; percent_of_retail_bp: number | null; floor_cents: number | null };

async function showChannelFees(tx: Tx, show: Show): Promise<ChannelFees | null> {
  if (!show.channel_id) return null;
  return (await tx<ChannelFees[]>`select fee_percent_bp, processing_percent_bp, processing_fixed_cents, fees_verified from channels where id = ${show.channel_id}`)[0] ?? null;
}
function pickRule(rules: Rule[], brand: string | null, category: string | null): Rule | null {
  const eq = (a: string | null, b: string | null) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
  let best: Rule | null = null, bestScore = -1;
  for (const r of rules) {
    if ((r.brand && !eq(r.brand, brand)) || (r.category && !eq(r.category, category))) continue;
    const score = (r.brand ? 2 : 0) + (r.category ? 1 : 0);
    if (score > bestScore) { best = r; bestScore = score; }
  }
  return best;
}
const mulBp = (cents: number, bpts: number) => Number((BigInt(cents) * BigInt(bpts) + 5000n) / 10000n);

/** The show's queue in presentation order. With fin, each item also carries its private numbers. */
export async function getQueue(tx: Tx, showId: string, o: { fin: boolean }): Promise<QueueItem[]> {
  const show = await mustShow(tx, showId);
  const rows = await tx`
    select si.id as show_item_id, si.position, si.lot_number, si.start_bid_cents, si.planned_price_cents, si.result, si.sold_price_cents, si.buyer, si.external_order_ref,
           i.id as item_id, i.item_code, i.display_name, i.brand, i.category, i.size, i.color, i.condition, i.defects, i.photo_path, i.photo_count, i.age_days, i.status as item_status,
           coalesce((select l.description from listings l where l.item_id = i.id and l.description is not null order by l.updated_at desc limit 1), p.description) as description,
           p.retail_cents
    from show_items si join v_items i on i.id = si.item_id left join products p on p.id = i.product_id
    where si.show_id = ${showId} order by si.position, si.id`;
  const money = new Map<string, QueueMoney>();
  if (o.fin && rows.length) {
    const ch = await showChannelFees(tx, show);
    const ids = rows.map((r) => r.item_id as string);
    const costs = new Map((await tx`select item_id, cost_cents, cost_status from item_costs where item_id in ${tx(ids)}`).map((c) => [c.item_id as string, c]));
    const sales = new Map((await tx`select item_id, id, fees_estimated from sales where show_id = ${showId} and status in ('completed','partially_refunded')`).map((s) => [s.item_id as string, s]));
    const rules = await tx<Rule[]>`select name, brand, category, multiple_of_cost_bp, percent_of_retail_bp, floor_cents from price_rules where active order by created_at desc`;
    for (const r of rows) {
      const c = costs.get(r.item_id);
      const cost: number | null = c?.cost_cents ?? null;
      const rule = pickRule(rules, r.brand, r.category);
      const rulePrice = !rule ? null : rule.multiple_of_cost_bp && cost !== null ? mulBp(cost, rule.multiple_of_cost_bp) : rule.percent_of_retail_bp && r.retail_cents ? mulBp(Number(r.retail_cents), rule.percent_of_retail_bp) : null;
      const planned: number | null = r.planned_price_cents ?? r.start_bid_cents ?? null;
      const sale = sales.get(r.item_id);
      money.set(r.show_item_id, {
        costCents: cost, costStatus: c?.cost_status ?? "unknown", breakEvenCents: breakEvenCents(ch, cost), feesSet: feesAreSet(ch),
        ruleName: rule?.name ?? null, ruleStartBidCents: rule?.floor_cents ?? null, rulePriceCents: rulePrice,
        expectedProfitCents: planned !== null && cost !== null ? netAfterFees(ch, Number(planned)) - cost : null,
        saleId: sale?.id ?? null, feesEstimated: sale ? !!sale.fees_estimated : null,
      });
    }
  }
  return rows.map((r) => ({
    showItemId: r.show_item_id, itemId: r.item_id, itemCode: r.item_code, name: r.display_name, brand: r.brand, size: r.size || null, color: r.color || null,
    condition: r.condition, defects: r.defects, description: r.description, photoPath: r.photo_path, photoCount: r.photo_count, ageDays: r.age_days, itemStatus: r.item_status,
    position: r.position, lotNumber: r.lot_number, startBidCents: r.start_bid_cents, plannedPriceCents: r.planned_price_cents,
    result: r.result, soldPriceCents: r.sold_price_cents, buyer: r.buyer, externalOrderRef: r.external_order_ref, money: money.get(r.show_item_id) ?? null,
  }));
}

/** Add items to the end of the queue. Each gets the next show label number. Items already in the queue are left alone. */
export async function addItems(tx: Tx, showId: string, itemIds: string[]): Promise<{ added: number; skipped: string[] }> {
  const show = await mustShow(tx, showId);
  if (["ended", "reconciled"].includes(show.status)) throw new UserError("This show is over. Start a new show to queue more items.");
  const ids = [...new Set(itemIds)];
  if (!ids.length) return { added: 0, skipped: [] };
  await tx`select id from shows where id = ${showId} for update`; // one writer at a time per show, so numbers never collide
  const items = await tx`select id, item_code, status from items where id in ${tx(ids)}`;
  const have = new Set((await tx`select item_id from show_items where show_id = ${showId}`).map((r) => r.item_id as string));
  const max = (await tx`select coalesce(max(position), 0)::int as pos, coalesce(max(lot_number), 0)::int as lot from show_items where show_id = ${showId}`)[0];
  let pos = max.pos as number, lot = max.lot as number, added = 0;
  const skipped: string[] = [];
  const byId = new Map(items.map((i) => [i.id as string, i]));
  for (const id of ids) {
    const i = byId.get(id);
    if (!i) continue;
    if (have.has(id)) continue;
    if (!["in_stock", "listed", "processing"].includes(i.status)) { skipped.push(`${i.item_code} (${String(i.status).replace(/_/g, " ")})`); continue; }
    await tx`insert into show_items (show_id, item_id, position, lot_number) values (${showId}, ${id}, ${++pos}, ${++lot})`;
    added++;
  }
  return { added, skipped };
}
/** Add by a scanned or typed item label. */
export async function addByCode(tx: Tx, showId: string, raw: string): Promise<{ itemCode: string; name: string; already: boolean }> {
  const c = classifyScan(raw);
  if (c.kind !== "item") throw new UserError("That isn't an item label. Scan the label on the item itself.");
  const item = (await tx`select id, item_code, display_name, status from v_items where item_code = ${c.value}`)[0];
  if (!item) throw new UserError(`${c.value} isn't in the system yet.`);
  if ((await tx`select 1 from show_items where show_id = ${showId} and item_id = ${item.id}`).length) return { itemCode: item.item_code, name: item.display_name, already: true };
  const r = await addItems(tx, showId, [item.id]);
  if (!r.added) throw new UserError(`${item.item_code} can't be queued right now (${String(item.status).replace(/_/g, " ")}).`);
  return { itemCode: item.item_code, name: item.display_name, already: false };
}
export type PickRow = { id: string; item_code: string; display_name: string; brand: string | null; size: string | null; color: string | null; photo_path: string | null; age_days: number };
export async function searchInventory(tx: Tx, showId: string, q: string): Promise<PickRow[]> {
  const like = `%${q.trim()}%`;
  if (!q.trim()) return [];
  return tx<PickRow[]>`
    select i.id, i.item_code, i.display_name, i.brand, i.size, i.color, i.photo_path, i.age_days from v_items i
    where i.status in ('in_stock','listed') and not exists (select 1 from show_items si where si.show_id = ${showId} and si.item_id = i.id)
      and (i.item_code ilike ${like} or i.display_name ilike ${like} or coalesce(i.brand,'') ilike ${like} or coalesce(i.category,'') ilike ${like} or coalesce(i.size,'') ilike ${like} or coalesce(i.color,'') ilike ${like})
    order by i.age_days desc, i.item_seq limit 40`;
}
/** Ideas for the show: things that have been on the shelf the longest and already have photos. */
export async function suggestItems(tx: Tx, showId: string, limit = 24): Promise<PickRow[]> {
  return tx<PickRow[]>`
    select i.id, i.item_code, i.display_name, i.brand, i.size, i.color, i.photo_path, i.age_days from v_items i
    where i.status = 'in_stock' and i.photo_count > 0 and not exists (select 1 from show_items si where si.show_id = ${showId} and si.item_id = i.id)
    order by i.age_days desc, i.item_seq limit ${limit}`;
}
async function rewritePositions(tx: Tx, showId: string, orderedIds: string[]) {
  if (!orderedIds.length) return;
  await tx`update show_items si set position = v.pos
           from (select unnest(${orderedIds}::uuid[]) as id, generate_series(1, ${orderedIds.length}) as pos) v where si.id = v.id and si.show_id = ${showId}`;
}
export async function removeItem(tx: Tx, showId: string, showItemId: string) {
  const si = (await tx`select id, result from show_items where id = ${showItemId} and show_id = ${showId}`)[0];
  if (!si) return;
  if (si.result === "sold") throw new UserError("That item sold in this show, so it stays on the list.");
  await tx`delete from show_items where id = ${showItemId}`;
  await rewritePositions(tx, showId, (await tx`select id from show_items where show_id = ${showId} order by position, id`).map((r) => r.id as string));
}
/** Move one item to a position in the queue (1 = first). Label numbers do not change until "renumber" is used. */
export async function moveItem(tx: Tx, showId: string, showItemId: string, toPosition: number) {
  await tx`select id from shows where id = ${showId} for update`;
  const ids = (await tx`select id from show_items where show_id = ${showId} order by position, id`).map((r) => r.id as string);
  const from = ids.indexOf(showItemId);
  if (from < 0) throw new UserError("That item isn't in this show anymore.");
  const to = Math.min(ids.length, Math.max(1, Math.trunc(toPosition) || 1)) - 1;
  ids.splice(to, 0, ...ids.splice(from, 1));
  await rewritePositions(tx, showId, ids);
}
export async function nudgeItem(tx: Tx, showId: string, showItemId: string, dir: "up" | "down") {
  const ids = (await tx`select id from show_items where show_id = ${showId} order by position, id`).map((r) => r.id as string);
  const from = ids.indexOf(showItemId);
  if (from < 0) throw new UserError("That item isn't in this show anymore.");
  await moveItem(tx, showId, showItemId, from + 1 + (dir === "up" ? -1 : 1));
}
/** Make the show label numbers match the queue order: 1, 2, 3... Only before the show starts, since labels may already be on items. */
export async function renumber(tx: Tx, showId: string): Promise<number> {
  const show = await mustShow(tx, showId);
  if (!["planning", "ready"].includes(show.status)) throw new UserError("Label numbers are locked once the show starts, so they keep matching Whatnot.");
  await tx`select id from shows where id = ${showId} for update`;
  const ids = (await tx`select id from show_items where show_id = ${showId} order by position, id`).map((r) => r.id as string);
  if (!ids.length) return 0;
  await rewritePositions(tx, showId, ids);
  await tx`update show_items set lot_number = -position where show_id = ${showId}`; // step aside first so no two rows ever share a number
  await tx`update show_items set lot_number = position where show_id = ${showId}`;
  return ids.length;
}
export async function setBids(tx: Tx, showId: string, showItemId: string, a: { startBidCents?: number | null; plannedPriceCents?: number | null }) {
  for (const v of [a.startBidCents, a.plannedPriceCents]) if (v !== undefined && v !== null && (!Number.isInteger(v) || v < 0)) throw new UserError("Enter a dollar amount, or leave it blank.");
  const si = (await tx`select start_bid_cents, planned_price_cents from show_items where id = ${showItemId} and show_id = ${showId}`)[0];
  if (!si) throw new UserError("That item isn't in this show anymore.");
  await tx`update show_items set start_bid_cents = ${a.startBidCents === undefined ? si.start_bid_cents : a.startBidCents},
                                 planned_price_cents = ${a.plannedPriceCents === undefined ? si.planned_price_cents : a.plannedPriceCents} where id = ${showItemId}`;
}
/** Fill blank starting bids from the owner's pricing rules (the rule's lowest price). Items with no matching rule stay blank. */
export async function applyRuleBids(tx: Tx, showId: string): Promise<number> {
  const q = await getQueue(tx, showId, { fin: true });
  let n = 0;
  for (const i of q) if (i.startBidCents === null && i.result !== "sold" && i.money?.ruleStartBidCents != null) { await setBids(tx, showId, i.showItemId, { startBidCents: i.money.ruleStartBidCents }); n++; }
  return n;
}

// ---------- during the show ----------

export async function startShow(tx: Tx, showId: string) {
  const s = await mustShow(tx, showId);
  if (["ended", "reconciled"].includes(s.status)) throw new UserError("This show is already over.");
  if (s.status !== "live") await tx`update shows set status = 'live', started_at = coalesce(started_at, now()) where id = ${showId}`;
}

export type SoldInput = { priceCents: number; buyer?: string | null; orderRef?: string | null; userId?: string | null; /** ctx.canFin: only people cleared for money can create the sale record */ fin: boolean };
/**
 * Record a sale during the show. With fin, the sale is created right away through core.recordSale with estimated fees,
 * which marks the item sold so it can't be sold again anywhere. Without fin (a partner who doesn't see money),
 * the item is held as reserved and the sale record is created later by the owner with recordPendingSales.
 * Sending the same result twice (a retry after a dropped connection) is harmless.
 */
export async function markSold(tx: Tx, showId: string, showItemId: string, a: SoldInput): Promise<{ saleId: string | null; pendingSale: boolean; repeated: boolean }> {
  if (!Number.isInteger(a.priceCents) || a.priceCents < 0) throw new UserError("Enter the price it sold for.");
  const show = await mustShow(tx, showId);
  if (["ended", "reconciled"].includes(show.status)) throw new UserError("This show is over. Record late sales from the show's page.");
  const si = (await tx`select si.id, si.item_id, si.result, si.sold_price_cents, i.item_code, i.status as item_status from show_items si join items i on i.id = si.item_id where si.id = ${showItemId} and si.show_id = ${showId} for update of si`)[0];
  if (!si) throw new UserError("That item isn't in this show anymore.");
  if (si.result === "sold") {
    if (Number(si.sold_price_cents) === a.priceCents) return { saleId: null, pendingSale: false, repeated: true };
    throw new UserError(`${si.item_code} is already marked sold at a different price. Undo it first if that was a mistake.`);
  }
  await startShow(tx, showId);
  const buyer = a.buyer?.trim() || null, orderRef = a.orderRef?.trim() || null;
  let saleId: string | null = null;
  if (a.fin) {
    const made = await recordSale(tx, { itemId: si.item_id, channelId: show.channel_id, showId, grossCents: a.priceCents, externalRef: orderRef, order: { externalOrderId: orderRef, buyer }, userId: a.userId ?? null });
    saleId = made.saleId;
  } else {
    if (!["in_stock", "listed", "processing"].includes(si.item_status)) throw new UserError(`${si.item_code} isn't available (${String(si.item_status).replace(/_/g, " ")}). It may have sold somewhere else.`);
    await tx`update items set status = 'reserved' where id = ${si.item_id}`;
  }
  await tx`update show_items set result = 'sold', sold_price_cents = ${a.priceCents}, buyer = ${buyer}, external_order_ref = ${orderRef}, recorded_at = now() where id = ${showItemId}`;
  return { saleId, pendingSale: !a.fin, repeated: false };
}
/** Unsold, skip for now, or back to waiting. Sold items are not changed here. */
export async function markResult(tx: Tx, showId: string, showItemId: string, result: "unsold" | "skipped" | "queued") {
  const si = (await tx`select result from show_items where id = ${showItemId} and show_id = ${showId} for update`)[0];
  if (!si) throw new UserError("That item isn't in this show anymore.");
  if (si.result === "sold") throw new UserError("That item is marked sold. Undo the sale first if that was a mistake.");
  if (result !== "queued") await startShow(tx, showId);
  await tx`update show_items set result = ${result}, recorded_at = ${result === "queued" ? null : new Date()} where id = ${showItemId}`;
}
/**
 * Take back a sale tapped by mistake during the show. Only while its fees are still estimates and nothing has shipped.
 * The sale is undone through core.cancelSale (never deleted): the item, its order and its listings go back the way they
 * were, and the show line goes back to waiting.
 */
export async function undoSold(tx: Tx, showId: string, showItemId: string, o: { fin: boolean }) {
  const si = (await tx`select id, item_id, result from show_items where id = ${showItemId} and show_id = ${showId} for update`)[0];
  if (!si || si.result !== "sold") return;
  if (o.fin) {
    const sale = (await tx`select s.id, s.order_id, s.fees_estimated, o.status as order_status from sales s left join orders o on o.id = s.order_id
                           where s.item_id = ${si.item_id} and s.show_id = ${showId} and s.status in ('completed','partially_refunded') for update of s`)[0];
    if (sale) {
      if (!sale.fees_estimated) throw new UserError("This sale has already been matched to Whatnot's records. Use a refund under Sales instead.");
      if (sale.order_status && !["awaiting_fulfillment", "picked", "packed"].includes(sale.order_status)) throw new UserError("This order has already shipped. Use a refund under Sales instead.");
      await cancelSale(tx, sale.id); // puts the item, the order and any listings back the way they were
    }
  } else if ((await tx`select 1 from order_lines where item_id = ${si.item_id} and status in ('completed','partially_refunded') limit 1`).length) {
    throw new UserError("This sale is already in the books. Ask the owner to undo it.");
  }
  await tx`update items set status = 'in_stock', sold_at = null where id = ${si.item_id} and status in ('sold','reserved')`;
  await tx`update show_items set result = 'queued', sold_price_cents = null, buyer = null, external_order_ref = null, recorded_at = null where id = ${showItemId}`;
}

export type RunTotals = { sold: number; unsold: number; remaining: number; revenueCents: number; profitCents: number; profitUnknown: number };
/** The private running numbers for the show. Financial viewers only. Profit comes from v_sale_profit, the app's one definition of profit. */
export async function runTotals(tx: Tx, showId: string): Promise<RunTotals> {
  const c = (await tx`select count(*) filter (where result = 'sold')::int as sold, count(*) filter (where result = 'unsold')::int as unsold,
                             count(*) filter (where result in ('queued','current','skipped'))::int as remaining from show_items where show_id = ${showId}`)[0];
  const p = (await tx`select coalesce(sum(net_revenue_cents), 0)::bigint as revenue, coalesce(sum(profit_cents), 0)::bigint as profit, count(*) filter (where not cogs_known)::int as unknown
                      from v_sale_profit where show_id = ${showId}`)[0];
  return { sold: c.sold, unsold: c.unsold, remaining: c.remaining, revenueCents: Number(p.revenue), profitCents: Number(p.profit), profitUnknown: p.unknown };
}

// ---------- after the show ----------

/** End the show. Everything that didn't sell is marked unsold and is available again. */
export async function endShow(tx: Tx, showId: string): Promise<{ unsold: number; sold: number }> {
  const s = await mustShow(tx, showId);
  if (s.status === "reconciled") throw new UserError("This show is already closed out.");
  const back = await tx`update show_items set result = 'unsold', recorded_at = coalesce(recorded_at, now()) where show_id = ${showId} and result in ('queued','current','skipped') returning item_id`;
  const unsoldIds = (await tx`select item_id from show_items where show_id = ${showId} and result = 'unsold'`).map((r) => r.item_id as string);
  // anything held for this show goes back on the shelf; items that are listed elsewhere keep that status
  if (unsoldIds.length) await tx`update items set status = 'in_stock' where id in ${tx(unsoldIds)} and status in ('reserved','processing')`;
  await tx`update shows set status = 'ended', started_at = coalesce(started_at, now()), ended_at = coalesce(ended_at, now()) where id = ${showId}`;
  const sold = (await tx`select count(*)::int as n from show_items where show_id = ${showId} and result = 'sold'`)[0].n as number;
  return { unsold: back.length, sold };
}
/** Show lines marked sold that have no sale record yet (recorded by someone who doesn't see money). Financial viewers only. */
export async function pendingSales(tx: Tx, showId: string) {
  return tx<{ show_item_id: string; item_id: string; item_code: string; sold_price_cents: number | null; buyer: string | null; external_order_ref: string | null }[]>`
    select si.id as show_item_id, si.item_id, i.item_code, si.sold_price_cents, si.buyer, si.external_order_ref
    from show_items si join items i on i.id = si.item_id
    where si.show_id = ${showId} and si.result = 'sold'
      and not exists (select 1 from sales s where s.item_id = si.item_id and s.status in ('completed','partially_refunded'))
    order by si.position`;
}
export async function recordPendingSales(tx: Tx, showId: string, userId?: string | null): Promise<{ recorded: number; problems: string[] }> {
  const show = await mustShow(tx, showId);
  const pend = await pendingSales(tx, showId);
  let recorded = 0; const problems: string[] = [];
  for (const p of pend) {
    if (p.sold_price_cents === null) { problems.push(`${p.item_code}: no price was written down.`); continue; }
    try {
      await tx.savepoint((sp) => recordSale(sp, { itemId: p.item_id, channelId: show.channel_id, showId, grossCents: Number(p.sold_price_cents), externalRef: p.external_order_ref,
        order: { externalOrderId: p.external_order_ref, buyer: p.buyer }, userId: userId ?? null }));
      recorded++;
    } catch (e) { if (!(e instanceof UserError)) throw e; problems.push(e.message); }
  }
  return { recorded, problems };
}

export type ShowProfit = {
  sales: number; revenueCents: number; feesCents: number; shippingCostCents: number; costCents: number; profitCents: number;
  unknownCostSales: number; estimatedFeeSales: number; provisional: boolean; reasons: string[];
  /** tips and shipping or carrier adjustments from Whatnot's report tied to this show's sales (not in the profit above) */
  adjustmentsCents: number; adjustments: number;
  /** the same completeness rule the reports use (reports.completenessOf): verified, estimated or incomplete, and why */
  completeness: Completeness;
};
/** What the show actually made, straight from v_sale_profit. Provisional while any cost is unknown or any fee is still an estimate. */
export async function showProfit(tx: Tx, showId: string): Promise<ShowProfit> {
  const r = (await tx`
    select count(*)::int as sales, coalesce(sum(net_revenue_cents), 0)::bigint as revenue, coalesce(sum(fees_cents), 0)::bigint as fees,
           coalesce(sum(shipping_cost_cents), 0)::bigint as shipping, coalesce(sum(cogs_cents), 0)::bigint as cogs, coalesce(sum(profit_cents), 0)::bigint as profit,
           count(*) filter (where not cogs_known)::int as unknown_cost, count(*) filter (where fees_estimated)::int as est_fees
    from v_sale_profit where show_id = ${showId}`)[0];
  const x = (await tx`
    select (select count(*)::int from sales s where s.show_id = ${showId} and s.item_id is null and s.status in ('completed','partially_refunded')) as unbound,
           (select count(*)::int from sales s where s.show_id = ${showId} and s.cogs_status = 'estimated' and s.status in ('completed','partially_refunded')) as est_cost,
           (select count(*)::int from finance_exceptions e join sales s on s.id = e.sale_id where s.show_id = ${showId} and e.status = 'open') as open_ex,
           (select coalesce(sum(a.amount_cents),0)::bigint from sale_adjustments a join sales s on s.id = a.sale_id where s.show_id = ${showId}) as adj,
           (select count(*)::int from sale_adjustments a join sales s on s.id = a.sale_id where s.show_id = ${showId}) as adj_n`)[0];
  const reasons: string[] = [];
  if (r.unknown_cost) reasons.push(`${r.unknown_cost} ${r.unknown_cost === 1 ? "item has" : "items have"} no cost yet, so ${r.unknown_cost === 1 ? "its" : "their"} profit isn't counted.`);
  if (r.est_fees) reasons.push(`Fees on ${r.est_fees} ${r.est_fees === 1 ? "sale are" : "sales are"} still estimates until Whatnot's report is imported.`);
  if (x.open_ex) reasons.push(`${x.open_ex} ${x.open_ex === 1 ? "item from Whatnot's report is" : "items from Whatnot's report are"} waiting in Needs review.`);
  const completeness = completenessOf({ unknownCostSales: r.unknown_cost, unboundSales: x.unbound, estimatedCostSales: x.est_cost, estimatedFeeSales: r.est_fees, openExceptions: x.open_ex });
  return { sales: r.sales, revenueCents: Number(r.revenue), feesCents: Number(r.fees), shippingCostCents: Number(r.shipping), costCents: Number(r.cogs), profitCents: Number(r.profit),
    unknownCostSales: r.unknown_cost, estimatedFeeSales: r.est_fees, provisional: reasons.length > 0 || completeness.status !== "verified", reasons,
    adjustmentsCents: Number(x.adj), adjustments: x.adj_n, completeness };
}
/** Orders from this show that still need packing. Not financial. */
export async function packingCount(tx: Tx, showId: string): Promise<number> {
  return (await tx`select count(*)::int as n from orders where show_id = ${showId} and status in ('awaiting_fulfillment','picked','packed')`)[0].n;
}
export type ShowOrder = { id: string; external_order_id: string | null; buyer: string | null; status: string; items: string[] };
/** This show's orders with what goes in each box. Uses the money-free order_lines view, so anyone who packs can see it. */
export async function showOrders(tx: Tx, showId: string): Promise<ShowOrder[]> {
  return tx<ShowOrder[]>`
    select o.id, o.external_order_id, o.buyer, o.status,
           coalesce(array_agg(i.item_code || ' ' || i.display_name order by i.item_code) filter (where i.id is not null), '{}') as items
    from orders o
    left join order_lines ol on ol.order_id = o.id and ol.status in ('completed','partially_refunded')
    left join v_items i on i.id = ol.item_id
    where o.show_id = ${showId} and o.status <> 'canceled'
    group by o.id order by o.status = 'awaiting_fulfillment' desc, o.ordered_at`;
}
export async function markReconciled(tx: Tx, showId: string) {
  const s = await mustShow(tx, showId);
  if (s.status === "reconciled") return;
  if (s.status !== "ended") throw new UserError("End the show first.");
  await tx`update shows set status = 'reconciled' where id = ${showId}`;
}
