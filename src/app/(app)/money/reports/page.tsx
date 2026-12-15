import Link from "next/link";
import { requireFin } from "@/lib/auth";
import { Card, CardTitle, Money, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { EXPORT_NAMES, EXPORT_TITLES, WRITE_OFF_LABELS, accountingSettings, inventoryValuation, managementReport, profitBy, purchasesVsSales, resolvePeriod, type ProfitDimension, type ProfitRow } from "@/server/accounting";
import { cashSummary, marketplaceReconciliation } from "@/server/reports";
import { fmtDate } from "@/lib/time";
import { fmtCents } from "@/lib/money";
import { CostBadge, Line, MoneyNav, Pager, PeriodSwitcher, Provisional, ReportLabel, StatusBadge } from "../_ui/bits";

export const metadata = { title: "Reports" };

const DIMS: { key: ProfitDimension; title: string; col: string }[] = [
  { key: "channel", title: "By where it sold", col: "Where sold" }, { key: "supplier", title: "By supplier", col: "Supplier" }, { key: "brand", title: "By brand", col: "Brand" },
  { key: "category", title: "By category", col: "Category" }, { key: "show", title: "By live show", col: "Live show" },
];
/** A cost line: shown as a minus, or as a plus when credits outweigh charges. */
const Cost = ({ cents }: { cents: number }) => <span>{cents < 0 ? "+" : "-"}<Money cents={Math.abs(cents)} /></span>;
const Neg = ({ cents }: { cents: number }) => <span className={cents < 0 ? "text-rose" : undefined}>{cents < 0 ? "-" : ""}<Money cents={Math.abs(cents)} /></span>;

function ProfitTable({ title, col, rows }: { title: string; col: string; rows: ProfitRow[] }) {
  const any = rows.some((r) => r.unknownCostSales > 0);
  return (
    <Card className="mt-3">
      <CardTitle>{title}</CardTitle>
      {rows.length === 0 ? <p className="mt-1 text-charcoal-soft">No sales in this period.</p> : (
        <div className="-mx-1 mt-2 overflow-x-auto">
          <table className="w-full min-w-[30rem] text-sm">
            <thead className="text-left text-xs uppercase tracking-wide text-taupe-deep"><tr><th className="px-1 py-1 font-medium">{col}</th><th className="px-1 py-1 text-right font-medium">Sold</th><th className="px-1 py-1 text-right font-medium">Kept from buyers</th><th className="px-1 py-1 text-right font-medium">Item cost</th><th className="px-1 py-1 text-right font-medium">Fees + shipping</th><th className="px-1 py-1 text-right font-medium">Profit</th><th className="px-1 py-1 font-medium">How sure</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.key ?? "none"} className="border-t border-taupe-soft/60">
                <td className="px-1 py-1.5">{r.label}{r.unknownCostSales > 0 && <span className="text-taupe-deep" title="Includes sales with cost unknown"> *</span>}</td>
                <td className="px-1 py-1.5 text-right tabular-nums">{r.salesCount}</td>
                <td className="px-1 py-1.5 text-right"><Neg cents={r.revenueCents} /></td>
                <td className="px-1 py-1.5 text-right"><Money cents={r.cogsKnownCents} />{r.unknownCostSales > 0 && <div className="text-xs text-taupe-deep">+ {r.unknownCostSales} unknown{r.unboundSales > 0 ? ` (${r.unboundSales} waiting for the item)` : ""}</div>}</td>
                <td className="px-1 py-1.5 text-right"><Neg cents={r.feesCents + r.shippingCostCents - r.otherAdjustmentsCents} /></td>
                <td className="px-1 py-1.5 text-right font-medium"><Neg cents={r.contributionCents} /></td>
                <td className="px-1 py-1.5"><StatusBadge c={r.completeness} /></td>
              </tr>))}</tbody>
          </table>
        </div>
      )}
      {any && <p className="mt-2 text-xs text-taupe-deep">* Includes sales whose item cost is unknown. Their cost isn&apos;t in &quot;Item cost&quot;, so profit on that row is overstated.</p>}
    </Card>
  );
}

