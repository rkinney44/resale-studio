// The one place profit is defined. Home, Money and exports all call these so the numbers always agree.
// These are management reports, not audited statements.
import type { Tx } from "@/lib/db";
import { tz } from "@/lib/time";

export type Period = { from: Date | string; to: Date | string }; // from inclusive, to exclusive

/** How far a profit figure can be trusted. Every profit number in the app carries one of these. */
export type Completeness = {
  /** verified: every record behind it is known and actual. estimated: some costs or fees are estimates. incomplete: something is missing, so the figure will change. */
  status: "verified" | "estimated" | "incomplete";
  reasons: string[];
};
export const COMPLETENESS_LABEL: Record<Completeness["status"], string> = { verified: "Verified", estimated: "Estimated", incomplete: "Incomplete" };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** One rule for the label, used by the summary and by every per-group breakdown. */
export function completenessOf(c: { unknownCostSales?: number; unboundSales?: number; estimatedCostSales?: number; estimatedFeeSales?: number; openExceptions?: number; writeOffsUnknown?: number; writeOffsEstimated?: number }): Completeness {
  const missing: string[] = [], est: string[] = [];
  const unbound = c.unboundSales ?? 0, unknown = Math.max(0, (c.unknownCostSales ?? 0) - unbound);
  if (unbound > 0) missing.push(`${plural(unbound, "sold unit", "sold units")} not yet matched to a physical item`);
  if (unknown > 0) missing.push(`${unknown} sold ${unknown === 1 ? "item has" : "items have"} no known cost yet, so profit is overstated`);
  if ((c.writeOffsUnknown ?? 0) > 0) missing.push(`${plural(c.writeOffsUnknown as number, "written-off item has", "written-off items have")} no known cost`);
  if ((c.openExceptions ?? 0) > 0) missing.push(`${plural(c.openExceptions as number, "transaction is", "transactions are")} waiting in the review list and not counted yet`);
  if ((c.estimatedCostSales ?? 0) > 0) est.push(`${c.estimatedCostSales} sold ${c.estimatedCostSales === 1 ? "item uses" : "items use"} an estimated cost`);
  if ((c.estimatedFeeSales ?? 0) > 0) est.push(`${c.estimatedFeeSales} ${c.estimatedFeeSales === 1 ? "sale uses" : "sales use"} estimated marketplace fees`);
  if ((c.writeOffsEstimated ?? 0) > 0) est.push(`${plural(c.writeOffsEstimated as number, "written-off item uses", "written-off items use")} an estimated cost`);
  return { status: missing.length ? "incomplete" : est.length ? "estimated" : "verified", reasons: [...missing, ...est] };
}

export type Summary = {
  salesCount: number; grossSalesCents: number; discountsCents: number; shippingChargedCents: number; refundsCents: number;
  revenueCents: number;            // gross - discounts + shipping charged - refunds + tips
  feesCents: number;               // marketplace + payment fees - fees given back on refunds - fee adjustments
  shippingCostCents: number;       // seller-paid labels + return shipping - shipping and carrier adjustments
  cogsKnownCents: number;          // cost of goods for sales whose cost is known
  unknownCostSales: number;        // sales whose item cost is unknown (includes sales not yet matched to a unit): profit can't include them honestly
  estimatedCostSales: number; estimatedFeeSales: number;
  grossProfitCents: number;        // revenue - known cost of goods (overstated if unknownCostSales > 0)
  contributionCents: number;       // gross profit - fees - seller-paid shipping + other adjustments
  expensesCents: number;
  operatingProfitCents: number;    // contribution - inventory written off (known cost) - expenses
  provisional: boolean; provisionalReasons: string[];
  // ---- added with the ledger work; nothing above was removed or renamed ----
  /** tips from buyers in the period (already inside revenueCents) */
  tipsCents: number;
  /** signed as recorded: positive lowered fees / shipping cost, negative raised them (already inside feesCents / shippingCostCents) */
  feeAdjustmentsCents: number; shippingAdjustmentsCents: number;
  /** adjustments filed as "something else": their own line, added to contribution */
  otherAdjustmentsCents: number; adjustmentsCount: number;
  /** inventory written off in the period (donated, disposed, damaged, lost): known cost, and how many have no known cost. Never zero-filled. */
  writeOffsCount: number; writeOffsKnownCents: number; writeOffsUnknownCount: number; writeOffsEstimatedCount: number;
  /** sales recorded for "one of these" whose physical unit hasn't been scanned yet: revenue is counted, cost is unknown */
  unboundSales: number;
  /** sales tax collected from buyers in the period, net of tax refunded. Not revenue. */
  salesTaxCollectedCents: number; salesTaxUnknownSales: number;
  /** open items in the review list that could change profit (bank-only items don't count) */
  openExceptions: number;
  completeness: Completeness;
};

