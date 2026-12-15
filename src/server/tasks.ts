// The daily command center: one prioritized queue built from live data plus the tasks table, and work sessions that fit a chosen time.
// No streaks, goals or rankings anywhere in here on purpose.
import type { Tx } from "@/lib/db";
import { UserError } from "@/server/core";
import { actionLabel, agingSummary, businessDay, getActions, getBuckets, getSetting, ON_HAND, setSetting } from "@/server/aging";

/**
 * To-dos about a marketplace listing (take it down, change its quantity, pause or resume it). They are done on
 * Listings to Update (/listings/tasks), which records the new count or paused mark; they are never closed generically here.
 */
export const LISTING_TASK_KINDS = ["delist", "update_quantity", "pause_listing", "resume_listing"] as const;
export const LISTINGS_TASKS_HREF = "/listings/tasks";
const isListingTask = (kind: string) => (LISTING_TASK_KINDS as readonly string[]).includes(kind);

export const CATEGORIES = ["ship_orders", "delist", "photos", "list", "unpack", "costs", "shelve", "missing", "return_deadline", "aged", "live_show", "other"] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_LABEL: Record<Category, string> = {
  ship_orders: "Orders to ship", delist: "Listings to take down", photos: "Waiting for photos", list: "Ready to list", unpack: "Purchases to unpack",
  costs: "Costs to fill in", shelve: "Needs a shelf", missing: "Missing items", return_deadline: "Return windows closing", aged: "Older inventory to review",
  live_show: "Next live show", other: "Other to-dos",
};

/** Default minutes per unit of work. The owner can override any of them in settings key `task_minutes`. */
export const DEFAULT_MINUTES = { ship_order: 5, delist: 3, photo: 4, list: 6, unpack: 15, cost: 2, shelve: 1, missing: 5, return_deadline: 5, aged: 10, live_show: 10, custom: 5 };
export type Minutes = typeof DEFAULT_MINUTES;
export const MINUTE_LABEL: Record<keyof Minutes, string> = {
  ship_order: "Ship one item of an order", delist: "Take a listing down", photo: "Photograph one item", list: "Write one listing", unpack: "Unpack one purchase",
  cost: "Fill in one cost", shelve: "Put one item on a shelf", missing: "Look for a missing item", return_deadline: "Decide on a return", aged: "Look over one age range",
  live_show: "Pick pieces for a show", custom: "One of your own to-dos",
};
/** Save the owner's own minutes per kind of work. Blank or missing keys go back to the default. Whole minutes, 1 to 240. */
export async function saveMinutes(tx: Tx, raw: Record<string, unknown>): Promise<Minutes> {
  if (!(await tx`select app.is_admin() as ok`)[0].ok) throw new UserError("Only the owner or a partner can change these minutes.");
  const out: Record<string, number> = {};
  for (const k of Object.keys(DEFAULT_MINUTES) as (keyof Minutes)[]) {
    const v = raw[k];
    if (v === undefined || v === null || String(v).trim() === "") continue;
    const n = Number(String(v).trim());
    if (!Number.isInteger(n) || n < 1 || n > 240) throw new UserError(`"${MINUTE_LABEL[k]}" needs a whole number of minutes between 1 and 240.`);
    if (n !== DEFAULT_MINUTES[k]) out[k] = n;
  }
  await setSetting(tx, "task_minutes", out);
  return getMinutes(tx);
}
export async function getMinutes(tx: Tx): Promise<Minutes> {
  const saved = await getSetting<Record<string, unknown>>(tx, "task_minutes", {});
  const out = { ...DEFAULT_MINUTES };
  for (const k of Object.keys(out) as (keyof Minutes)[]) { const n = Number(saved[k]); if (Number.isInteger(n) && n >= 1 && n <= 240) out[k] = n; }
  return out;
}

/** How to tell, from the data itself, that an entry got done while she was away on another screen. */
export type Check =
  | { t: "order"; id: string }            // order no longer waiting to ship
  | { t: "task"; id: string }             // task row no longer open
  | { t: "photos"; ids: string[] }        // every item now has a photo (or is no longer on hand)
  | { t: "listed"; ids: string[] }        // every item now has a listing (or is no longer unlisted)
  | { t: "shelved"; ids: string[] }       // every item now has a shelf
  | { t: "costs"; ids: string[] }         // every item now has a cost
  | { t: "found"; ids: string[] }         // item no longer marked missing
  | { t: "lot"; id: string }              // purchase fully received or closed
  | { t: "in_show"; show: string; atLeast: number } // the show's line-up grew
  | { t: "manual" };

