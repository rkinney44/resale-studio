// Numbers for Home. Profit itself is defined in reports.ts (summary) and the v_sale_profit view; this file only
// groups those same per-sale figures differently (by week, by brand and so on). Every formula is written out in docs/_notes/ops.md.
import type { Tx } from "@/lib/db";
import { setTz, tz as appTz } from "@/lib/time";
import * as reports from "@/server/reports";
import { addDays, agingSummary, businessTz, localDay, ON_HAND, weekKey, type BucketSummary } from "@/server/aging";
import { firstRunState } from "@/server/intake";
import { backlogTrend, type BacklogTrend } from "@/server/snapshots";

const DAY = 86400000;

// ---------- storage ----------

export type StorageUse = {
  capacity: number | null;   // total room in shelves/bins that have a capacity set; null when none do
  used: number;              // on-hand items sitting in those shelves/bins
  shelvedElsewhere: number;  // on-hand items on a shelf with no capacity set
  noShelf: number;           // on-hand items with no shelf at all
  overFull: { code: string; capacity: number; used: number }[];
};

/**
 * Capacity is counted at the most specific level it was entered: a shelf's capacity counts unless one of its own bins has a capacity.
 * An item counts against a place when it sits directly in it, or in a bin directly under it that has no capacity of its own.
 */
export async function storageUse(tx: Tx): Promise<StorageUse> {
  const rows = await tx<{ code: string; capacity: number; used: number }[]>`
    with cap as (
      select l.id, l.code, l.capacity from locations l
      where not l.archived and l.capacity is not null
        and not exists (select 1 from locations ch where ch.parent_id = l.id and not ch.archived and ch.capacity is not null)
    )
    select cap.code, cap.capacity::int as capacity,
      (select count(*)::int from items i left join locations il on il.id = i.location_id
        where i.status in ${tx(ON_HAND)} and (i.location_id = cap.id or (il.parent_id = cap.id and il.capacity is null))) as used
    from cap order by cap.code`;
  const t = (await tx`select count(*) filter (where location_id is not null)::int as shelved, count(*) filter (where location_id is null)::int as none
                      from items where status in ${tx(ON_HAND)}`)[0];
  const used = rows.reduce((s, r) => s + r.used, 0);
  return {
    capacity: rows.length ? rows.reduce((s, r) => s + r.capacity, 0) : null, used,
    shelvedElsewhere: t.shelved - used, noShelf: t.none,
    overFull: rows.filter((r) => r.used > r.capacity),
  };
}

// ---------- performance ----------

export type Performance = {
  avgProfit: { cents: number | null; sales: number; excludedUnknownCost: number };
  avgDaysToSell: { days: number | null; sales: number };
  turnover: { perYear: number | null; reason: string | null; cogs90Cents: number; inventoryCostCents: number };
  sellThrough: { bp: number | null; sold30: number; onHand: number };
  returnRate: { bp: number | null; returned: number; sales: number };
};

/** Round a ratio to one decimal without pretending to more precision than the data has. */
const oneDecimal = (n: number) => Math.round(n * 10) / 10;

export async function performance(tx: Tx, now = new Date()): Promise<Performance> {
  const d90 = new Date(now.getTime() - 90 * DAY), d30 = new Date(now.getTime() - 30 * DAY);
  // average profit per item: all sales ever, but only those whose cost is known (profit_cents is null otherwise)
  const p = (await tx`select count(profit_cents)::int as n, coalesce(sum(profit_cents),0)::bigint as total, count(*) filter (where profit_cents is null)::int as excluded from v_sale_profit`)[0];
  // days to sell: from the day it arrived (or was first recorded) to the day it sold; sales later returned and restocked don't count
  const d = (await tx`
    select count(*)::int as n, avg(greatest(0, extract(epoch from (s.sold_at - coalesce(i.received_at, i.created_at))) / 86400.0))::float8 as days
    from v_sale_profit s join items i on i.id = s.item_id where not s.restocked`)[0];
  const t = (await tx`
    select coalesce(sum(cogs_cents) filter (where cogs_known),0)::bigint as cogs, count(*)::int as n, count(*) filter (where not cogs_known)::int as unknown,
           count(*) filter (where exists (select 1 from refunds r where r.sale_id = s.sale_id and r.item_returned))::int as returned
    from v_sale_profit s where s.sold_at >= ${d90} and s.sold_at <= ${now}`)[0];
  const inv = (await tx`
    select coalesce(sum(c.cost_cents),0)::bigint as known, count(*)::int as n, count(*) filter (where c.cost_cents is null)::int as unknown
    from items i join item_costs c on c.item_id = i.id where i.status in ${tx(ON_HAND)}`)[0];
  const st = (await tx`select count(*)::int as n from v_sale_profit s where s.sold_at >= ${d30} and s.sold_at <= ${now} and not s.restocked`)[0];

  const cogs = Number(t.cogs), known = Number(inv.known);
  let reason: string | null = null;
  if (t.n === 0 || cogs === 0) reason = "No sales with a known cost in the last 90 days.";
  else if (known === 0) reason = "No inventory with a known cost right now.";
  else if (t.unknown * 2 > t.n) reason = "Most recent sales have no known cost yet.";
  else if (inv.unknown * 2 > inv.n) reason = "Most items on hand have no known cost yet.";
  const avail = inv.n + st.n;
  return {
    avgProfit: { cents: p.n > 0 ? Math.round(Number(p.total) / p.n) : null, sales: p.n, excludedUnknownCost: p.excluded },
    avgDaysToSell: { days: d.n > 0 && d.days !== null ? oneDecimal(Number(d.days)) : null, sales: d.n },
    turnover: { perYear: reason ? null : oneDecimal((cogs * 365) / 90 / known), reason, cogs90Cents: cogs, inventoryCostCents: known },
    sellThrough: { bp: avail > 0 ? Math.round((st.n * 10000) / avail) : null, sold30: st.n, onHand: inv.n },
    returnRate: { bp: t.n > 0 ? Math.round((t.returned * 10000) / t.n) : null, returned: t.returned, sales: t.n },
  };
}

