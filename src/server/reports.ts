// The one place profit is defined. Home, Money and exports all call these so the numbers always agree.
// These are management reports, not audited statements.
import type { Tx } from "@/lib/db";
import { tz } from "@/lib/time";

export type Period = { from: Date | string; to: Date | string }; // from inclusive, to exclusive

export type Summary = {
  salesCount: number; grossSalesCents: number; discountsCents: number; shippingChargedCents: number; refundsCents: number;
  revenueCents: number;            // gross - discounts + shipping charged - refunds
  feesCents: number; shippingCostCents: number;
  cogsKnownCents: number;          // cost of goods for sales whose cost is known
  unknownCostSales: number;        // sales whose item cost is unknown: profit can't include them honestly
  estimatedCostSales: number; estimatedFeeSales: number;
  grossProfitCents: number;        // revenue - known cost of goods (overstated if unknownCostSales > 0)
  contributionCents: number;       // gross profit - fees - seller-paid shipping
  expensesCents: number; operatingProfitCents: number;
  provisional: boolean; provisionalReasons: string[];
};

export async function summary(tx: Tx, p: Period): Promise<Summary> {
  const s = (await tx`
    select count(*)::int as n,
      coalesce(sum(gross_cents),0)::bigint as gross, coalesce(sum(discount_cents),0)::bigint as disc,
      coalesce(sum(shipping_charged_cents),0)::bigint as shipc, coalesce(sum(refunded_cents),0)::bigint as refunds,
      coalesce(sum(net_revenue_cents),0)::bigint as revenue, coalesce(sum(fees_cents),0)::bigint as fees,
      coalesce(sum(shipping_cost_cents),0)::bigint as ship, coalesce(sum(cogs_cents),0)::bigint as cogs,
      count(*) filter (where not cogs_known)::int as unknown_cost,
      count(*) filter (where cogs_known and cogs_status = 'estimated')::int as est_cost,
      count(*) filter (where fees_estimated)::int as est_fees
    from v_sale_profit where sold_at >= ${new Date(p.from)} and sold_at < ${new Date(p.to)}`)[0];
  const e = (await tx`select coalesce(sum(amount_cents),0)::bigint as n from expenses where spent_on >= (${new Date(p.from)} at time zone ${tz()})::date and spent_on < (${new Date(p.to)} at time zone ${tz()})::date`)[0];
  const revenue = Number(s.revenue), cogs = Number(s.cogs), fees = Number(s.fees), ship = Number(s.ship), expenses = Number(e.n);
  const reasons: string[] = [];
  if (s.unknown_cost > 0) reasons.push(`${s.unknown_cost} sold ${s.unknown_cost === 1 ? "item has" : "items have"} no known cost yet, so profit is overstated`);
  if (s.est_cost > 0) reasons.push(`${s.est_cost} sold ${s.est_cost === 1 ? "item uses" : "items use"} an estimated cost`);
  if (s.est_fees > 0) reasons.push(`${s.est_fees} ${s.est_fees === 1 ? "sale uses" : "sales use"} estimated marketplace fees`);
  const gross = revenue - cogs, contribution = gross - fees - ship;
  return {
    salesCount: s.n, grossSalesCents: Number(s.gross), discountsCents: Number(s.disc), shippingChargedCents: Number(s.shipc), refundsCents: Number(s.refunds),
    revenueCents: revenue, feesCents: fees, shippingCostCents: ship, cogsKnownCents: cogs,
    unknownCostSales: s.unknown_cost, estimatedCostSales: s.est_cost, estimatedFeeSales: s.est_fees,
    grossProfitCents: gross, contributionCents: contribution, expensesCents: expenses, operatingProfitCents: contribution - expenses,
    provisional: reasons.length > 0, provisionalReasons: reasons,
  };
}

export type InventorySnapshot = {
  units: number; listed: number; unlisted: number; soldAllTime: number; noLocation: number; noPhotos: number; missing: number;
  costKnownCents: number; unitsCostKnown: number; unitsCostEstimated: number; unitsCostUnknown: number;
  resaleEstimateCents: number | null; unitsWithPrice: number;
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
           count(*) filter (where i.status = 'missing')::int as missing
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
    costKnownCents: c.known, unitsCostKnown: c.n_known, unitsCostEstimated: c.n_est, unitsCostUnknown: c.n_unknown, resaleEstimateCents: r.est, unitsWithPrice: r.n };
}

/** Cash picture from what has been recorded: payouts in, purchases and expenses out, owner money in and out. */
export async function cashSummary(tx: Tx, p: Period) {
  const f = new Date(p.from), t = new Date(p.to);
  const q = (await tx`
    select (select coalesce(sum(amount_cents),0) from payouts where paid_on >= (${f} at time zone ${tz()})::date and paid_on < (${t} at time zone ${tz()})::date)::bigint as payouts,
           (select coalesce(sum(total_landed_cents),0) from purchase_lots where purchase_date >= (${f} at time zone ${tz()})::date and purchase_date < (${t} at time zone ${tz()})::date)::bigint as purchases,
           (select count(*) from purchase_lots where purchase_date >= (${f} at time zone ${tz()})::date and purchase_date < (${t} at time zone ${tz()})::date and total_landed_cents is null)::int as purchases_unknown,
           (select coalesce(sum(amount_cents),0) from expenses where spent_on >= (${f} at time zone ${tz()})::date and spent_on < (${t} at time zone ${tz()})::date)::bigint as expenses,
           (select coalesce(sum(case kind when 'contribution' then amount_cents else -amount_cents end),0) from owner_equity where happened_on >= (${f} at time zone ${tz()})::date and happened_on < (${t} at time zone ${tz()})::date)::bigint as owner_net`)[0];
  const payouts = Number(q.payouts), purchases = Number(q.purchases), expenses = Number(q.expenses), ownerNet = Number(q.owner_net);
  return { payoutsCents: payouts, purchasesCents: purchases, purchasesUnknown: q.purchases_unknown as number, expensesCents: expenses, ownerNetCents: ownerNet, netCashCents: payouts - purchases - expenses + ownerNet };
}

/** Money marketplaces still owe: sales net of fees that no recorded payout has covered yet. An estimate by nature. */
export async function receivables(tx: Tx) {
  return tx<{ channel_id: string | null; name: string | null; earned: number; paid: number; outstanding: number }[]>`
    select c.id as channel_id, c.name,
      coalesce(e.earned,0)::bigint as earned, coalesce(p.paid,0)::bigint as paid, (coalesce(e.earned,0) - coalesce(p.paid,0))::bigint as outstanding
    from channels c
    left join (select channel_id, sum(net_revenue_cents - fees_cents - shipping_cost_cents) as earned from v_sale_profit group by 1) e on e.channel_id = c.id
    left join (select channel_id, sum(amount_cents) as paid from payouts group by 1) p on p.channel_id = c.id
    where c.key not in ('direct') and (e.earned is not null or p.paid is not null) order by c.sort`;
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