export type QueueEntry = {
  key: string; category: Category; title: string; why: string; minutes: number; href: string; urgent: boolean;
  /** lower sorts first */
  priority: number; units: number; check: Check;
};
export type Queue = {
  /** most important first; at most PER_CATEGORY per kind of work. A display list, not the whole pile. */
  entries: QueueEntry[];
  /** how many things are waiting per kind of work: the full count, straight from the database */
  counts: Record<Category, number>;
  /** minutes for the WHOLE pile (every order, every item), not just the entries listed above */
  totalMinutes: number;
  minutesByCategory: Record<Category, number>;
  /** how many entries the whole pile would make, and how many of those are in `entries` */
  totalEntries: number; shownEntries: number;
};

const BATCH = 5, PER_CATEGORY = 40;
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/**
 * Build the whole queue, most important first.
 * Order: overdue orders, urgent take-downs, orders due today, returns closing within 2 days, other urgent to-dos,
 * then other orders, missing items, returns closing this week, purchases to unpack, photos, listing, other to-dos,
 * shelving, costs, next live show, older inventory, low-priority to-dos.
 * Money is never read unless canFin is true (missing costs is the only financial part).
 */
export async function buildQueue(tx: Tx, a: { canFin: boolean; now?: Date }): Promise<Queue> {
  const now = a.now ?? new Date();
  const { tz, day: today } = await businessDay(tx, now);
  const min = await getMinutes(tx);
  const entries: QueueEntry[] = [];
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;
  // Minutes and entry totals are for the WHOLE pile, counted in the database. `entries` holds at most PER_CATEGORY per kind for display.
  const minutesBy = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;
  const entriesBy = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;
  const unlisted = ["in_stock", "processing", "returned"];

  // orders
  const openOrders = tx`o.status in ('awaiting_fulfillment','picked','packed')`;
  const lineCount = tx`(select count(*)::int from order_lines ol where ol.order_id = o.id and ol.status in ('completed','partially_refunded'))`;
  const oc = (await tx`select count(*)::int as n, coalesce(sum(least(greatest(${lineCount}, 1), 4)), 0)::int as units from orders o where ${openOrders}`)[0];
  counts.ship_orders = oc.n; entriesBy.ship_orders = oc.n; minutesBy.ship_orders = oc.units * min.ship_order;
  const orders = await tx`
    select o.id, o.external_order_id, o.buyer, o.ship_by, o.status,
           (o.ship_by is not null and o.ship_by < ${now}) as overdue,
           (o.ship_by is not null and o.ship_by < ((${today}::date + 1)::timestamp at time zone ${tz})) as due_today,
           ${lineCount} as n
    from orders o where ${openOrders} order by o.ship_by nulls last, o.ordered_at, o.id limit ${PER_CATEGORY}`;
  for (const o of orders) {
    const who = o.buyer ? ` for ${o.buyer}` : o.external_order_id ? ` ${o.external_order_id}` : "";
    entries.push({
      key: `order:${o.id}`, category: "ship_orders", title: `Ship order${who}${o.n > 1 ? ` (${o.n} items)` : ""}`,
      why: o.overdue ? "Past its ship-by date" : o.due_today ? "Needs to ship today" : o.ship_by ? "A buyer is waiting" : "A buyer is waiting (no ship-by date)",
      minutes: min.ship_order * Math.max(1, Math.min(o.n, 4)), href: o.status === "awaiting_fulfillment" ? "/orders/pick" : "/orders",
      urgent: o.overdue || o.due_today, priority: o.overdue ? 0 : o.due_today ? 2 : 10, units: 1, check: { t: "order", id: o.id },
    });
  }

  // the tasks table: totals per kind of work come from one grouped count; rows are read a bounded page per kind
  const taskCat = tx`case t.kind when 'delist' then 'delist' when 'missing_item' then 'missing' else 'other' end`;
  const tc = await tx<{ cat: "delist" | "missing" | "other"; n: number }[]>`select ${taskCat} as cat, count(*)::int as n from tasks t where t.status = 'open' group by 1`;
  const nTasks = (c: string) => tc.find((r) => r.cat === c)?.n ?? 0;
  const taskRows = async (cat: "delist" | "missing" | "other") => tx`
    select t.id, t.kind, t.title, t.detail, t.urgency, i.item_code
    from tasks t left join items i on i.id = t.item_id where t.status = 'open' and ${taskCat} = ${cat}
    order by case t.urgency when 'urgent' then 0 when 'normal' then 1 else 2 end, t.due_at nulls last, t.created_at, t.id limit ${PER_CATEGORY}`;
  for (const t of [...(await taskRows("delist")), ...(await taskRows("missing")), ...(await taskRows("other"))]) {
    const urgent = t.urgency === "urgent";
    let e: QueueEntry;
    if (t.kind === "delist") {
      e = { key: `task:${t.id}`, category: "delist", title: t.title, why: "It sold, so it can't stay listed", minutes: min.delist, href: LISTINGS_TASKS_HREF, urgent, priority: urgent ? 1 : 12, units: 1, check: { t: "task", id: t.id } };
    } else if (t.kind === "missing_item") {
      e = { key: `task:${t.id}`, category: "missing", title: t.title, why: "Finding it keeps your records right", minutes: min.missing, href: t.item_code ? `/inventory/${t.item_code}` : "/inventory", urgent, priority: urgent ? 5 : 20, units: 1, check: { t: "task", id: t.id } };
    } else {
      const href = t.kind === "markdown_proposal" || t.kind === "update_price" ? "/aging#suggestions" : isListingTask(t.kind) ? LISTINGS_TASKS_HREF : t.item_code ? `/inventory/${t.item_code}` : "/work#todos";
      const why = t.kind === "markdown_proposal" ? "Waiting for your yes or no" : t.kind === "update_price" ? "A price to change on the marketplace"
        : t.kind === "update_quantity" ? "A count to change on the marketplace" : t.kind === "pause_listing" || t.kind === "resume_listing" ? "A listing to pause or turn back on"
        : urgent ? "Marked urgent" : "On your list";
      e = { key: `task:${t.id}`, category: "other", title: t.title, why, minutes: min.custom, href, urgent, priority: urgent ? 5 : t.urgency === "low" ? 95 : 55, units: 1, check: { t: "task", id: t.id } };
    }
    entries.push(e);
  }
  counts.delist = nTasks("delist"); entriesBy.delist = counts.delist; minutesBy.delist = counts.delist * min.delist;
  counts.other = nTasks("other"); entriesBy.other = counts.other; minutesBy.other = counts.other * min.custom;

  // missing items that have no to-do of their own
  const looseWhere = tx`i.status = 'missing' and not exists (select 1 from tasks t where t.item_id = i.id and t.kind = 'missing_item' and t.status = 'open')`;
  const nLoose = (await tx`select count(*)::int as n from items i where ${looseWhere}`)[0].n as number;
  const loose = await tx`select i.id, i.item_code, coalesce(p.name, i.quick_name, 'Unidentified item') as display_name
                         from items i left join products p on p.id = i.product_id where ${looseWhere} order by i.updated_at, i.item_seq limit ${PER_CATEGORY}`;
  counts.missing = nTasks("missing") + nLoose; entriesBy.missing = counts.missing; minutesBy.missing = counts.missing * min.missing;
  for (const m of loose)
    entries.push({ key: `missing:${m.id}`, category: "missing", title: `Look for ${m.item_code}`, why: `${m.display_name} is marked missing`, minutes: min.missing, href: `/inventory/${m.item_code}`, urgent: false, priority: 20, units: 1, check: { t: "found", ids: [m.id] } });

  // return windows closing (money-free view). Only purchases that still have something here.
  const returnsWhere = tx`l.return_deadline >= ${today}::date and l.return_deadline <= ${today}::date + 7
    and exists (select 1 from items i where i.lot_id = l.id and i.status in ${tx(ON_HAND)})`;
  counts.return_deadline = (await tx`select count(*)::int as n from lot_labels l where ${returnsWhere}`)[0].n;
  entriesBy.return_deadline = counts.return_deadline; minutesBy.return_deadline = counts.return_deadline * min.return_deadline;
  const returns = await tx`
    select l.id, l.lot_code, l.supplier_name, (l.return_deadline - ${today}::date)::int as days_left
    from lot_labels l where ${returnsWhere} order by l.return_deadline, l.lot_code limit ${PER_CATEGORY}`;
  for (const r of returns) {
    const soon = r.days_left <= 2;
    entries.push({
      key: `return:${r.id}`, category: "return_deadline", title: `Decide what goes back${r.supplier_name ? ` to ${r.supplier_name}` : ""} (${r.lot_code})`,
      why: r.days_left === 0 ? "The return window closes today" : `The return window closes in ${plural(r.days_left, "day")}`,
      minutes: min.return_deadline, href: a.canFin ? `/purchases/${r.id}` : `/inventory?q=${r.lot_code}`, urgent: soon, priority: soon ? 3 : 25, units: 1, check: { t: "manual" },
    });
  }

  // purchases not fully unpacked (money-free view)
  const lotsWhere = tx`status = 'open' and qty_purchased is not null and qty_received < qty_purchased`;
  counts.unpack = (await tx`select count(*)::int as n from lot_labels where ${lotsWhere}`)[0].n;
  entriesBy.unpack = counts.unpack; minutesBy.unpack = counts.unpack * min.unpack;
  const lots = await tx`
    select id, lot_code, supplier_name, qty_purchased, qty_received from lot_labels
    where ${lotsWhere} order by purchase_date nulls last, lot_code limit ${PER_CATEGORY}`;
  for (const l of lots)
    entries.push({ key: `lot:${l.id}`, category: "unpack", title: `Unpack ${l.lot_code}${l.supplier_name ? ` from ${l.supplier_name}` : ""}`, why: `${plural(l.qty_purchased - l.qty_received, "item")} still to add`, minutes: min.unpack, href: a.canFin ? `/purchases/${l.id}` : "/add", urgent: false, priority: 30, units: 1, check: { t: "lot", id: l.id } });

  // photos: one entry per item, oldest first. Styles that share product photos don't need their own.
  const needsPhoto = tx`v.status in ${tx(unlisted)} and v.photo_count = 0
    and not (coalesce(p.shared_photos_ok, false) and exists (select 1 from photos ph where ph.product_id = v.product_id))`;
  counts.photos = (await tx`select count(*)::int as n from v_items v left join products p on p.id = v.product_id where ${needsPhoto}`)[0].n;
  const photos = await tx`select v.id, v.item_code, v.display_name from v_items v left join products p on p.id = v.product_id where ${needsPhoto} order by v.age_days desc, v.item_seq limit ${PER_CATEGORY}`;
  entriesBy.photos = counts.photos; minutesBy.photos = counts.photos * min.photo;
  for (const p of photos)
    entries.push({ key: `photo:${p.id}`, category: "photos", title: `Photograph ${p.item_code}`, why: `${p.display_name} can't be listed without photos`, minutes: min.photo, href: `/photo/${p.item_code}`, urgent: false, priority: 40, units: 1, check: { t: "photos", ids: [p.id] } });

  // ready to list: has photos, not listed yet. Worked in small batches.
  const ready = tx`v.status in ${tx(unlisted)} and (v.photo_count > 0 or (coalesce(p.shared_photos_ok, false) and exists (select 1 from photos ph where ph.product_id = v.product_id)))`;
  counts.list = (await tx`select count(*)::int as n from v_items v left join products p on p.id = v.product_id where ${ready}`)[0].n;
  entriesBy.list = Math.ceil(counts.list / BATCH); minutesBy.list = counts.list * min.list;
  const listable = await tx`select v.id from v_items v left join products p on p.id = v.product_id where ${ready} order by v.age_days desc, v.item_seq limit ${PER_CATEGORY}`;
  chunk(listable.map((r) => r.id as string), BATCH).forEach((ids, i) =>
    entries.push({ key: `list:${ids[0]}`, category: "list", title: `Write ${plural(ids.length, "listing")}`, why: "Photographed and ready to sell", minutes: min.list * ids.length, href: "/listings", urgent: false, priority: 50 + i * 0.01, units: ids.length, check: { t: "listed", ids } }));

  // shelving
  counts.shelve = (await tx`select count(*)::int as n from items where status in ${tx(ON_HAND)} and location_id is null`)[0].n;
  entriesBy.shelve = Math.ceil(counts.shelve / (BATCH * 2)); minutesBy.shelve = counts.shelve * min.shelve;
  const loc = await tx`select id from items where status in ${tx(ON_HAND)} and location_id is null order by item_seq limit ${PER_CATEGORY}`;
  chunk(loc.map((r) => r.id as string), BATCH * 2).forEach((ids, i) =>
    entries.push({ key: `shelve:${ids[0]}`, category: "shelve", title: `Put ${plural(ids.length, "item")} on a shelf`, why: "So you can find them when they sell", minutes: min.shelve * ids.length, href: "/inventory?noshelf=1", urgent: false, priority: 60 + i * 0.01, units: ids.length, check: { t: "shelved", ids } }));

  // missing costs: the only financial part of the queue
  if (a.canFin) {
    counts.costs = (await tx`select count(*)::int as n from items i join item_costs c on c.item_id = i.id where i.status in ${tx(ON_HAND)} and c.cost_status = 'unknown'`)[0].n;
    entriesBy.costs = Math.ceil(counts.costs / (BATCH * 2)); minutesBy.costs = counts.costs * min.cost;
    const cost = await tx`select i.id from items i join item_costs c on c.item_id = i.id where i.status in ${tx(ON_HAND)} and c.cost_status = 'unknown' order by i.item_seq limit ${PER_CATEGORY}`;
    chunk(cost.map((r) => r.id as string), BATCH * 2).forEach((ids, i) =>
      entries.push({ key: `costs:${ids[0]}`, category: "costs", title: `Fill in what you paid for ${plural(ids.length, "item")}`, why: "Profit can't be worked out without it", minutes: min.cost * ids.length, href: "/purchases/costs", urgent: false, priority: 70 + i * 0.01, units: ids.length, check: { t: "costs", ids } }));
  }

  // older inventory: one entry per age range from the third range on
  const aging = await agingSummary(tx, false);
  aging.forEach((b, i) => {
    if (i < 2 || b.count === 0) return;
    counts.aged += b.count; entriesBy.aged++; minutesBy.aged += min.aged;
    entries.push({ key: `aged:${b.key}`, category: "aged", title: `Look over ${plural(b.count, "item")} here ${b.label.toLowerCase()}`, why: `Idea: ${actionLabel(b.action).toLowerCase()}`, minutes: min.aged, href: `/aging?bucket=${b.key}`, urgent: false, priority: 90 - i * 0.01, units: b.count, check: { t: "manual" } });
  });

  // next live show: older pieces that aren't in its line-up yet
  const show = (await tx`select id, title, (select count(*)::int from show_items si where si.show_id = s.id) as queued from shows s where s.status in ('planning','ready') order by s.scheduled_at nulls last, s.created_at limit 1`)[0];
  if (show) {
    const buckets = await getBuckets(tx);
    const actions = await getActions(tx, buckets);
    const liveBuckets = buckets.filter((b) => actions[b.key] === "live_show");
    const from = liveBuckets.length ? Math.min(...liveBuckets.map((b) => b.from)) : (buckets[2]?.from ?? 61);
    const to = liveBuckets.length && liveBuckets.every((b) => b.to !== null) ? Math.max(...liveBuckets.map((b) => b.to as number)) : null;
    const n = (await tx`
      select count(*)::int as n from v_items v
      where v.status in ('in_stock','processing','listed','returned') and v.age_days >= ${from} ${to === null ? tx`` : tx`and v.age_days <= ${to}`}
        and not exists (select 1 from show_items si where si.show_id = ${show.id} and si.item_id = v.id)`)[0].n;
    counts.live_show = n;
    const key = (liveBuckets[0] ?? buckets.find((b) => b.from === from))?.key ?? String(from);
    if (n > 0) { entriesBy.live_show = 1; minutesBy.live_show = min.live_show; }
    if (n > 0) entries.push({ key: `show:${show.id}`, category: "live_show", title: `Pick pieces for "${show.title}"`, why: `${plural(n, "older item")} could go in this show`, minutes: min.live_show, href: `/aging?bucket=${key}&show=${show.id}`, urgent: false, priority: 80, units: n, check: { t: "in_show", show: show.id, atLeast: show.queued + 1 } });
  }

  entries.sort((x, y) => x.priority - y.priority);
  const sum = (r: Record<Category, number>) => CATEGORIES.reduce((s, c) => s + r[c], 0);
  return { entries, counts, totalMinutes: sum(minutesBy), minutesByCategory: minutesBy, totalEntries: sum(entriesBy), shownEntries: entries.length };
}

