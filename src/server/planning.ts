// "Before I Buy": look at a possible purchase next to what's already here. Advice only. Nothing here blocks, records or reports a purchase.
import type { Tx } from "@/lib/db";
import { UserError } from "@/server/core";
import * as reports from "@/server/reports";
import { getSetting, ON_HAND, setSetting } from "@/server/aging";
import { storageUse } from "@/server/dashboard";

const DAY = 86400000;
/** The thresholds behind each notice, in one place so they can be read (and tested) plainly. */
export const RULES = {
  minSalesForVelocity: 3,   // fewer similar sales than this, ever: "Not enough history"
  velocityWindowDays: 90,   // velocity = similar units sold in this many trailing days, per week
  weakSelloutWeeks: 26,     // weak velocity: selling what's here plus this purchase would take longer than this
  substantialWeeks: 12,     // already substantial: more than this many weeks of similar stock on hand...
  substantialUnits: 10,     // ...or, when velocity isn't known, at least this many similar units on hand
};

export type Purchasing = { monthly_budget_cents: number | null; target_margin_bp: number | null; hard_limit: boolean };
export async function getPurchasing(tx: Tx): Promise<Purchasing> {
  const p = await getSetting<Partial<Purchasing>>(tx, "purchasing", {});
  return {
    monthly_budget_cents: Number.isInteger(p.monthly_budget_cents) ? (p.monthly_budget_cents as number) : null,
    target_margin_bp: Number.isInteger(p.target_margin_bp) ? (p.target_margin_bp as number) : null,
    hard_limit: p.hard_limit === true,
  };
}
/** The budget, target and limit belong to the owner alone. */
export async function savePurchasing(tx: Tx, p: Purchasing): Promise<void> {
  if (!(await tx`select app.is_owner() as ok`)[0].ok) throw new UserError("Only the owner sets the buying budget.");
  if (p.monthly_budget_cents !== null && (!Number.isInteger(p.monthly_budget_cents) || p.monthly_budget_cents < 0)) throw new UserError("Enter the monthly budget as an amount, or leave it blank.");
  if (p.target_margin_bp !== null && (!Number.isInteger(p.target_margin_bp) || p.target_margin_bp < 0 || p.target_margin_bp > 9900)) throw new UserError("Enter the target margin as a percent between 0 and 99, or leave it blank.");
  await setSetting(tx, "purchasing", { monthly_budget_cents: p.monthly_budget_cents, target_margin_bp: p.target_margin_bp, hard_limit: p.hard_limit && p.monthly_budget_cents !== null });
}

export type Proposed = { productId?: string | null; brand?: string | null; category?: string | null; supplierId?: string | null; qty: number; totalCostCents: number; expectedPriceCents: number };
export type History = { unitsBought: number; unitsSold: number; sellThroughBp: number | null; avgProfitCents: number | null; profitSales: number; avgDaysToSell: number | null };
export type Warning = { key: "substantial" | "storage" | "margin" | "velocity" | "unknown_costs"; text: string };
export type Evaluation = {
  matchedBy: "product" | "brand_category" | "brand" | "category" | "none"; matchLabel: string;
  similar: { onHand: number; avgAgeDays: number | null; oldestDays: number | null; unknownCostUnits: number; knownCostCents: number };
  history: History;
  /** similar units sold per week over the trailing window; null = not enough history to say */
  velocityPerWeek: number | null; velocityNote: string | null;
  supplier: (History & { name: string }) | null;
  storage: { capacity: number | null; used: number; free: number | null; afterFree: number | null };
  investment: { costKnownCents: number; unitsCostUnknown: number; units: number };
  budget: { monthlyCents: number | null; spentCents: number; spentUnknown: number; afterCents: number; overByCents: number | null; hardLimit: boolean };
  costEachCents: number; marginBp: number | null; targetMarginBp: number | null;
  /** weeks to earn back the cost at historical velocity; null with a reason when it can't be estimated */
  recovery: { weeks: number | null; note: string | null; weeklyNetCents: number | null; netRateBp: number | null };
  warnings: Warning[];
};

