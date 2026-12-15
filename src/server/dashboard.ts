// Numbers for Home. Profit itself is defined in reports.ts (summary) and the v_sale_profit view; this file only
// groups those same per-sale figures differently (by week, by brand and so on). Every formula is written out in docs/_notes/ops.md.
import type { Tx } from "@/lib/db";
import * as reports from "@/server/reports";
import { agingSummary, ON_HAND, type BucketSummary } from "@/server/aging";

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

/** Monday 00:00 (server time, the same clock reports.periodFor uses) of the week containing d. */
export function weekStart(d: Date): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}

/**
 * One row per week, oldest first, ending with the current week.
 * Profit per week is the same thing reports.summary calls contributionCents for that week:
 * revenue - known cost - fees - seller-paid shipping (before business expenses). A test holds the two equal.
 */
export async function weeklyTrend(tx: Tx, now = new Date(), weeks = 12, withMoney = true): Promise<WeekPoint[]> {
  const last = weekStart(now);
  const starts: Date[] = [], ends: Date[] = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const s = new Date(last); s.setDate(s.getDate() - 7 * i);
    const e = new Date(s); e.setDate(e.getDate() + 7);
    starts.push(s); ends.push(e);
  }
  const iso = (a: Date[]) => a.map((x) => x.toISOString());
  const w = tx`unnest(${iso(starts)}::timestamptz[], ${iso(ends)}::timestamptz[]) with ordinality as w(s, e, i)`;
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
  return starts.map((s, k) => {
    const m = money.find((r) => r.i === k + 1), u = units.find((r) => r.i === k + 1);
    return { start: `${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, "0")}-${String(s.getDate()).padStart(2, "0")}`,
      revenueCents: Number(m?.revenue ?? 0), profitCents: Number(m?.profit ?? 0), sales: m?.n ?? 0, unknownCostSales: m?.unknown ?? 0, added: u?.added ?? 0, sold: u?.sold ?? 0 };
  });
}

// ---------- breakdowns ----------

export type BreakdownRow = { label: string; sales: number; revenueCents: number; profitCents: number; unknownCostSales: number };
export type Breakdowns = { channel: BreakdownRow[]; supplier: BreakdownRow[]; brand: BreakdownRow[]; category: BreakdownRow[]; show: BreakdownRow[] };

/** All-time sales grouped five ways, top five of each by profit. Profit uses the same per-sale parts as reports.summary's contribution. */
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
  return { channel: map(channel), supplier: map(supplier), brand: map(brand), category: map(category), show: map(show) };
}

// ---------- the money tiles ----------

export type MoneyTiles = {
  today: reports.Summary; week: reports.Summary; month: reports.Summary;
  /** null = nothing has been entered yet, so the honest answer is "Unknown", not $0 */
  cash: { netCents: number | null; purchasesUnknown: number; undatedPurchases: number; entries: number };
  receivables: { cents: number | null; marketplaces: number };
  monthPurchases: { cents: number; unknown: number };
  unreconciled: number;
  provisional: boolean; provisionalReasons: string[];
};

export async function moneyTiles(tx: Tx, now = new Date()): Promise<MoneyTiles> {
  const today = await reports.summary(tx, reports.periodFor("today", now));
  const week = await reports.summary(tx, reports.periodFor("week", now));
  const month = await reports.summary(tx, reports.periodFor("month", now));
  const cashAll = await reports.cashSummary(tx, reports.periodFor("all", now));
  const monthCash = await reports.cashSummary(tx, reports.periodFor("month", now));
  const n = (await tx`
    select (select count(*) from payouts)::int + (select count(*) from expenses)::int + (select count(*) from owner_equity)::int
           + (select count(*) from purchase_lots where purchase_date is not null)::int as entries,
           (select count(*) from purchase_lots where purchase_date is null)::int as undated,
           (select count(*) from bank_transactions where matched_kind is null)::int as unreconciled`)[0];
  const rec = await reports.receivables(tx);
  const owed = rec.filter((r) => Number(r.outstanding) > 0);
  // the banner on Home speaks for the month, the widest period shown in the tiles
  const reasons = [...month.provisionalReasons];
  if (cashAll.purchasesUnknown > 0) reasons.push(`${cashAll.purchasesUnknown} ${cashAll.purchasesUnknown === 1 ? "purchase has" : "purchases have"} no known total, so cash is overstated`);
  return {
    today, week, month,
    cash: { netCents: n.entries > 0 ? cashAll.netCashCents : null, purchasesUnknown: cashAll.purchasesUnknown, undatedPurchases: n.undated, entries: n.entries },
    receivables: { cents: rec.length ? owed.reduce((s, r) => s + Number(r.outstanding), 0) : null, marketplaces: owed.length },
    monthPurchases: { cents: monthCash.purchasesCents, unknown: monthCash.purchasesUnknown },
    unreconciled: n.unreconciled,
    provisional: reasons.length > 0, provisionalReasons: reasons,
  };
}

// ---------- everything Home needs ----------

export type UnitCounts = { units: number; listed: number; unlisted: number; soldAllTime: number; noLocation: number; noPhotos: number; missing: number };
export type HomeData = {
  counts: UnitCounts; storage: StorageUse; aging: BucketSummary[]; brandNew: boolean;
  /** present only for people cleared for financials */
  money?: {
    tiles: MoneyTiles; performance: Performance; trend: WeekPoint[]; breakdowns: Breakdowns;
    inventory: { costKnownCents: number; unitsCostUnknown: number; unitsCostEstimated: number; resaleEstimateCents: number | null; unitsWithPrice: number };
  };
};

/**
 * Floor roles get unit counts, shelves and age ranges only: no financial table or view is touched for them
 * (inventorySnapshot with withCosts=false, no reports.summary, no v_sale_profit, no item_costs).
 */
export async function homeData(tx: Tx, a: { canFin: boolean; now?: Date }): Promise<HomeData> {
  const now = a.now ?? new Date();
  const snap = await reports.inventorySnapshot(tx, a.canFin);
  const counts: UnitCounts = { units: snap.units, listed: snap.listed, unlisted: snap.unlisted, soldAllTime: snap.soldAllTime, noLocation: snap.noLocation, noPhotos: snap.noPhotos, missing: snap.missing };
  const out: HomeData = { counts, storage: await storageUse(tx), aging: await agingSummary(tx, a.canFin), brandNew: snap.units === 0 && snap.soldAllTime === 0 };
  if (a.canFin) {
    out.money = {
      tiles: await moneyTiles(tx, now), performance: await performance(tx, now), trend: await weeklyTrend(tx, now, 12), breakdowns: await breakdowns(tx),
      inventory: { costKnownCents: snap.costKnownCents, unitsCostUnknown: snap.unitsCostUnknown, unitsCostEstimated: snap.unitsCostEstimated, resaleEstimateCents: snap.resaleEstimateCents, unitsWithPrice: snap.unitsWithPrice },
    };
  }
  return out;
}