/**
 * Choose what fits in the time. Urgent entries go in first, in priority order. The remaining time is filled with a balanced mix:
 * one entry from each kind of work in turn (most important kind first), so a session isn't twenty of the same chore.
 * The total never exceeds the minutes chosen; an entry that doesn't fit is left for another day.
 */
export function fitQueue(entries: QueueEntry[], minutes: number): QueueEntry[] {
  const sorted = [...entries].sort((x, y) => x.priority - y.priority);
  const out: QueueEntry[] = [];
  let left = minutes;
  for (const e of sorted.filter((x) => x.urgent)) if (e.minutes <= left) { out.push(e); left -= e.minutes; }
  const rest = sorted.filter((x) => !x.urgent);
  const cats = [...new Set(rest.map((e) => e.category))];
  const piles = new Map(cats.map((c) => [c, rest.filter((e) => e.category === c)]));
  let progress = true;
  while (progress && left > 0) {
    progress = false;
    for (const c of cats) {
      const pile = piles.get(c)!;
      const i = pile.findIndex((e) => e.minutes <= left);
      if (i === -1) continue;
      const [e] = pile.splice(i, 1);
      out.push(e); left -= e.minutes; progress = true;
    }
  }
  return out;
}

// ---------- sessions ----------

export type SessionEntry = QueueEntry & { state: "pending" | "done" | "skipped"; auto?: boolean };
export type SessionData = { v: 1; entries: SessionEntry[]; before: Record<Category, number>; after?: Record<Category, number> };
export type Session = { id: string; user_id: string; planned_minutes: number; started_at: Date; ended_at: Date | null; completed: number; data: SessionData };