// ---------- trends ----------

export type WeekPoint = { start: string; revenueCents: number; profitCents: number; sales: number; unknownCostSales: number; added: number; sold: number };

/** The instant a business day (YYYY-MM-DD) begins in a time zone. */
export function dayStart(day: string, zone: string = appTz()): Date {
  const [y, m, d] = day.split("-").map(Number);
  return reports.tzDayStart(y, m - 1, d, zone);
}
/** Monday 00:00 in the business time zone of the week containing d. Wherever the server runs, the week is the owner's week. */
export function weekStart(d: Date, zone: string = appTz()): Date {
  return dayStart(weekKey(localDay(d, zone)), zone);
}
/** The last `weeks` Monday-to-Monday weeks in the business time zone, oldest first, ending with the current one. */
export function weekRanges(now: Date, weeks: number, zone: string = appTz()): { start: string; from: Date; to: Date }[] {
  const last = weekKey(localDay(now, zone));
  return Array.from({ length: weeks }, (_, k) => {
    const start = addDays(last, -7 * (weeks - 1 - k));
    return { start, from: dayStart(start, zone), to: dayStart(addDays(start, 7), zone) };
  });
}

/**
 * One row per week, oldest first, ending with the current week. Weeks start on Monday in the business time zone.
 * Profit per week is the same thing reports.summary calls contributionCents for that week:
 * revenue - known cost - fees - seller-paid shipping (before business expenses). A test holds the two equal.
 */
export async function weeklyTrend(tx: Tx, now = new Date(), weeks = 12, withMoney = true): Promise<WeekPoint[]> {
  const ranges = weekRanges(now, Math.min(Math.max(weeks, 1), 104), await businessTz(tx));
  const iso = (a: Date[]) => a.map((x) => x.toISOString());
  const w = tx`unnest(${iso(ranges.map((r) => r.from))}::timestamptz[], ${iso(ranges.map((r) => r.to))}::timestamptz[]) with ordinality as w(s, e, i)`;
  const money = withMoney ? await tx`
    select w.i::int as i, count(p.sale_id)::int as n, coalesce(sum(p.net_revenue_cents),0)::bigint as revenue,
           coalesce(sum(p.net_revenue_cents - p.fees_cents - p.shipping_cost_cents - coalesce(p.cogs_cents,0)),0)::bigint as profit,
           count(p.sale_id) filter (where not p.cogs_known)::int as unknown
    from ${w} left join v_sale_profit p on p.sold_at >= w.s and p.sold_at < w.e group by w.i` : [];
  const units = await tx`
    select w.i::int as i,
      (select count(*)::int from items i where i.status not in ('reserved_label','removed') and coalesce(i.received_at, i.created_at) >= w.s and coalesce(i.received_at, i.created_at) < w.e) as added,
      (select count(*)::int from items i where i.status in ('sold','shipped') and i.sold_at >= w.s and i.sold_at < w.e) as sold
    from ${w}`;
  return ranges.map((r, k) => {
    const m = money.find((x) => x.i === k + 1), u = units.find((x) => x.i === k + 1);
    return { start: r.start, revenueCents: Number(m?.revenue ?? 0), profitCents: Number(m?.profit ?? 0), sales: m?.n ?? 0, unknownCostSales: m?.unknown ?? 0, added: u?.added ?? 0, sold: u?.sold ?? 0 };
  });
}

