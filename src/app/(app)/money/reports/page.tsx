import Link from "next/link";
import { requireFin } from "@/lib/auth";
import { Card, CardTitle, Money, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { EXPORT_NAMES, EXPORT_TITLES, accountingSettings, inventoryValuation, managementReport, profitBy, purchasesVsSales, resolvePeriod, type ProfitDimension, type ProfitRow } from "@/server/accounting";
import { cashSummary } from "@/server/reports";
import { CostBadge, Line, MoneyNav, PeriodSwitcher, Provisional, ReportLabel } from "../_ui/bits";

export const metadata = { title: "Reports" };

const DIMS: { key: ProfitDimension; title: string; col: string }[] = [
  { key: "channel", title: "By where it sold", col: "Where sold" }, { key: "supplier", title: "By supplier", col: "Supplier" }, { key: "brand", title: "By brand", col: "Brand" },
  { key: "category", title: "By category", col: "Category" }, { key: "show", title: "By live show", col: "Live show" },
];
const Neg = ({ cents }: { cents: number }) => <span className={cents < 0 ? "text-rose" : undefined}>{cents < 0 ? "-" : ""}<Money cents={Math.abs(cents)} /></span>;

function ProfitTable({ title, col, rows }: { title: string; col: string; rows: ProfitRow[] }) {
  const any = rows.some((r) => r.unknownCostSales > 0);
  return (
    <Card className="mt-3">
      <CardTitle>{title}</CardTitle>
      {rows.length === 0 ? <p className="mt-1 text-charcoal-soft">No sales in this period.</p> : (
        <div className="-mx-1 mt-2 overflow-x-auto">
          <table className="w-full min-w-[30rem] text-sm">
            <thead className="text-left text-xs uppercase tracking-wide text-taupe-deep"><tr><th className="px-1 py-1 font-medium">{col}</th><th className="px-1 py-1 text-right font-medium">Sold</th><th className="px-1 py-1 text-right font-medium">Kept from buyers</th><th className="px-1 py-1 text-right font-medium">Item cost</th><th className="px-1 py-1 text-right font-medium">Fees + shipping</th><th className="px-1 py-1 text-right font-medium">Profit</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.key ?? "none"} className="border-t border-taupe-soft/60">
                <td className="px-1 py-1.5">{r.label}{r.unknownCostSales > 0 && <span className="text-taupe-deep" title="Includes sales with cost unknown"> *</span>}</td>
                <td className="px-1 py-1.5 text-right tabular-nums">{r.salesCount}</td>
                <td className="px-1 py-1.5 text-right"><Neg cents={r.revenueCents} /></td>
                <td className="px-1 py-1.5 text-right"><Money cents={r.cogsKnownCents} />{r.unknownCostSales > 0 && <div className="text-xs text-taupe-deep">+ {r.unknownCostSales} unknown</div>}</td>
                <td className="px-1 py-1.5 text-right"><Money cents={r.feesCents + r.shippingCostCents} /></td>
                <td className="px-1 py-1.5 text-right font-medium"><Neg cents={r.contributionCents} /></td>
              </tr>))}</tbody>
          </table>
        </div>
      )}
      {any && <p className="mt-2 text-xs text-taupe-deep">* Includes sales whose item cost is unknown. Their cost isn&apos;t in &quot;Item cost&quot;, so profit on that row is overstated.</p>}
    </Card>
  );
}