function readSession(r: Record<string, unknown>): Session {
  const q = r.queue as Partial<SessionData> | unknown[] | null;
  const data: SessionData = q && !Array.isArray(q) && Array.isArray(q.entries)
    ? (q as SessionData) : { v: 1, entries: [], before: Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number> };
  return { id: r.id as string, user_id: r.user_id as string, planned_minutes: r.planned_minutes as number, started_at: r.started_at as Date, ended_at: (r.ended_at as Date) ?? null, completed: r.completed as number, data };
}
async function loadSession(tx: Tx, id: string, userId: string, lock = false): Promise<Session> {
  const r = (await tx`select * from work_sessions where id = ${id} and user_id = ${userId} ${lock ? tx`for update` : tx``}`)[0];
  if (!r) throw new UserError("That work session wasn't found.");
  return readSession(r);
}
async function saveSession(tx: Tx, s: Session) {
  const done = s.data.entries.filter((e) => e.state === "done").length;
  await tx`update work_sessions set queue = ${tx.json(s.data as never)}, completed = ${done}, ended_at = ${s.ended_at} where id = ${s.id}`;
  s.completed = done;
}

export async function startSession(tx: Tx, a: { userId: string; minutes: number; canFin: boolean; now?: Date }): Promise<{ id: string; entries: number; minutes: number }> {
  if (!Number.isInteger(a.minutes) || a.minutes < 5 || a.minutes > 480) throw new UserError("Choose a session between 5 minutes and 8 hours.");
  // one open session at a time: quietly close any that were left open
  const open = await tx`select id from work_sessions where user_id = ${a.userId} and ended_at is null`;
  for (const o of open) await endSession(tx, { id: o.id, userId: a.userId, canFin: a.canFin, now: a.now });
  const q = await buildQueue(tx, { canFin: a.canFin, now: a.now });
  const picked = fitQueue(q.entries, a.minutes);
  if (!picked.length) throw new UserError(q.entries.length ? "Nothing on the list fits in that much time right now. Try a longer session." : "There's nothing waiting right now. Enjoy the break.");
  const data: SessionData = { v: 1, entries: picked.map((e) => ({ ...e, state: "pending" as const })), before: q.counts };
  const r = await tx`insert into work_sessions (user_id, planned_minutes, started_at, queue) values (${a.userId}, ${a.minutes}, ${a.now ?? new Date()}, ${tx.json(data as never)}) returning id`;
  return { id: r[0].id, entries: picked.length, minutes: picked.reduce((s, e) => s + e.minutes, 0) };
}