// ---------- breakdowns ----------

export type BreakdownRow = { label: string; sales: number; revenueCents: number; profitCents: number; unknownCostSales: number };
export type BreakdownKey = "channel" | "supplier" | "brand" | "category" | "show";
export type Breakdowns = Record<BreakdownKey, BreakdownRow[]> & {
  /** how many groups exist in all for each breakdown, so a short list is always shown as "top 5 of 23" and never mistaken for everything */
  groups: Record<BreakdownKey, number>;
  /** all sales ever (the base every breakdown is a slice of), and how many of them have no known cost */
  allSales: number; allUnknownCostSales: number;
};

/**
 * All-time sales grouped five ways, top `top` of each by profit, with the number of groups each list was cut from.
 * Profit uses the same per-sale parts as reports.summary's contribution.
 */
export async function breakdowns(tx: Tx, top = 5): Promise<Breakdowns> {
  const cols = tx`count(*)::int as sales, coalesce(sum(p.net_revenue_cents),0)::bigint as revenue,
                  coalesce(sum(p.net_revenue_cents - p.fees_cents - p.shipping_cost_cents - coalesce(p.cogs_cents,0)),0)::bigint as profit,
                  count(*) filter (where not p.cogs_known)::int as unknown`;
  const tail = tx`group by 1 order by profit desc, revenue desc limit ${top}`;
  const [channel, supplier, brand, category, show] = [
    await tx`select coalesce(c.name, 'Not recorded') as label, ${cols} from v_sale_profit p left join channels c on c.id = p.channel_id ${tail}`,
    await tx`select coalesce(su.name, 'No supplier recorded') as label, ${cols} from v_sale_profit p join items i on i.id = p.item_id
             left join purchase_lots l on l.id = i.lot_id left join suppliers su on su.id = l.supplier_id ${tail}`,
    await tx`select coalesce(nullif(pr.brand,''), 'No brand recorded') as label, ${cols} from v_sale_profit p join items i on i.id = p.item_id left join products pr on pr.id = i.product_id ${tail}`,
    await tx`select coalesce(nullif(pr.category,''), 'No category recorded') as label, ${cols} from v_sale_profit p join items i on i.id = p.item_id left join products pr on pr.id = i.product_id ${tail}`,
    await tx`select sh.title as label, ${cols} from v_sale_profit p join shows sh on sh.id = p.show_id ${tail}`,
  ];
  const map = (rows: Record<string, unknown>[]): BreakdownRow[] => rows.map((r) => ({ label: String(r.label), sales: Number(r.sales), revenueCents: Number(r.revenue), profitCents: Number(r.profit), unknownCostSales: Number(r.unknown) }));
  const g = (await tx`
    select (select count(distinct coalesce(p.channel_id::text, '')) from v_sale_profit p)::int as channel,
           (select count(distinct coalesce(l.supplier_id::text, '')) from v_sale_profit p join items i on i.id = p.item_id left join purchase_lots l on l.id = i.lot_id)::int as supplier,
           (select count(distinct coalesce(nullif(pr.brand,''), '')) from v_sale_profit p join items i on i.id = p.item_id left join products pr on pr.id = i.product_id)::int as brand,
           (select count(distinct coalesce(nullif(pr.category,''), '')) from v_sale_profit p join items i on i.id = p.item_id left join products pr on pr.id = i.product_id)::int as category,
           (select count(distinct sh.title) from v_sale_profit p join shows sh on sh.id = p.show_id)::int as show,
           (select count(*) from v_sale_profit)::int as all_sales, (select count(*) from v_sale_profit where not cogs_known)::int as all_unknown`)[0];
  return { channel: map(channel), supplier: map(supplier), brand: map(brand), category: map(category), show: map(show),
    groups: { channel: g.channel, supplier: g.supplier, brand: g.brand, category: g.category, show: g.show }, allSales: g.all_sales, allUnknownCostSales: g.all_unknown };
}

// ---------- the money tiles ----------