const INV_PAGE = 100;
export default async function ReportsPage({ searchParams }: { searchParams: Promise<{ period?: string; from?: string; to?: string; inv?: string }> }) {
  const ctx = await requireFin();
  const sp = await searchParams;
  const p = resolvePeriod(sp);
  const invPage = Math.max(1, Math.trunc(Number(sp.inv ?? 1)) || 1);
  const d = await ctx.db(async (tx) => {
    const by: Record<string, ProfitRow[]> = {};
    for (const dim of DIMS) by[dim.key] = await profitBy(tx, dim.key, p.period);
    return { rep: await managementReport(tx, p.period), by, val: await inventoryValuation(tx, INV_PAGE, (invPage - 1) * INV_PAGE), recon: await marketplaceReconciliation(tx, p.period), months: await purchasesVsSales(tx, p.period), cash: await cashSummary(tx, p.period), settings: await accountingSettings(tx) };
  });
  const s = d.rep.summary;
  const expenses = d.rep.expenses.filter((e) => e.cents > 0);
  return (
    <div>
      <PageHeader title="Reports" subtitle={`Profit and loss for ${p.label.toLowerCase()}`} />
      <MoneyNav current="/money/reports" />
      <PeriodSwitcher base="/money/reports" kind={p.kind} from={p.from} to={p.to} />
      <div className="mb-3 flex flex-wrap items-center gap-2"><StatusBadge c={s.completeness} /><ReportLabel reviewed={d.settings.reviewed_with_accountant} /></div>
      {s.provisional && <div className="mb-4"><Provisional reasons={s.provisionalReasons} status={s.completeness.status} /></div>}

      <Card>
        <CardTitle>Profit and loss</CardTitle>
        <p className="text-sm text-charcoal-soft">{p.kind === "all" ? "All time" : `${fmtDate(p.from)} to ${fmtDate(p.to)}`} · {s.salesCount} {s.salesCount === 1 ? "sale" : "sales"}</p>
        <Line label="Sales at the price sold"><Money cents={s.grossSalesCents} /></Line>
        <Line label="Discounts given" indent>-<Money cents={s.discountsCents} /></Line>
        <Line label="Shipping buyers paid" indent>+<Money cents={s.shippingChargedCents} /></Line>
        <Line label="Refunds" indent>-<Money cents={s.refundsCents} /></Line>
        {s.tipsCents !== 0 && <Line label="Tips from buyers" indent>+<Money cents={s.tipsCents} /></Line>}
        <Line label="Money kept from buyers" sub="Revenue" strong><Neg cents={s.revenueCents} /></Line>
        <Line label="Cost of the items sold" indent sub={s.unknownCostSales ? `Known costs only. ${s.unknownCostSales} sold ${s.unknownCostSales === 1 ? "item has" : "items have"} no known cost and ${s.unknownCostSales === 1 ? "is" : "are"} not included (not counted as $0).` : s.estimatedCostSales ? `${s.estimatedCostSales} of these use a best-guess cost` : undefined}>-<Money cents={s.cogsKnownCents} /></Line>
        <Line label="Gross profit" sub={s.unknownCostSales ? "Overstated until the missing costs are filled in" : undefined} strong><Neg cents={s.grossProfitCents} /></Line>
        <Line label="Marketplace and payment fees" indent sub={[s.estimatedFeeSales ? `${s.estimatedFeeSales} ${s.estimatedFeeSales === 1 ? "sale uses" : "sales use"} estimated fees` : null, s.feeAdjustmentsCents ? `Includes fee adjustments of ${s.feeAdjustmentsCents > 0 ? "+" : "-"}${fmtCents(Math.abs(s.feeAdjustmentsCents))} (a plus is a credit to you)` : null].filter(Boolean).join(". ") || undefined}><Cost cents={s.feesCents} /></Line>
        <Line label="Shipping I paid" indent sub={s.shippingAdjustmentsCents ? `Includes shipping and carrier adjustments of ${s.shippingAdjustmentsCents > 0 ? "+" : "-"}${fmtCents(Math.abs(s.shippingAdjustmentsCents))} (a plus is a credit to you)` : undefined}><Cost cents={s.shippingCostCents} /></Line>
        {s.otherAdjustmentsCents !== 0 && <Line label="Other adjustments" indent sub="Marketplace amounts filed as something else">{s.otherAdjustmentsCents > 0 ? "+" : "-"}<Money cents={Math.abs(s.otherAdjustmentsCents)} /></Line>}
        <Line label="Profit from selling" sub="Contribution profit" strong><Neg cents={s.contributionCents} /></Line>
        <Line label="Inventory written off" indent sub={s.writeOffsCount === 0 ? "Nothing donated, thrown away, damaged or lost in this period" : `${d.rep.writeOffs.map((w) => `${w.count} ${(WRITE_OFF_LABELS[w.kind] ?? w.kind).toLowerCase()}`).join(", ")}${s.writeOffsUnknownCount ? `. ${s.writeOffsUnknownCount} with cost unknown: not included, not counted as $0` : ""}`}>
          {s.writeOffsCount === 0 ? <span className="text-charcoal-soft">None</span> : <>-<Money cents={s.writeOffsKnownCents} /></>}
        </Line>
        {expenses.length === 0 ? <Line label="Business expenses" indent>-<Money cents={0} /></Line> : expenses.map((e) => <Line key={e.key} label={e.label} indent>-<Money cents={e.cents} /></Line>)}
        <Line label="Operating profit" sub="After write-offs and business expenses" strong><span className="mr-2"><StatusBadge c={s.completeness} /></span><Neg cents={s.operatingProfitCents} /></Line>
        {s.salesTaxCollectedCents !== 0 && <p className="mt-2 text-xs text-taupe-deep">Sales tax collected from buyers in this period ({fmtCents(s.salesTaxCollectedCents)}) is not income and is not in any line above. <Link className="underline" href="/money/tax">Sales tax</Link></p>}
      </Card>

      <SectionTitle>Earned, paid out and still owed</SectionTitle>
      <Card>
        <p className="text-sm text-charcoal-soft">Three different things: what you earned from selling (above), what each marketplace has paid out, and what it still owes you. Estimates.</p>
        {d.recon.length === 0 ? <p className="mt-2 text-charcoal-soft">No marketplace sales or payouts yet.</p> : d.recon.map((r) => (
          <div key={r.channel_id} className="mt-2 border-t border-taupe-soft/60 pt-2">
            <p className="font-medium">{r.name}</p>
            <Line label="Owed at the start of this period" indent><Neg cents={r.period.owedAtStartCents} /></Line>
            <Line label="Earned in this period, after fees and shipping" indent sub={`${r.period.salesCount} ${r.period.salesCount === 1 ? "sale" : "sales"}${r.period.estimatedFeeSales ? `, ${r.period.estimatedFeeSales} with estimated fees` : ""}`}><Neg cents={r.period.earnedCents} /></Line>
            <Line label="Paid out in this period" indent><Cost cents={r.period.paidCents} /></Line>
            <Line label="Owed at the end of this period" indent><Neg cents={r.period.owedAtEndCents} /></Line>
            <Line label="Still owed today (all time)" sub={`Earned ${fmtCents(r.allTime.earnedCents)}, paid out ${fmtCents(r.allTime.paidCents)}`}><Neg cents={r.allTime.owedCents} /></Line>
          </div>
        ))}
      </Card>

      <SectionTitle>Where the profit comes from</SectionTitle>
      <p className="text-sm text-charcoal-soft">Profit here is after item cost, fees and shipping, before business expenses. Each table adds up to the report above.</p>
      {DIMS.map((dim) => <ProfitTable key={dim.key} title={dim.title} col={dim.col} rows={d.by[dim.key]} />)}

      <SectionTitle>Buying compared with selling</SectionTitle>
      <Card>
        <p className="text-sm text-charcoal-soft">Buying inventory isn&apos;t a cost against profit until each item sells, so a heavy buying month can show good profit and still leave less cash.</p>
        <Line label="Spent on inventory in this period" sub={d.cash.purchasesUnknown ? `Plus ${d.cash.purchasesUnknown} with an unknown amount` : undefined}><Money cents={d.cash.purchasesCents} /></Line>
        <Line label="Cost of the items that sold in this period" sub={s.unknownCostSales ? `Known costs only (${s.unknownCostSales} unknown)` : undefined}><Money cents={s.cogsKnownCents} /></Line>
        <Line label="Money kept from buyers"><Neg cents={s.revenueCents} /></Line>
        {d.months.length > 1 && (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[24rem] text-sm">
              <thead className="text-left text-xs uppercase tracking-wide text-taupe-deep"><tr><th className="py-1 font-medium">Month</th><th className="py-1 text-right font-medium">Bought</th><th className="py-1 text-right font-medium">Kept from buyers</th><th className="py-1 text-right font-medium">Cost of items sold</th></tr></thead>
              <tbody>{d.months.map((m) => (
                <tr key={m.label} className="border-t border-taupe-soft/60"><td className="py-1.5">{m.label}</td>
                  <td className="py-1.5 text-right"><Money cents={m.purchasesCents} />{m.purchasesUnknown > 0 && <span className="text-xs text-taupe-deep"> +{m.purchasesUnknown} unknown</span>}</td>
                  <td className="py-1.5 text-right"><Neg cents={m.revenueCents} /></td>
                  <td className="py-1.5 text-right"><Money cents={m.cogsKnownCents} />{m.unknownCostSales > 0 && <span className="text-xs text-taupe-deep"> +{m.unknownCostSales} unknown</span>}</td></tr>))}</tbody>
            </table>
          </div>
        )}
      </Card>

      <SectionTitle>Inventory value today</SectionTitle>
      <Card>
        <Line label={`Items with a known cost (${(d.val.unitsKnown + d.val.unitsEstimated).toLocaleString()})`} sub={d.val.unitsEstimated ? `${d.val.unitsEstimated.toLocaleString()} use a best-guess cost` : undefined}><Money cents={d.val.knownCents} /></Line>
        <Line label="Items with cost unknown" sub="Listed below as Unknown. Not valued at $0.">{d.val.unitsUnknown.toLocaleString()} {d.val.unitsUnknown === 1 ? "item" : "items"}</Line>
        {d.val.units > 0 && (
          <details className="mt-2" open={invPage > 1} id="inventory"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Item by item ({d.val.units.toLocaleString("en-US")})</summary>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[24rem] text-sm"><tbody>{d.val.rows.map((r) => (
                <tr key={r.item_code} className="border-t border-taupe-soft/60"><td className="py-1.5 pr-2"><Link className="hover:underline" href={`/inventory/${r.item_code}`}>{r.item_code}</Link> <span className="text-charcoal-soft">{r.display_name}</span></td>
                  <td className="py-1.5 pr-2"><CostBadge status={r.cost_status} /></td><td className="py-1.5 text-right"><Money cents={r.cost_cents} /></td></tr>))}</tbody></table>
            </div>
            <Pager base="/money/reports" page={invPage} pages={Math.max(1, Math.ceil(d.val.units / INV_PAGE))} total={d.val.units} pageSize={INV_PAGE} name="inv" noun="item" params={{ period: p.kind, from: p.kind === "custom" ? p.from : null, to: p.kind === "custom" ? p.to : null }} />
          </details>
        )}
        {/* file downloads from a route handler: plain links are correct */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <p className="mt-2 text-sm"><a className="underline" href="/api/money/export/inventory">Download the full inventory list (CSV)</a></p>
      </Card>

      <SectionTitle>For my accountant</SectionTitle>
      <Card>
        <p className="text-sm text-charcoal-soft">Spreadsheet files of everything recorded. Unknown costs are left blank in these files, never filled in as zero.</p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a href="/api/money/export/everything" className="mt-3 flex h-14 items-center justify-center rounded-full bg-charcoal px-6 text-lg font-medium text-ivory">Download everything for my accountant (.zip)</a>
        <ul className="mt-3 grid gap-2 sm:grid-cols-2">{EXPORT_NAMES.map((n) => <li key={n}><a href={`/api/money/export/${n}`} className="flex min-h-11 items-center rounded-2xl border border-taupe-soft px-4 text-sm hover:bg-ivory-deep">{EXPORT_TITLES[n]} (CSV)</a></li>)}</ul>
        {!d.settings.reviewed_with_accountant && <div className="mt-3"><Notice tone="blush">These are your own management records. <Link className="underline" href="/money/method">See how costs are counted</Link> and go over it with your accountant.</Notice></div>}
      </Card>
    </div>
  );
}