async function isDone(tx: Tx, c: Check): Promise<boolean> {
  const none = async (q: PromiseLike<ArrayLike<unknown>>) => (await q).length === 0;
  switch (c.t) {
    case "manual": return false;
    case "order": return none(tx`select 1 from orders where id = ${c.id} and status in ('awaiting_fulfillment','picked','packed')`);
    case "task": return none(tx`select 1 from tasks where id = ${c.id} and status = 'open'`);
    case "lot": return none(tx`select 1 from lot_labels where id = ${c.id} and status = 'open' and qty_received < qty_purchased`);
    case "in_show": return (await tx`select count(*)::int as n from show_items where show_id = ${c.show}`)[0].n >= c.atLeast;
    case "found": return c.ids.length === 0 || none(tx`select 1 from items where id in ${tx(c.ids)} and status = 'missing'`);
    case "shelved": return c.ids.length === 0 || none(tx`select 1 from items where id in ${tx(c.ids)} and status in ${tx(ON_HAND)} and location_id is null`);
    case "photos": return c.ids.length === 0 || none(tx`select 1 from items i where i.id in ${tx(c.ids)} and i.status in ('in_stock','processing','returned') and not exists (select 1 from photos ph where ph.item_id = i.id)`);
    case "listed": return c.ids.length === 0 || none(tx`select 1 from items i where i.id in ${tx(c.ids)} and i.status in ('in_stock','processing','returned') and not exists (select 1 from listings l where l.item_id = i.id and l.status in ('draft','ready','active'))`);
    case "costs": return c.ids.length === 0 || none(tx`select 1 from item_costs where item_id in ${tx(c.ids)} and cost_status = 'unknown'`);
  }
}