export type MoneyTiles = {
  today: reports.Summary; week: reports.Summary; month: reports.Summary;
  /** null = nothing has been entered yet, so the honest answer is "Unknown", not $0 */
  cash: { netCents: number | null; purchasesUnknown: number; undatedPurchases: number; entries: number };
  receivables: { cents: number | null; marketplaces: number };
  /** `count` is how many purchases are dated this month: with none, the screen says so instead of showing $0.00 */
  monthPurchases: { cents: number; unknown: number; count: number };
  /** this month's cash movement from records: payouts - purchases - expenses + owner money. `entries` is how many records are dated this month. */
  monthCash: { netCents: number; payoutsCents: number; expensesCents: number; ownerNetCents: number; purchasesUnknown: number; entries: number };
  /** unmatched bank lines (kept under its old name) */
  unreconciled: number;
  /** everything still waiting to be reconciled: unmatched bank lines, plus transactions in the review list when that list exists (null = it doesn't) */
  reconciliation: ReconciliationOpen;
  provisional: boolean; provisionalReasons: string[];
};

export type ReconciliationOpen = { bankLines: number; exceptions: number; total: number };
/**
 * Outstanding reconciliation work: bank lines matched to nothing, plus open rows on the review list (finance_exceptions).
 * Both tables are financial: under row level security a floor account counts zero.
 */
export async function reconciliationOpen(tx: Tx): Promise<ReconciliationOpen> {
  const bankLines = (await tx`select count(*)::int as n from bank_transactions where matched_kind is null`)[0].n as number;
  const exceptions = (await tx`select count(*)::int as n from finance_exceptions where status = 'open'`)[0].n as number;
  return { bankLines, exceptions, total: bankLines + exceptions };
}

export async function moneyTiles(tx: Tx, now = new Date()): Promise<MoneyTiles> {
  const today = await reports.summary(tx, reports.periodFor("today", now));
  const week = await reports.summary(tx, reports.periodFor("week", now));
  const month = await reports.summary(tx, reports.periodFor("month", now));
  const cashAll = await reports.cashSummary(tx, reports.periodFor("all", now));
  const monthCash = await reports.cashSummary(tx, reports.periodFor("month", now));
  const n = (await tx`
    select (select count(*) from payouts)::int + (select count(*) from expenses)::int + (select count(*) from owner_equity)::int
           + (select count(*) from purchase_lots where purchase_date is not null)::int as entries,
           (select count(*) from purchase_lots where purchase_date is null)::int as undated`)[0];
  const recon = await reconciliationOpen(tx);
  // how many records are dated inside this business month (so an empty month reads "nothing recorded", never $0.00)
  const mp = reports.periodFor("month", now);
  const mEntries = (await tx`
    select ((select count(*) from payouts where paid_on >= (${new Date(mp.from)} at time zone ${appTz()})::date and paid_on < (${new Date(mp.to)} at time zone ${appTz()})::date)
          + (select count(*) from expenses where spent_on >= (${new Date(mp.from)} at time zone ${appTz()})::date and spent_on < (${new Date(mp.to)} at time zone ${appTz()})::date)
          + (select count(*) from owner_equity where happened_on >= (${new Date(mp.from)} at time zone ${appTz()})::date and happened_on < (${new Date(mp.to)} at time zone ${appTz()})::date)
          + (select count(*) from purchase_lots where purchase_date >= (${new Date(mp.from)} at time zone ${appTz()})::date and purchase_date < (${new Date(mp.to)} at time zone ${appTz()})::date))::int as n`)[0].n as number;
  const mPurchases = (await tx`select count(*)::int as n from purchase_lots where purchase_date >= (${new Date(mp.from)} at time zone ${appTz()})::date and purchase_date < (${new Date(mp.to)} at time zone ${appTz()})::date`)[0].n as number;
  const rec = await reports.receivables(tx);
  const owed = rec.filter((r) => Number(r.outstanding) > 0);
  // the banner on Home speaks for the month, the widest period shown in the tiles
  const reasons = [...month.provisionalReasons];
  if (cashAll.purchasesUnknown > 0) reasons.push(`${cashAll.purchasesUnknown} ${cashAll.purchasesUnknown === 1 ? "purchase has" : "purchases have"} no known total, so cash is overstated`);
  return {
    today, week, month,
    cash: { netCents: n.entries > 0 ? cashAll.netCashCents : null, purchasesUnknown: cashAll.purchasesUnknown, undatedPurchases: n.undated, entries: n.entries },
    receivables: { cents: rec.length ? owed.reduce((s, r) => s + Number(r.outstanding), 0) : null, marketplaces: owed.length },
    monthPurchases: { cents: monthCash.purchasesCents, unknown: monthCash.purchasesUnknown, count: mPurchases },
    monthCash: { netCents: monthCash.netCashCents, payoutsCents: monthCash.payoutsCents, expensesCents: monthCash.expensesCents, ownerNetCents: monthCash.ownerNetCents, purchasesUnknown: monthCash.purchasesUnknown, entries: mEntries },
    unreconciled: recon.bankLines, reconciliation: recon,
    provisional: reasons.length > 0, provisionalReasons: reasons,
  };
}