const oneDecimal = (n: number) => Math.round(n * 10) / 10;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function history(tx: Tx, match: any): Promise<History> {
  const u = (await tx`select count(*)::int as bought, count(*) filter (where i.status in ('sold','shipped'))::int as sold
                      from items i left join products p on p.id = i.product_id left join purchase_lots pl on pl.id = i.lot_id
                      where i.status not in ('reserved_label','removed') and ${match}`)[0];
  const s = (await tx`
    select count(s.profit_cents)::int as n, coalesce(sum(s.profit_cents),0)::bigint as profit,
           avg(greatest(0, extract(epoch from (s.sold_at - coalesce(i.received_at, i.created_at))) / 86400.0)) filter (where not s.restocked)::float8 as days
    from v_sale_profit s join items i on i.id = s.item_id left join products p on p.id = i.product_id left join purchase_lots pl on pl.id = i.lot_id
    where ${match}`)[0];
  return {
    unitsBought: u.bought, unitsSold: u.sold, sellThroughBp: u.bought > 0 ? Math.round((u.sold * 10000) / u.bought) : null,
    avgProfitCents: s.n > 0 ? Math.round(Number(s.profit) / s.n) : null, profitSales: s.n, avgDaysToSell: s.days === null ? null : oneDecimal(Number(s.days)),
  };
}