/** Re-check the real data behind every pending entry. Called whenever she comes back to the session. */
export async function refreshSession(tx: Tx, a: { id: string; userId: string; canFin: boolean }): Promise<Session> {
  const s = await loadSession(tx, a.id, a.userId, true);
  if (s.ended_at) return s;
  let changed = false;
  for (const e of s.data.entries) {
    if (e.state !== "pending") continue;
    if (e.check.t === "costs" && !a.canFin) continue;
    if (await isDone(tx, e.check)) { e.state = "done"; e.auto = true; changed = true; }
  }
  if (changed) await saveSession(tx, s);
  return s;
}

/** "Done" or "Skip" on the current entry. Done on an entry backed by a to-do also closes that to-do. */
export async function markEntry(tx: Tx, a: { id: string; userId: string; key: string; state: "done" | "skipped" }): Promise<Session> {
  const s = await loadSession(tx, a.id, a.userId, true);
  if (s.ended_at) throw new UserError("That session has already finished.");
  const e = s.data.entries.find((x) => x.key === a.key);
  if (!e) throw new UserError("That task isn't part of this session.");
  if (e.state === "pending") {
    e.state = a.state;
    if (a.state === "skipped") { s.data.entries = [...s.data.entries.filter((x) => x !== e), e]; } // skipped goes to the back; nothing is lost
    // a listing to-do is finished on Listings to Update (it records the count or the pause); here it only leaves the session
    if (a.state === "done" && e.check.t === "task") await completeTask(tx, e.check.id, a.userId);
    await saveSession(tx, s);
  }
  return s;
}