// ---------- where is my inventory? ----------

export type WhereCounts = {
  /** ours and not spoken for (in stock, being prepped, listed, returned), split by where it physically is; the three add up to `free` */
  onShelves: number; noShelf: number; atStations: number;
  stations: { photography: number; processing: number; fulfillment: number; other: number };
  free: number;
  /** sold, still here, waiting to be picked, packed and shipped */
  soldWaiting: number;
  onHold: number; missing: number;
  /** null when this database has no "damaged" status yet, so the row is left out rather than shown as zero */
  damaged: number | null;
  /** every piece accounted for above: free + soldWaiting + onHold + missing + (damaged or 0) */
  total: number;
};

/**
 * Every piece that is physically ours or should be, counted once, in the place it belongs to. No money.
 * Each count opens exactly the same set in Inventory (see WHERE_LINKS): the filters there use these same rules.
 */
export async function whereIsInventory(tx: Tx): Promise<WhereCounts> {
  const free = ["in_stock", "processing", "listed", "returned"];
  const r = (await tx`
    select count(*) filter (where i.status in ${tx(free)} and l.id is not null and l.kind <> 'station')::int as shelves,
           count(*) filter (where i.status in ${tx(free)} and i.location_id is null)::int as noshelf,
           count(*) filter (where i.status in ${tx(free)} and l.kind = 'station')::int as stations,
           count(*) filter (where i.status in ${tx(free)} and l.kind = 'station' and l.station_type = 'photography')::int as st_photo,
           count(*) filter (where i.status in ${tx(free)} and l.kind = 'station' and l.station_type = 'processing')::int as st_proc,
           count(*) filter (where i.status in ${tx(free)} and l.kind = 'station' and l.station_type = 'fulfillment')::int as st_ful,
           count(*) filter (where i.status in ${tx(free)})::int as free,
           count(*) filter (where i.status = 'sold')::int as sold,
           count(*) filter (where i.status = 'reserved')::int as hold,
           count(*) filter (where i.status = 'missing')::int as missing,
           count(*) filter (where i.status = 'damaged')::int as damaged,
           (select coalesce(bool_or(pg_get_constraintdef(c.oid) like '%''damaged''%'), false) from pg_constraint c
             where c.conrelid = 'public.items'::regclass and c.contype = 'c') as has_damaged
    from items i left join locations l on l.id = i.location_id
    where i.status in ('in_stock','processing','listed','returned','reserved','sold','missing','damaged')`)[0];
  const damaged = r.has_damaged || r.damaged > 0 ? (r.damaged as number) : null;
  return {
    onShelves: r.shelves, noShelf: r.noshelf, atStations: r.stations,
    stations: { photography: r.st_photo, processing: r.st_proc, fulfillment: r.st_ful, other: r.stations - r.st_photo - r.st_proc - r.st_ful },
    free: r.free, soldWaiting: r.sold, onHold: r.hold, missing: r.missing, damaged,
    total: r.free + r.sold + r.hold + r.missing + (damaged ?? 0),
  };
}
export type ToFetch = { item_code: string; display_name: string; location_code: string | null; sold_at: Date | null };
/** The first few sold pieces still waiting to ship, oldest sale first, with their bins: so the bin is on Home itself. No money. */
export async function soldToFetch(tx: Tx, limit = 3): Promise<ToFetch[]> {
  return [...(await tx<ToFetch[]>`
    select i.item_code, coalesce(p.name, i.quick_name, 'Unidentified item') as display_name, l.code as location_code, i.sold_at
    from items i left join products p on p.id = i.product_id left join locations l on l.id = i.location_id
    where i.status = 'sold' order by i.sold_at nulls last, i.item_seq limit ${Math.min(Math.max(limit, 1), 20)}`)];
}
/** The Inventory link for each count above. Opening one lists exactly the pieces that were counted. */
export const WHERE_LINKS = {
  onShelves: "/inventory?place=shelf", noShelf: "/inventory?place=noshelf", atStations: "/inventory?place=station",
  soldWaiting: "/inventory?status=waiting", onHold: "/inventory?status=hold", missing: "/inventory?status=missing", damaged: "/inventory?status=damaged",
} as const;

// ---------- the metrics list: every number with how far it can be trusted ----------

export type MetricStatus = "verified" | "estimated" | "incomplete";
export type MetricValue =
  | { kind: "money"; amount: number | null }
  | { kind: "count"; n: number | null }
  | { kind: "percent"; bp: number | null }
  | { kind: "text"; text: string };