/** Compare a possible purchase with similar stock, past results, shelf space and the owner's own budget. Reads only. */
export async function evaluatePurchase(tx: Tx, p: Proposed, now = new Date()): Promise<Evaluation> {
  if (!Number.isInteger(p.qty) || p.qty < 1 || p.qty > 100000) throw new UserError("Enter how many pieces you'd be buying.");
  if (!Number.isInteger(p.totalCostCents) || p.totalCostCents < 0) throw new UserError("Enter the total cost.");
  if (!Number.isInteger(p.expectedPriceCents) || p.expectedPriceCents < 0) throw new UserError("Enter what you expect each one to sell for.");

  // what counts as "similar": the same product when one is picked, otherwise the same brand and category (or whichever was given)
  const brand = p.brand?.trim() || null, category = p.category?.trim() || null;
  let match = tx`false`, matchedBy: Evaluation["matchedBy"] = "none", matchLabel = "Nothing to compare with yet";
  if (p.productId) {
    const pr = (await tx`select name, brand from products where id = ${p.productId}`)[0];
    if (!pr) throw new UserError("That product wasn't found.");
    match = tx`i.product_id = ${p.productId}`; matchedBy = "product"; matchLabel = [pr.brand, pr.name].filter(Boolean).join(" ");
  } else if (brand && category) { match = tx`lower(p.brand) = lower(${brand}) and lower(p.category) = lower(${category})`; matchedBy = "brand_category"; matchLabel = `${brand} ${category}`; }
  else if (brand) { match = tx`lower(p.brand) = lower(${brand})`; matchedBy = "brand"; matchLabel = brand; }
  else if (category) { match = tx`lower(p.category) = lower(${category})`; matchedBy = "category"; matchLabel = category; }

  const sim = (await tx`
    select count(*)::int as n, avg(app.age_days(i.received_at, i.created_at))::float8 as avg_age,
           max(app.age_days(i.received_at, i.created_at))::int as oldest,
           count(*) filter (where c.cost_cents is null)::int as unknown, coalesce(sum(c.cost_cents),0)::bigint as known
    from items i left join products p on p.id = i.product_id join item_costs c on c.item_id = i.id
    where i.status in ${tx(ON_HAND)} and ${match}`)[0];
  const hist = await history(tx, match);

  // velocity over the trailing window (or since the first similar item arrived, if that is more recent; never less than a week)
  const since = new Date(now.getTime() - RULES.velocityWindowDays * DAY);
  const v = (await tx`
    select (select count(*)::int from v_sale_profit s join items i on i.id = s.item_id left join products p on p.id = i.product_id
             where not s.restocked and s.sold_at >= ${since} and s.sold_at <= ${now} and ${match}) as sold,
           (select min(coalesce(i.received_at, i.created_at)) from items i left join products p on p.id = i.product_id where i.status not in ('reserved_label','removed') and ${match}) as first_at,
           (select coalesce(sum(s.net_revenue_cents),0)::bigint from v_sale_profit s join items i on i.id = s.item_id left join products p on p.id = i.product_id where ${match}) as revenue,
           (select coalesce(sum(s.net_revenue_cents - s.fees_cents - s.shipping_cost_cents),0)::bigint from v_sale_profit s join items i on i.id = s.item_id left join products p on p.id = i.product_id where ${match}) as net`)[0];
  let velocity: number | null = null, velocityNote: string | null = null;
  if (matchedBy === "none") velocityNote = "Not enough history: tell me the brand, category or product to compare.";
  else if (hist.unitsSold < RULES.minSalesForVelocity) velocityNote = `Not enough history: fewer than ${RULES.minSalesForVelocity} similar pieces have sold so far.`;
  else {
    const first = v.first_at ? new Date(v.first_at).getTime() : since.getTime();
    const days = Math.min(RULES.velocityWindowDays, Math.max(7, (now.getTime() - first) / DAY));
    velocity = oneDecimal((v.sold * 7) / days);
  }

  const supplier = p.supplierId ? await (async () => {
    const s = (await tx`select name from suppliers where id = ${p.supplierId!}`)[0];
    return s ? { name: s.name as string, ...(await history(tx, tx`pl.supplier_id = ${p.supplierId!}`)) } : null;
  })() : null;

  const st = await storageUse(tx);
  const free = st.capacity === null ? null : st.capacity - st.used;
  const snap = await reports.inventorySnapshot(tx, true);
  const settings = await getPurchasing(tx);
  const month = await reports.cashSummary(tx, reports.periodFor("month", now));
  const after = month.purchasesCents + p.totalCostCents;

  const expectedRevenue = p.expectedPriceCents * p.qty;
  const marginBp = expectedRevenue > 0 ? Math.round(((expectedRevenue - p.totalCostCents) * 10000) / expectedRevenue) : null;

  // capital recovery: cost / (velocity x expected price x the share of revenue similar sales actually kept after fees and shipping)
  const netRateBp = Number(v.revenue) > 0 ? Math.round((Number(v.net) * 10000) / Number(v.revenue)) : null;
  let weeks: number | null = null, recoveryNote: string | null = null, weeklyNet: number | null = null;
  if (velocity === null) recoveryNote = "Not enough history";
  else if (velocity === 0) recoveryNote = `Similar pieces haven't sold in the last ${RULES.velocityWindowDays} days, so there's no pace to estimate from.`;
  else {
    weeklyNet = Math.round((velocity * p.expectedPriceCents * (netRateBp ?? 10000)) / 10000);
    if (weeklyNet <= 0) recoveryNote = "At that price there would be nothing left after fees and shipping.";
    else weeks = p.totalCostCents === 0 ? 0 : Math.max(1, Math.ceil(p.totalCostCents / weeklyNet));
  }

  const warnings: Warning[] = [];
  const weeksOnHand = velocity !== null && velocity > 0 ? sim.n / velocity : null;
  if (sim.n > 0 && ((weeksOnHand !== null && weeksOnHand > RULES.substantialWeeks) || (weeksOnHand === null && sim.n >= RULES.substantialUnits)))
    warnings.push({ key: "substantial", text: weeksOnHand !== null
      ? `You already have ${sim.n} similar ${sim.n === 1 ? "piece" : "pieces"} here: about ${Math.round(weeksOnHand)} weeks' worth at the recent pace.`
      : `You already have ${sim.n} similar pieces here.` });
  if (free !== null && p.qty > free)
    warnings.push({ key: "storage", text: `Your shelves have room for about ${Math.max(0, free)} more ${free === 1 ? "piece" : "pieces"}, and this would add ${p.qty}.` });
  if (settings.target_margin_bp !== null && marginBp !== null && marginBp < settings.target_margin_bp)
    warnings.push({ key: "margin", text: `The expected margin is about ${Math.round(marginBp / 100)}% before fees, under your ${Math.round(settings.target_margin_bp / 100)}% target.` });
  if (velocity !== null && (velocity === 0 || (sim.n + p.qty) / velocity > RULES.weakSelloutWeeks))
    warnings.push({ key: "velocity", text: velocity === 0
      ? `Similar pieces haven't sold in the last ${RULES.velocityWindowDays} days.`
      : `Similar pieces have been selling at about ${velocity} a week. At that pace, what's here plus this purchase would take about ${Math.round((sim.n + p.qty) / velocity)} weeks to sell.` });
  if (sim.unknown > 0)
    warnings.push({ key: "unknown_costs", text: `${sim.unknown} similar ${sim.unknown === 1 ? "piece" : "pieces"} on hand ${sim.unknown === 1 ? "has" : "have"} no cost recorded, so past profit for these is less certain.` });

  return {
    matchedBy, matchLabel,
    similar: { onHand: sim.n, avgAgeDays: sim.avg_age === null ? null : Math.round(Number(sim.avg_age)), oldestDays: sim.oldest ?? null, unknownCostUnits: sim.unknown, knownCostCents: Number(sim.known) },
    history: hist, velocityPerWeek: velocity, velocityNote, supplier,
    storage: { capacity: st.capacity, used: st.used, free, afterFree: free === null ? null : free - p.qty },
    investment: { costKnownCents: snap.costKnownCents, unitsCostUnknown: snap.unitsCostUnknown, units: snap.units },
    budget: { monthlyCents: settings.monthly_budget_cents, spentCents: month.purchasesCents, spentUnknown: month.purchasesUnknown, afterCents: after,
      overByCents: settings.monthly_budget_cents === null ? null : Math.max(0, after - settings.monthly_budget_cents), hardLimit: settings.hard_limit },
    costEachCents: Math.round(p.totalCostCents / p.qty), marginBp, targetMarginBp: settings.target_margin_bp,
    recovery: { weeks, note: recoveryNote, weeklyNetCents: weeklyNet, netRateBp },
    warnings,
  };
}