export async function endSession(tx: Tx, a: { id: string; userId: string; canFin: boolean; now?: Date }): Promise<Session> {
  const s = await refreshSession(tx, a);
  if (s.ended_at) return s;
  s.data.after = (await buildQueue(tx, { canFin: a.canFin, now: a.now })).counts;
  s.ended_at = a.now ?? new Date();
  await saveSession(tx, s);
  return s;
}

export async function getSession(tx: Tx, id: string, userId: string): Promise<Session> { return loadSession(tx, id, userId); }
export async function openSession(tx: Tx, userId: string): Promise<Session | null> {
  const r = (await tx`select * from work_sessions where user_id = ${userId} and ended_at is null order by started_at desc limit 1`)[0];
  return r ? readSession(r) : null;
}

export type SessionSummary = {
  done: SessionEntry[]; skipped: SessionEntry[]; left: SessionEntry[]; minutesWorked: number; minutesOfTasksDone: number;
  /** per kind of work: how many were waiting before and after. Only kinds that changed or were worked on. */
  backlog: { category: Category; label: string; before: number; after: number }[];
};
export function summarize(s: Session, now = new Date()): SessionSummary {
  const done = s.data.entries.filter((e) => e.state === "done"), skipped = s.data.entries.filter((e) => e.state === "skipped"), left = s.data.entries.filter((e) => e.state === "pending");
  const end = s.ended_at ?? now;
  const touched = new Set(done.map((e) => e.category));
  const backlog = CATEGORIES.filter((c) => s.data.after && (touched.has(c) || s.data.before[c] !== s.data.after[c]))
    .map((c) => ({ category: c, label: CATEGORY_LABEL[c], before: s.data.before[c] ?? 0, after: s.data.after![c] ?? 0 }));
  return { done, skipped, left, minutesWorked: Math.max(0, Math.round((new Date(end).getTime() - new Date(s.started_at).getTime()) / 60000)), minutesOfTasksDone: done.reduce((n, e) => n + e.minutes, 0), backlog };
}