export type Metric = {
  key: string; label: string; value: MetricValue;
  /** a short plain note beside the number (what it covers) */
  note?: string;
  /** verified: every record behind it is known. estimated: some inputs are estimates. incomplete: something is missing; `reason` says what. */
  status: MetricStatus;
  /** always set unless status is verified */
  reason: string | null;
  href?: string;
};
const st = (status: MetricStatus, reason: string | null = null) => ({ status, reason: status === "verified" ? null : reason });

/** The completeness reports.summary worked out for its own figures. */
export function summaryCompleteness(s: reports.Summary): { status: MetricStatus; reasons: string[] } {
  return { status: s.completeness.status, reasons: s.completeness.reasons };
}
const sentence = (reasons: string[], fallback: string) => (reasons.length ? reasons.map((r) => r.charAt(0).toUpperCase() + r.slice(1)).join(". ") + "." : fallback);
const n = (x: number) => x.toLocaleString("en-US");

/** Metrics every role may see: counts and shelves only. */
export function unitMetrics(a: { counts: UnitCounts; aging: BucketSummary[]; storage: StorageUse; undatedOnHand: number }): Metric[] {
  const { counts: c, storage: s } = a;
  const oldest = [...a.aging].reverse().find((b) => b.count > 0);
  return [
    { key: "units", label: "Total pieces on hand", value: { kind: "count", n: c.units }, href: "/inventory", ...st("verified") },
    { key: "listed", label: "Listed", value: { kind: "count", n: c.listed }, note: `${n(c.unlisted)} not listed yet`, href: "/inventory?status=listed", ...st("verified") },
    { key: "aging", label: "Here longest", value: { kind: "text", text: oldest ? `${n(oldest.count)} ${oldest.label.toLowerCase()}` : "Nothing on hand" }, href: "/aging",
      ...(a.undatedOnHand > 0 ? st("estimated", `${n(a.undatedOnHand)} ${a.undatedOnHand === 1 ? "piece has" : "pieces have"} no arrival date, so age is counted from the day it was entered.`) : st("verified")) },
    { key: "storage", label: "Shelf space in use", value: s.capacity === null ? { kind: "text", text: "Unknown" } : { kind: "text", text: `${n(s.used)} of ${n(s.capacity)}` }, href: "/locations",
      ...(s.capacity === null ? st("incomplete", "No shelf or bin has a capacity set yet.")
        : s.shelvedElsewhere > 0 ? st("estimated", `${n(s.shelvedElsewhere)} ${s.shelvedElsewhere === 1 ? "piece sits" : "pieces sit"} on shelves with no capacity set, so they aren't in this number.`) : st("verified")) },
  ];
}