/** Sale adjustments in a period, grouped by kind. */
async function adjustmentTotals(tx: Tx, p: Period) {
  const rows = await tx`select kind, coalesce(sum(amount_cents),0)::bigint as cents, count(*)::int as n from sale_adjustments
                        where happened_at >= ${new Date(p.from)} and happened_at < ${new Date(p.to)} group by kind`;
  const get = (k: string) => Number(rows.find((r) => r.kind === k)?.cents ?? 0);
  return { tips: get("tip"), fee: get("fee_adjustment"), shipping: get("shipping_adjustment") + get("carrier_adjustment"), other: get("other"), count: rows.reduce((s, r) => s + (r.n as number), 0) };
}
/** Open review items that could change profit. Items that only concern bank lines change cash, not profit. */
export async function openProfitExceptions(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from finance_exceptions where status = 'open' and source not in ('bank_import','bank_match')`)[0].n as number;
}

export async function summary(tx: Tx, p: Period): Promise<Summary> {
  const s = (await tx`
    select count(*)::int as n,
      coalesce(sum(gross_cents),0)::bigint as gross, coalesce(sum(discount_cents),0)::bigint as disc,
      coalesce(sum(shipping_charged_cents),0)::bigint as shipc, coalesce(sum(refunded_cents),0)::bigint as refunds,
      coalesce(sum(net_revenue_cents),0)::bigint as revenue, coalesce(sum(fees_cents),0)::bigint as fees,
      coalesce(sum(shipping_cost_cents),0)::bigint as ship, coalesce(sum(cogs_cents),0)::bigint as cogs,
      count(*) filter (where not cogs_known)::int as unknown_cost,
      count(*) filter (where needs_unit and not cogs_known)::int as unbound,
      count(*) filter (where cogs_known and cogs_status = 'estimated')::int as est_cost,
      count(*) filter (where fees_estimated)::int as est_fees,
      coalesce(sum(sales_tax_cents - sales_tax_refunded_cents),0)::bigint as tax,
      count(*) filter (where sales_tax_cents is null)::int as tax_unknown
    from v_sale_profit where sold_at >= ${new Date(p.from)} and sold_at < ${new Date(p.to)}`)[0];
  const e = (await tx`select coalesce(sum(amount_cents),0)::bigint as n from expenses where spent_on >= (${new Date(p.from)} at time zone ${tz()})::date and spent_on < (${new Date(p.to)} at time zone ${tz()})::date`)[0];
  const w = (await tx`
    select count(*)::int as n, coalesce(sum(cost_cents),0)::bigint as known, count(*) filter (where cost_cents is null)::int as unknown,
           count(*) filter (where cost_status = 'estimated')::int as est
    from write_offs where undone_at is null and happened_on >= (${new Date(p.from)} at time zone ${tz()})::date and happened_on < (${new Date(p.to)} at time zone ${tz()})::date`)[0];
  const adj = await adjustmentTotals(tx, p);
  const openExceptions = await openProfitExceptions(tx);
  const revenue = Number(s.revenue) + adj.tips, cogs = Number(s.cogs), fees = Number(s.fees) - adj.fee, ship = Number(s.ship) - adj.shipping, expenses = Number(e.n);
  const writeOffs = Number(w.known);
  const completeness = completenessOf({ unknownCostSales: s.unknown_cost, unboundSales: s.unbound, estimatedCostSales: s.est_cost, estimatedFeeSales: s.est_fees,
    openExceptions, writeOffsUnknown: w.unknown, writeOffsEstimated: w.est });
  const gross = revenue - cogs, contribution = gross - fees - ship + adj.other;
  return {
    salesCount: s.n, grossSalesCents: Number(s.gross), discountsCents: Number(s.disc), shippingChargedCents: Number(s.shipc), refundsCents: Number(s.refunds),
    revenueCents: revenue, feesCents: fees, shippingCostCents: ship, cogsKnownCents: cogs,
    unknownCostSales: s.unknown_cost, estimatedCostSales: s.est_cost, estimatedFeeSales: s.est_fees,
    grossProfitCents: gross, contributionCents: contribution, expensesCents: expenses, operatingProfitCents: contribution - writeOffs - expenses,
    provisional: completeness.status !== "verified", provisionalReasons: completeness.reasons,
    tipsCents: adj.tips, feeAdjustmentsCents: adj.fee, shippingAdjustmentsCents: adj.shipping, otherAdjustmentsCents: adj.other, adjustmentsCount: adj.count,
    writeOffsCount: w.n, writeOffsKnownCents: writeOffs, writeOffsUnknownCount: w.unknown, writeOffsEstimatedCount: w.est,
    unboundSales: s.unbound, salesTaxCollectedCents: Number(s.tax), salesTaxUnknownSales: s.tax_unknown, openExceptions, completeness,
  };
}

export type InventorySnapshot = {
  units: number; listed: number; unlisted: number; soldAllTime: number; noLocation: number; noPhotos: number; missing: number;
  costKnownCents: number; unitsCostKnown: number; unitsCostEstimated: number; unitsCostUnknown: number;
  resaleEstimateCents: number | null; unitsWithPrice: number;
  /** added: items set aside as damaged or on hold right now (damaged items are not counted in units or in cost) */
  damaged: number; onHold: number;
};

/** What is on hand right now. Needs financial access for the cost figures; pass withCosts=false for floor staff. */
export async function inventorySnapshot(tx: Tx, withCosts = true): Promise<InventorySnapshot> {
  const onHand = tx`i.status in ('in_stock','processing','listed','reserved','returned')`;
  const a = (await tx`
    select count(*) filter (where ${onHand})::int as units,
           count(*) filter (where i.status = 'listed')::int as listed,
           count(*) filter (where i.status in ('in_stock','processing','returned'))::int as unlisted,
           count(*) filter (where i.status in ('sold','shipped'))::int as sold,
           count(*) filter (where ${onHand} and i.location_id is null)::int as no_loc,
           count(*) filter (where ${onHand} and not exists (select 1 from photos ph where ph.item_id = i.id))::int as no_photos,
           count(*) filter (where i.status = 'missing')::int as missing,
           count(*) filter (where i.status = 'damaged')::int as damaged,
           count(*) filter (where i.status = 'reserved')::int as on_hold
    from items i`)[0];
  let c = { known: 0, n_known: 0, n_est: 0, n_unknown: 0 };
  let r: { est: number | null; n: number } = { est: null, n: 0 };
  if (withCosts) {
    const x = (await tx`
      select coalesce(sum(c.cost_cents),0)::bigint as known,
             count(*) filter (where c.cost_status = 'verified')::int as n_known,
             count(*) filter (where c.cost_status = 'estimated')::int as n_est,
             count(*) filter (where c.cost_status = 'unknown')::int as n_unknown
      from items i join item_costs c on c.item_id = i.id where ${onHand}`)[0];
    c = { known: Number(x.known), n_known: x.n_known, n_est: x.n_est, n_unknown: x.n_unknown };
    const y = (await tx`
      select sum(price)::bigint as est, count(price)::int as n from (
        select coalesce((select max(l.price_cents) from listings l where l.item_id = i.id and l.status in ('active','ready','draft')), p.suggested_price_cents) as price
        from items i left join products p on p.id = i.product_id where ${onHand}) q`)[0];
    r = { est: y.est === null ? null : Number(y.est), n: y.n };
  }
  return { units: a.units, listed: a.listed, unlisted: a.unlisted, soldAllTime: a.sold, noLocation: a.no_loc, noPhotos: a.no_photos, missing: a.missing,
    costKnownCents: c.known, unitsCostKnown: c.n_known, unitsCostEstimated: c.n_est, unitsCostUnknown: c.n_unknown, resaleEstimateCents: r.est, unitsWithPrice: r.n, damaged: a.damaged, onHold: a.on_hold };
}

/**
 * Cash picture from what has been recorded: payouts in, purchases and expenses out, owner money in and out.
 * netCashCents keeps its original meaning (it does not include money collected directly from buyers, because many
 * people also record that deposit as a payout). The added fields show cash receipts separately:
 * directSalesCents is money collected straight from buyers (sales with no marketplace, or the "direct" one):
 * what the buyer paid, plus sales tax collected, minus refunds, fees and shipping paid on those sales.
 */
export async function cashSummary(tx: Tx, p: Period) {
  const f = new Date(p.from), t = new Date(p.to);
  const q = (await tx`
    select (select coalesce(sum(amount_cents),0) from payouts where paid_on >= (${f} at time zone ${tz()})::date and paid_on < (${t} at time zone ${tz()})::date)::bigint as payouts,
           (select coalesce(sum(total_landed_cents),0) from purchase_lots where purchase_date >= (${f} at time zone ${tz()})::date and purchase_date < (${t} at time zone ${tz()})::date)::bigint as purchases,
           (select count(*) from purchase_lots where purchase_date >= (${f} at time zone ${tz()})::date and purchase_date < (${t} at time zone ${tz()})::date and total_landed_cents is null)::int as purchases_unknown,
           (select coalesce(sum(amount_cents),0) from expenses where spent_on >= (${f} at time zone ${tz()})::date and spent_on < (${t} at time zone ${tz()})::date)::bigint as expenses,
           (select coalesce(sum(case kind when 'contribution' then amount_cents else -amount_cents end),0) from owner_equity where happened_on >= (${f} at time zone ${tz()})::date and happened_on < (${t} at time zone ${tz()})::date)::bigint as owner_net,
           (select coalesce(sum(amount_cents) filter (where kind = 'contribution'),0) from owner_equity where happened_on >= (${f} at time zone ${tz()})::date and happened_on < (${t} at time zone ${tz()})::date)::bigint as owner_in,
           (select coalesce(sum(amount_cents),0) from sales_tax_remittances where paid_on >= (${f} at time zone ${tz()})::date and paid_on < (${t} at time zone ${tz()})::date)::bigint as tax_remitted,
           (select coalesce(sum(v.net_revenue_cents - v.fees_cents - v.shipping_cost_cents + coalesce(v.sales_tax_cents - v.sales_tax_refunded_cents, 0)),0)
              from v_sale_profit v left join channels c on c.id = v.channel_id
             where v.sold_at >= ${f} and v.sold_at < ${t} and (v.channel_id is null or c.key = 'direct'))::bigint as direct_sales`)[0];
  const payouts = Number(q.payouts), purchases = Number(q.purchases), expenses = Number(q.expenses), ownerNet = Number(q.owner_net);
  const direct = Number(q.direct_sales), taxRemitted = Number(q.tax_remitted);
  return { payoutsCents: payouts, purchasesCents: purchases, purchasesUnknown: q.purchases_unknown as number, expensesCents: expenses, ownerNetCents: ownerNet, netCashCents: payouts - purchases - expenses + ownerNet,
    directSalesCents: direct, ownerInCents: Number(q.owner_in), salesTaxRemittedCents: taxRemitted, cashReceiptsCents: payouts + direct,
    netCashWithDirectCents: payouts + direct - purchases - expenses - taxRemitted + ownerNet };
}

/** Money marketplaces still owe: sales net of fees that no recorded payout has covered yet. An estimate by nature. */
export async function receivables(tx: Tx) {
  return tx<{ channel_id: string | null; name: string | null; earned: number; paid: number; outstanding: number }[]>`
    select c.id as channel_id, c.name,
      (coalesce(e.earned,0) + coalesce(a.adj,0))::bigint as earned, coalesce(p.paid,0)::bigint as paid, (coalesce(e.earned,0) + coalesce(a.adj,0) - coalesce(p.paid,0))::bigint as outstanding
    from channels c
    left join (select channel_id, sum(net_revenue_cents - fees_cents - shipping_cost_cents) as earned from v_sale_profit group by 1) e on e.channel_id = c.id
    left join (select coalesce(j.channel_id, s.channel_id) as channel_id, sum(j.amount_cents) as adj from sale_adjustments j left join sales s on s.id = j.sale_id group by 1) a on a.channel_id = c.id
    left join (select channel_id, sum(amount_cents) as paid from payouts group by 1) p on p.channel_id = c.id
    where c.key not in ('direct') and (e.earned is not null or p.paid is not null or a.adj is not null) order by c.sort`;
}

export type ReconciliationRow = {
  channel_id: string; name: string; remitsTax: boolean;
  /** the selected period: what she earned there (sales kept from buyers - fees - shipping she paid, plus tips and adjustments), what they paid out, and the balance before and after */
  period: { earnedCents: number; paidCents: number; owedAtStartCents: number; owedAtEndCents: number; salesCount: number; estimatedFeeSales: number };
  /** everything ever recorded */
  allTime: { earnedCents: number; paidCents: number; owedCents: number };
};
/**
 * One line per marketplace: earned net of fees, paid out, and still owed, for the selected period and for all time.
 * "Owed at the start" is everything earned before the period minus everything paid before it, so
 * start + earned - paid = owed at the end. Sales count on their sale date, adjustments on their own date, payouts on the day they arrived.
 * An estimate: marketplaces hold back amounts and time payouts their own way.
 */
export async function marketplaceReconciliation(tx: Tx, p: Period): Promise<ReconciliationRow[]> {
  const f = new Date(p.from), t = new Date(p.to);
  const rows = await tx`
    with ev as (
      select channel_id, sold_at as at, (net_revenue_cents - fees_cents - shipping_cost_cents) as earned, 0::numeric as paid, 1 as is_sale, (case when fees_estimated then 1 else 0 end) as est
        from v_sale_profit where channel_id is not null
      union all
      select coalesce(j.channel_id, s.channel_id), j.happened_at, j.amount_cents, 0, 0, 0 from sale_adjustments j left join sales s on s.id = j.sale_id where coalesce(j.channel_id, s.channel_id) is not null
      union all
      select channel_id, (paid_on::timestamp at time zone ${tz()}), 0, amount_cents, 0, 0 from payouts where channel_id is not null
    )
    select c.id as channel_id, c.name, c.marketplace_remits_tax,
      coalesce(sum(ev.earned) filter (where ev.at < ${f}),0)::bigint as e_before, coalesce(sum(ev.paid) filter (where ev.at < ${f}),0)::bigint as p_before,
      coalesce(sum(ev.earned) filter (where ev.at >= ${f} and ev.at < ${t}),0)::bigint as e_in, coalesce(sum(ev.paid) filter (where ev.at >= ${f} and ev.at < ${t}),0)::bigint as p_in,
      coalesce(sum(ev.earned),0)::bigint as e_all, coalesce(sum(ev.paid),0)::bigint as p_all,
      coalesce(sum(ev.is_sale) filter (where ev.at >= ${f} and ev.at < ${t}),0)::int as n_in, coalesce(sum(ev.est) filter (where ev.at >= ${f} and ev.at < ${t}),0)::int as est_in
    from channels c join ev on ev.channel_id = c.id
    where c.key not in ('direct') group by c.id, c.name, c.marketplace_remits_tax, c.sort order by c.sort, c.name`;
  return rows.map((r) => {
    const start = Number(r.e_before) - Number(r.p_before), earned = Number(r.e_in), paid = Number(r.p_in);
    return { channel_id: r.channel_id as string, name: r.name as string, remitsTax: r.marketplace_remits_tax as boolean,
      period: { earnedCents: earned, paidCents: paid, owedAtStartCents: start, owedAtEndCents: start + earned - paid, salesCount: r.n_in as number, estimatedFeeSales: r.est_in as number },
      allTime: { earnedCents: Number(r.e_all), paidCents: Number(r.p_all), owedCents: Number(r.e_all) - Number(r.p_all) } };
  });
}

export type SalesTaxSettings = { track: boolean; note: string | null };
export async function salesTaxSettings(tx: Tx): Promise<SalesTaxSettings> {
  const v = (await tx`select value from settings where key = 'sales_tax'`)[0]?.value as Partial<SalesTaxSettings> | undefined;
  return { track: v?.track === true, note: typeof v?.note === "string" && v.note.trim() ? v.note.trim() : null };
}

export type SalesTaxSummary = {
  settings: SalesTaxSettings;
  /** the period: all sales tax collected from buyers (net of tax refunded), split by who the marketplace toggle says sends it to the state */
  period: { collectedCents: number; marketplaceHandledCents: number; mayOweCents: number; unknownSales: number; remittedCents: number };
  /** running total since the start: tax she may owe (collected on sales where the marketplace does not send it in for her) minus what she has sent in */
  allTime: { mayOweCollectedCents: number; marketplaceHandledCents: number; remittedCents: number; balanceCents: number; unknownSales: number };
};
/**
 * Sales tax collected is never income. This keeps a running "may owe" total like a liability. It states no tax law:
 * whether a marketplace collects and sends in tax for her is her accountant's call, recorded per marketplace.
 */
export async function salesTaxSummary(tx: Tx, p: Period): Promise<SalesTaxSummary> {
  const f = new Date(p.from), t = new Date(p.to);
  const s = (await tx`
    select
      coalesce(sum(v.sales_tax_cents - v.sales_tax_refunded_cents) filter (where v.sold_at >= ${f} and v.sold_at < ${t}),0)::bigint as in_all,
      coalesce(sum(v.sales_tax_cents - v.sales_tax_refunded_cents) filter (where v.sold_at >= ${f} and v.sold_at < ${t} and coalesce(c.marketplace_remits_tax, false)),0)::bigint as in_mkt,
      count(*) filter (where v.sold_at >= ${f} and v.sold_at < ${t} and v.sales_tax_cents is null)::int as in_unknown,
      coalesce(sum(v.sales_tax_cents - v.sales_tax_refunded_cents) filter (where not coalesce(c.marketplace_remits_tax, false)),0)::bigint as all_owe,
      coalesce(sum(v.sales_tax_cents - v.sales_tax_refunded_cents) filter (where coalesce(c.marketplace_remits_tax, false)),0)::bigint as all_mkt,
      count(*) filter (where v.sales_tax_cents is null)::int as all_unknown
    from v_sale_profit v left join channels c on c.id = v.channel_id`)[0];
  const r = (await tx`
    select coalesce(sum(amount_cents),0)::bigint as all_time,
           coalesce(sum(amount_cents) filter (where paid_on >= (${f} at time zone ${tz()})::date and paid_on < (${t} at time zone ${tz()})::date),0)::bigint as in_period
    from sales_tax_remittances`)[0];
  return {
    settings: await salesTaxSettings(tx),
    period: { collectedCents: Number(s.in_all), marketplaceHandledCents: Number(s.in_mkt), mayOweCents: Number(s.in_all) - Number(s.in_mkt), unknownSales: s.in_unknown, remittedCents: Number(r.in_period) },
    allTime: { mayOweCollectedCents: Number(s.all_owe), marketplaceHandledCents: Number(s.all_mkt), remittedCents: Number(r.all_time), balanceCents: Number(s.all_owe) - Number(r.all_time), unknownSales: s.all_unknown },
  };
}

export type WriteOffSummary = { kind: string; count: number; knownCents: number; unknownCount: number }[];
/** Inventory written off in a period, by what happened to it. Unknown costs are counted, never valued at zero. */
export async function writeOffsByKind(tx: Tx, p: Period): Promise<WriteOffSummary> {
  const rows = await tx`
    select kind, count(*)::int as n, coalesce(sum(cost_cents),0)::bigint as known, count(*) filter (where cost_cents is null)::int as unknown
    from write_offs where undone_at is null and happened_on >= (${new Date(p.from)} at time zone ${tz()})::date and happened_on < (${new Date(p.to)} at time zone ${tz()})::date
    group by kind order by kind`;
  return rows.map((r) => ({ kind: r.kind as string, count: r.n as number, knownCents: Number(r.known), unknownCount: r.unknown as number }));
}

/** The business's home time zone. Days start and end here, wherever the server happens to run. */
/** @deprecated use tz() from @/lib/time. Kept so older imports keep working. */
export const BUSINESS_TZ = process.env.BUSINESS_TZ || "America/Chicago";

/** The instant a calendar day begins in the business time zone. Month and day may overflow (day 0, month 12) like Date.UTC. */
export function tzDayStart(y: number, m: number, d: number, zone = tz()): Date {
  const wall = Date.UTC(y, m, d);
  const offsetAt = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
  };
  let t = wall - offsetAt(wall);
  t = wall - offsetAt(t); // second pass settles days when the clocks change
  return new Date(t);
}
/** Today's year, month (0 based) and day in the business time zone. */
export function tzToday(now = new Date(), zone = tz()): { y: number; m: number; d: number } {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(now).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month - 1, d: +p.day };
}

export function periodFor(kind: "today" | "week" | "month" | "year" | "all", now = new Date()): Period {
  const { y, m, d } = tzToday(now);
  const to = tzDayStart(y, m, d + 1);
  if (kind === "today") return { from: tzDayStart(y, m, d), to };
  if (kind === "week") return { from: tzDayStart(y, m, d - 6), to };
  if (kind === "month") return { from: tzDayStart(y, m, 1), to };
  if (kind === "year") return { from: tzDayStart(y, 0, 1), to };
  return { from: tzDayStart(2000, 0, 1), to };
}