export default async function ReportsPage({ searchParams }: { searchParams: Promise<{ period?: string; from?: string; to?: string }> }) {
  const ctx = await requireFin();
  const p = resolvePeriod(await searchParams);
  const d = await ctx.db(async (tx) => {
    const by: Record<string, ProfitRow[]> = {};
    for (const dim of DIMS) by[dim.key] = await profitBy(tx, dim.key, p.period);
    return { rep: await managementReport(tx, p.period), by, val: await inventoryValuation(tx, 200), months: await purchasesVsSales(tx, p.period), cash: await cashSummary(tx, p.period), settings: await accountingSettings(tx) };
  });
  const s = d.rep.summary;
  const expenses = d.rep.expenses.filter((e) => e.cents > 0);
  return (
    <div>
      <PageHeader title="Reports" subtitle={`Profit and loss for ${p.label.toLowerCase()}`} />
      <MoneyNav current="/money/reports" />
      <PeriodSwitcher base="/money/reports" kind={p.kind} from={p.from} to={p.to} />
      <div className="mb-3"><ReportLabel reviewed={d.settings.reviewed_with_accountant} /></div>
      {s.provisional && <div className="mb-4"><Provisional reasons={s.provisionalReasons} /></div>}

      <Card>
        <CardTitle>Profit and loss</CardTitle>
        <p className="text-sm text-charcoal-soft">{p.kind === "all" ? "All time" : `${p.from} to ${p.to}`} · {s.salesCount} {s.salesCount === 1 ? "sale" : "sales"}</p>
        <Line label="Sales at the price sold"><Money cents={s.grossSalesCents} /></Line>
        <Line label="Discounts given" indent>-<Money cents={s.discountsCents} /></Line>
        <Line label="Shipping buyers paid" indent>+<Money cents={s.shippingChargedCents} /></Line>
        <Line label="Refunds" indent>-<Money cents={s.refundsCents} /></Line>
        <Line label="Money kept from buyers" sub="Revenue" strong><Neg cents={s.revenueCents} /></Line>
        <Line label="Cost of the items sold" indent sub={s.unknownCostSales ? `Known costs only. ${s.unknownCostSales} sold ${s.unknownCostSales === 1 ? "item has" : "items have"} no known cost and ${s.unknownCostSales === 1 ? "is" : "are"} not included (not counted as $0).` : s.estimatedCostSales ? `${s.estimatedCostSales} of these use a best-guess cost` : undefined}>-<Money cents={s.cogsKnownCents} /></Line>
        <Line label="Gross profit" sub={s.unknownCostSales ? "Overstated until the missing costs are filled in" : undefined} strong><Neg cents={s.grossProfitCents} /></Line>
        <Line label="Marketplace and payment fees" indent sub={s.estimatedFeeSales ? `${s.estimatedFeeSales} ${s.estimatedFeeSales === 1 ? "sale uses" : "sales use"} estimated fees` : undefined}>-<Money cents={s.feesCents} /></Line>
        <Line label="Shipping I paid" indent>-<Money cents={s.shippingCostCents} /></Line>
        <Line label="Profit from selling" sub="Contribution profit" strong><Neg cents={s.contributionCents} /></Line>
        {expenses.length === 0 ? <Line label="Business expenses" indent>-<Money cents={0} /></Line> : expenses.map((e) => <Line key={e.key} label={e.label} indent>-<Money cents={e.cents} /></Line>)}
        <Line label="Operating profit" sub="After business expenses" strong><Neg cents={s.operatingProfitCents} /></Line>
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
        {d.val.rows.length > 0 && (
          <details className="mt-2"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Item by item{d.val.units > d.val.rows.length ? ` (first ${d.val.rows.length} of ${d.val.units.toLocaleString()}; the download has all of them)` : ""}</summary>
            <div className="max-h-96 overflow-auto">
              <table className="w-full min-w-[24rem] text-sm"><tbody>{d.val.rows.map((r) => (
                <tr key={r.item_code} className="border-t border-taupe-soft/60"><td className="py-1.5 pr-2"><Link className="hover:underline" href={`/inventory/${r.item_code}`}>{r.item_code}</Link> <span className="text-charcoal-soft">{r.display_name}</span></td>
                  <td className="py-1.5 pr-2"><CostBadge status={r.cost_status} /></td><td className="py-1.5 text-right"><Money cents={r.cost_cents} /></td></tr>))}</tbody></table>
            </div></details>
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