/** The money metrics. Only ever built for people cleared for financials. Exact definitions: docs/_notes/w2-ops.md. */
export function moneyMetrics(a: { counts: UnitCounts; money: NonNullable<HomeData["money"]> }): Metric[] {
  const { tiles: t, performance: p, breakdowns: b, inventory: inv } = a.money;
  const month = summaryCompleteness(t.month);
  const cash = t.cash;
  const cashFlow = t.monthCash;
  const cashStatus = cash.netCents === null ? st("incomplete", "Nothing has been entered yet: no payouts, purchases with a date, expenses or owner money.")
    : cash.purchasesUnknown > 0 ? st("incomplete", `${n(cash.purchasesUnknown)} ${cash.purchasesUnknown === 1 ? "purchase has" : "purchases have"} no known total, so this is overstated.`)
    : cash.undatedPurchases > 0 ? st("incomplete", `${n(cash.undatedPurchases)} ${cash.undatedPurchases === 1 ? "purchase has" : "purchases have"} no date and aren't counted.`)
    : t.reconciliation.total > 0 ? st("estimated", `${n(t.reconciliation.total)} bank ${t.reconciliation.total === 1 ? "line or transaction is" : "lines or transactions are"} still waiting to be matched or reviewed.`)
    : st("verified");
  // gross profit depends on sales and cost only, so fee estimates don't touch it
  const grossReasons = month.reasons.filter((r) => /cost|matched/i.test(r));
  const grossStatus: MetricStatus = t.month.unknownCostSales > 0 ? "incomplete" : t.month.estimatedCostSales > 0 ? "estimated" : "verified";
  const openExc = t.month.openExceptions;
  const top = (rows: BreakdownRow[], total: number, empty: string): { text: string; note?: string } =>
    rows.length ? { text: rows[0].label, note: `best of ${n(total)} by profit, all time · ${n(rows[0].sales)} sold` } : { text: empty };
  const ch = top(b.channel, b.groups.channel, "No sales yet"), su = top(b.supplier, b.groups.supplier, "No sales yet");
  const unknownAll = b.allUnknownCostSales;
  const noSupplier = b.supplier.find((r) => r.label === "No supplier recorded");
  return [
    { key: "cash", label: "Cash available", value: { kind: "money", amount: cash.netCents }, note: "from what's been entered; not your bank balance", href: "/money", ...cashStatus },
    { key: "investment", label: "Inventory investment", value: { kind: "money", amount: inv.costKnownCents > 0 || inv.unitsCostUnknown === 0 ? inv.costKnownCents : null }, href: "/purchases/costs",
      ...(inv.unitsCostUnknown > 0 ? st("incomplete", `${n(inv.unitsCostUnknown)} of ${n(a.counts.units)} pieces on hand have no cost yet, so the real figure is higher.`)
        : inv.unitsCostEstimated > 0 ? st("estimated", `${n(inv.unitsCostEstimated)} ${inv.unitsCostEstimated === 1 ? "piece uses" : "pieces use"} a best-guess cost.`) : st("verified")) },
    { key: "sales", label: "Sales this month", value: { kind: "money", amount: t.month.revenueCents }, note: `${n(t.month.salesCount)} sold`, href: "/sales",
      ...(openExc > 0 ? st("incomplete", `${n(openExc)} ${openExc === 1 ? "transaction is" : "transactions are"} waiting in the review list and not counted yet.`) : st("verified")) },
    { key: "gross_profit", label: "Gross profit this month", value: { kind: "money", amount: t.month.salesCount ? t.month.grossProfitCents : null }, note: "sales minus what the sold pieces cost", href: "/money/reports",
      ...(t.month.salesCount === 0 ? st("incomplete", "No sales recorded this month yet.") : st(grossStatus, sentence(grossReasons, "Some costs are estimates."))) },
    { key: "operating_profit", label: "Operating profit this month", value: { kind: "money", amount: t.month.salesCount || t.month.expensesCents ? t.month.operatingProfitCents : null }, note: "after fees, shipping and business expenses", href: "/money/reports",
      ...(t.month.salesCount === 0 && !t.month.expensesCents ? st("incomplete", "Nothing recorded this month yet.") : st(month.status, sentence(month.reasons, "Some figures are estimates."))) },
    { key: "cash_flow", label: "Cash flow this month", value: { kind: "money", amount: cashFlow.entries > 0 ? cashFlow.netCents : null }, note: "payouts in, minus purchases and expenses, plus or minus your own money", href: "/money",
      ...(cashFlow.entries === 0 ? st("incomplete", "No payouts, purchases, expenses or owner money are dated this month yet.")
        : cashFlow.purchasesUnknown > 0 ? st("incomplete", `${n(cashFlow.purchasesUnknown)} of this month's purchases ${cashFlow.purchasesUnknown === 1 ? "has" : "have"} no known total.`)
        : cash.undatedPurchases > 0 ? st("estimated", `${n(cash.undatedPurchases)} ${cash.undatedPurchases === 1 ? "purchase has" : "purchases have"} no date, so it can't be placed in a month.`) : st("verified")) },
    { key: "sell_through", label: "Sell-through, last 30 days", value: { kind: "percent", bp: p.sellThrough.bp }, note: `${n(p.sellThrough.sold30)} sold of ${n(p.sellThrough.onHand + p.sellThrough.sold30)} available`,
      ...(p.sellThrough.bp === null ? st("incomplete", "Nothing has been on hand or sold in the last 30 days.") : st("verified")) },
    { key: "marketplace", label: "Best place to sell", value: { kind: "text", text: ch.text }, note: ch.note, href: "/money/reports",
      ...(b.allSales === 0 ? st("incomplete", "No sales recorded yet.") : unknownAll > 0 ? st("incomplete", `${n(unknownAll)} of ${n(b.allSales)} sales have no known cost, so the ranking by profit can change.`) : st("verified")) },
    { key: "supplier", label: "Best supplier", value: { kind: "text", text: su.text }, note: su.note, href: "/money/reports",
      ...(b.allSales === 0 ? st("incomplete", "No sales recorded yet.") : unknownAll > 0 ? st("incomplete", `${n(unknownAll)} of ${n(b.allSales)} sales have no known cost, so the ranking by profit can change.`)
        : noSupplier ? st("estimated", `${n(noSupplier.sales)} ${noSupplier.sales === 1 ? "sale has" : "sales have"} no supplier recorded.`) : st("verified")) },
    { key: "missing_costs", label: "Missing costs", value: { kind: "count", n: inv.unitsCostUnknown }, note: inv.unitsCostUnknown ? "pieces on hand with no cost yet" : "every piece on hand has a cost", href: "/purchases/costs", ...st("verified") },
    { key: "reconciliation", label: "Waiting to be reconciled", value: { kind: "count", n: t.reconciliation.total },
      note: `${n(t.reconciliation.bankLines)} bank lines not matched · ${n(t.reconciliation.exceptions)} transactions to review`, href: t.reconciliation.bankLines === 0 && t.reconciliation.exceptions > 0 ? "/money/exceptions" : "/money/bank",
      ...st("verified") },
  ];
}