export const PICKER_CAP = 200;
/**
 * The pickers on the Before I Buy form. Every list is bounded; when there are more products than fit, `productsTotal` says so and
 * `q` narrows the list in the database (name, brand or category contains the words). `keep` makes sure the chosen product stays in the list.
 */
export async function planningPickers(tx: Tx, a: { q?: string | null; keep?: string | null } = {}) {
  let where = tx`not p.archived`;
  for (const w of (a.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 5)) {
    const like = `%${w.toLowerCase().slice(0, 60).replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    where = tx`${where} and (coalesce(p.brand,'') || ' ' || p.name || ' ' || coalesce(p.category,'')) ilike ${like}`;
  }
  const productsTotal = (await tx`select count(*)::int as n from products p where ${where}`)[0].n as number;
  const keep = a.keep && /^[0-9a-f-]{36}$/i.test(a.keep) ? a.keep : null;
  const products = await tx<{ id: string; name: string; brand: string | null }[]>`
    select p.id, p.name, p.brand from products p where (${where}) ${keep ? tx`or p.id = ${keep}` : tx``}
    order by (p.id = ${keep ?? "00000000-0000-0000-0000-000000000000"}::uuid) desc, p.brand nulls last, p.name, p.product_seq limit ${PICKER_CAP}`;
  const suppliers = await tx<{ id: string; name: string }[]>`select id, name from suppliers order by name limit ${PICKER_CAP}`;
  const f = (await tx`select array(select distinct brand from products where brand is not null and brand <> '' order by 1 limit ${PICKER_CAP}) as brands,
                             array(select distinct category from products where category is not null and category <> '' order by 1 limit ${PICKER_CAP}) as categories,
                             (select count(*)::int from suppliers) as suppliers_total`)[0];
  return { products: [...products], productsTotal, suppliers: [...suppliers], suppliersTotal: f.suppliers_total as number, brands: (f.brands ?? []) as string[], categories: (f.categories ?? []) as string[] };
}

export type SimilarItem = { id: string; item_code: string; item_seq: number; display_name: string; size: string | null; color: string | null; status: string; age_days: number; location_code: string | null };
export const SIMILAR_PAGE = 20;
/**
 * The similar pieces already on hand, behind the "On hand" number of an evaluation: longest-waiting first, a page at a time,
 * with the total for the whole match (the same rule evaluatePurchase uses: the product, else brand and category, else whichever was given).
 * `after` is the cursor returned as `next`. No money.
 */
export async function similarItems(tx: Tx, p: Pick<Proposed, "productId" | "brand" | "category">, a: { limit?: number; after?: string | null } = {}): Promise<{ items: SimilarItem[]; total: number; next: string | null }> {
  const brand = p.brand?.trim() || null, category = p.category?.trim() || null;
  let match;
  if (p.productId) match = tx`v.product_id = ${p.productId}`;
  else if (brand && category) match = tx`lower(v.brand) = lower(${brand}) and lower(v.category) = lower(${category})`;
  else if (brand) match = tx`lower(v.brand) = lower(${brand})`;
  else if (category) match = tx`lower(v.category) = lower(${category})`;
  else return { items: [], total: 0, next: null };
  const limit = Math.min(Math.max(a.limit ?? SIMILAR_PAGE, 1), 100);
  const m = /^(\d{1,7})\.(\d{1,15})$/.exec(a.after ?? "");
  const cur = m ? tx`and (v.age_days < ${Number(m[1])} or (v.age_days = ${Number(m[1])} and v.item_seq > ${Number(m[2])}))` : tx``;
  const total = (await tx`select count(*)::int as n from v_items v where v.status in ${tx(ON_HAND)} and ${match}`)[0].n as number;
  const rows = await tx<SimilarItem[]>`
    select v.id, v.item_code, v.item_seq, v.display_name, v.size, v.color, v.status, v.age_days, v.location_code
    from v_items v where v.status in ${tx(ON_HAND)} and ${match} ${cur} order by v.age_days desc, v.item_seq limit ${limit + 1}`;
  const items = rows.slice(0, limit), last = items[items.length - 1];
  return { items, total, next: rows.length > limit && last ? `${last.age_days}.${last.item_seq}` : null };
}