/**
 * Finished sessions, newest first, a page at a time. `before` is the cursor returned as `next` by the previous page.
 * The totals always cover every session, not just the page.
 */
export async function sessionHistory(tx: Tx, userId: string, limit = 20, before?: string | null) {
  const lim = Math.min(Math.max(limit, 1), 100);
  const m = /^(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)\|([0-9a-f-]{36})$/i.exec(before ?? "");
  const cur = m ? tx`and (started_at, id) < (${m[1]}::timestamptz, ${m[2]}::uuid)` : tx``;
  // the cursor keeps the database's full microsecond precision, so two sessions started in the same millisecond can't be skipped or repeated
  const page = await tx`select *, to_char(started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cur
                        from work_sessions where user_id = ${userId} and ended_at is not null ${cur} order by started_at desc, id desc limit ${lim + 1}`;
  const rows = page.slice(0, lim), lastRow = rows[rows.length - 1];
  const next = page.length > lim && lastRow ? `${lastRow.cur}|${lastRow.id}` : null;
  const totals = (await tx`select count(*)::int as sessions, coalesce(sum(completed),0)::int as completed,
                                  coalesce(sum(extract(epoch from (ended_at - started_at)) / 60),0)::int as minutes
                           from work_sessions where user_id = ${userId} and ended_at is not null`)[0];
  return { sessions: rows.map(readSession), next, totals: { sessions: totals.sessions as number, completed: totals.completed as number, minutes: totals.minutes as number } };
}

// ---------- plain to-dos ----------

export const TODO_PAGE = 50;
/** How many of her own to-dos are open in all. */
export async function openTodosTotal(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from tasks where status = 'open' and kind not in ('delist','update_quantity','pause_listing','resume_listing','markdown_proposal','update_price')`)[0].n as number;
}
export async function openTodos(tx: Tx, limit = TODO_PAGE) {
  return tx<{ id: string; kind: string; title: string; detail: string | null; urgency: string; item_code: string | null; created_at: Date }[]>`
    select t.id, t.kind, t.title, t.detail, t.urgency, i.item_code, t.created_at from tasks t left join items i on i.id = t.item_id
    where t.status = 'open' and t.kind not in ('delist','update_quantity','pause_listing','resume_listing','markdown_proposal','update_price')
    order by case t.urgency when 'urgent' then 0 when 'normal' then 1 else 2 end, t.created_at, t.id limit ${Math.min(Math.max(limit, 1), 500)}`;
}
export async function addTodo(tx: Tx, title: string, urgency: "urgent" | "normal" | "low" = "normal") {
  const clean = title.trim();
  if (!clean) throw new UserError("Write what needs doing.");
  if (clean.length > 200) throw new UserError("Keep it under 200 characters.");
  const r = await tx`insert into tasks (kind, title, urgency) values ('custom', ${clean}, ${urgency}) returning id`;
  return r[0].id as string;
}
/**
 * Close one of her own to-dos. Price suggestions are not closed here (they need the explicit approve or decline on the
 * Move It Along page), and neither are listing to-dos (LISTING_TASK_KINDS: they are done on Listings to Update).
 */
export async function completeTask(tx: Tx, taskId: string, userId: string | null, how: "done" | "dismissed" = "done"): Promise<boolean> {
  const t = (await tx`select id, kind, listing_id from tasks where id = ${taskId} and status = 'open'`)[0];
  if (!t) return false;
  if (t.kind === "markdown_proposal" || t.kind === "update_price") return false;
  // listing to-dos are done on Listings to Update, which records what was changed on the marketplace
  if (isListingTask(t.kind)) return false;
  const r = await tx`update tasks set status = ${how}, done_by = ${userId}, done_at = now() where id = ${taskId} returning id`;
  if (!r.length) throw new UserError("Your account can't close to-dos. Ask the owner.");
  return true;
}