// ---------- first run ----------

export type FirstRun = { href: string; source: "welcome" | "recovery" };
/**
 * Where an empty studio should send the owner: the guided first-run setup (/welcome) while intake.firstRunState says it is
 * the owner's first run, otherwise Get Organized.
 */
export async function firstRun(tx: Tx): Promise<FirstRun> {
  // isFirstRun is true only for the owner of a studio with no items and no shelves who hasn't said "not now"
  return (await firstRunState(tx)).isFirstRun ? { href: "/welcome", source: "welcome" } : { href: "/recovery", source: "recovery" };
}

// ---------- everything Home needs ----------

export type UnitCounts = { units: number; listed: number; unlisted: number; soldAllTime: number; noLocation: number; noPhotos: number; missing: number };
export type HomeData = {
  counts: UnitCounts; storage: StorageUse; aging: BucketSummary[]; brandNew: boolean;
  /** question 2: where every piece is, and the first few sold pieces to go and get */
  where: WhereCounts; toFetch: ToFetch[];
  /** question 5: the to-do pile today against 7 and 30 days ago */
  backlog: BacklogTrend;
  /** every number with its completeness status; floor roles get the unit metrics only */
  metrics: Metric[];
  /** present only for people cleared for financials */
  money?: {
    tiles: MoneyTiles; performance: Performance; trend: WeekPoint[]; breakdowns: Breakdowns;
    inventory: { costKnownCents: number; unitsCostUnknown: number; unitsCostEstimated: number; resaleEstimateCents: number | null; unitsWithPrice: number };
  };
};

/**
 * Floor roles get unit counts, shelves, age ranges and the backlog only: no financial table or view is touched for them
 * (inventorySnapshot with withCosts=false, no reports.summary, no v_sale_profit, no item_costs).
 * Every "today", week and month here is the owner's calendar day in the business time zone, read from the database first.
 */
export async function homeData(tx: Tx, a: { canFin: boolean; now?: Date; fmtDay?: (day: string) => string }): Promise<HomeData> {
  const now = a.now ?? new Date();
  setTz(await businessTz(tx)); // reports.periodFor reads the app-wide zone; make sure it is the owner's before any period is built
  const snap = await reports.inventorySnapshot(tx, a.canFin);
  const backlog = await backlogTrend(tx, { canFin: a.canFin, now, fmtDay: a.fmtDay });
  // "need photos" on Home is the same rule the work queue and the daily snapshot use (limitation 59): not listed yet, no photo of its own,
  // and not covered by its product's shared photos. reports.inventorySnapshot counts it more simply, so that figure is not shown.
  const counts: UnitCounts = { units: snap.units, listed: snap.listed, unlisted: snap.unlisted, soldAllTime: snap.soldAllTime, noLocation: snap.noLocation, noPhotos: backlog.now.noPhotos, missing: snap.missing };
  const storage = await storageUse(tx), aging = await agingSummary(tx, a.canFin);
  const undated = (await tx`select count(*)::int as n from items where status in ${tx(ON_HAND)} and received_at is null`)[0].n as number;
  const out: HomeData = {
    counts, storage, aging, brandNew: snap.units === 0 && snap.soldAllTime === 0,
    where: await whereIsInventory(tx), toFetch: await soldToFetch(tx, 3), backlog,
    metrics: unitMetrics({ counts, aging, storage, undatedOnHand: undated }),
  };
  if (a.canFin) {
    out.money = {
      tiles: await moneyTiles(tx, now), performance: await performance(tx, now), trend: await weeklyTrend(tx, now, 12), breakdowns: await breakdowns(tx),
      inventory: { costKnownCents: snap.costKnownCents, unitsCostUnknown: snap.unitsCostUnknown, unitsCostEstimated: snap.unitsCostEstimated, resaleEstimateCents: snap.resaleEstimateCents, unitsWithPrice: snap.unitsWithPrice },
    };
    out.metrics = [...moneyMetrics({ counts, money: out.money }), ...out.metrics];
  }
  return out;
}
