import Link from "next/link";
import { requireFin } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { fmtDate } from "@/lib/time";
import { Card, CardTitle, LinkButton, Money, Notice, PageHeader, SectionTitle, Stat } from "@/components/ui";
import { dashboard, resolvePeriod, trend } from "@/server/accounting";
import { Line, MoneyNav, PeriodSwitcher, Provisional, ReportLabel, StatusBadge } from "./_ui/bits";
import { TrendChart } from "./_ui/trend-chart";

export const metadata = { title: "Money" };

const Signed = ({ cents }: { cents: number }) => <span className={cents < 0 ? "text-rose" : undefined}>{cents < 0 ? "-" : ""}<Money cents={Math.abs(cents)} /></span>;

export default async function MoneyPage({ searchParams }: { searchParams: Promise<{ period?: string; from?: string; to?: string }> }) {
  const ctx = await requireFin();
  const p = resolvePeriod(await searchParams);
  const { d, t } = await ctx.db(async (tx) => ({ d: await dashboard(tx, p.period), t: await trend(tx, p.period) }));
  const s = d.summary, inv = d.inventory, cash = d.cash, tax = d.salesTax;
  const noCost = inv.unitsCostUnknown;
  const span = p.kind === "all" ? "all time" : p.kind === "custom" ? `${fmtDate(p.from)} to ${fmtDate(p.to)}` : p.label.toLowerCase();
  const owedNow = d.reconciliation.reduce((a, r) => a + r.allTime.owedCents, 0);
  const paidIn = d.reconciliation.reduce((a, r) => a + r.period.paidCents, 0), earnedIn = d.reconciliation.reduce((a, r) => a + r.period.earnedCents, 0);
  return (
    <div>
      <PageHeader title="Money" subtitle="Am I making money?" />
      <MoneyNav current="/money" />
      <PeriodSwitcher base="/money" kind={p.kind} from={p.from} to={p.to} />
      <div className="mb-3 flex flex-wrap items-center gap-2"><StatusBadge c={s.completeness} /><ReportLabel reviewed={d.settings.reviewed_with_accountant} /></div>
      {s.provisional && <div className="mb-4"><Provisional reasons={s.provisionalReasons} status={s.completeness.status} /></div>}
      {d.openExceptions > 0 && (
        <div className="mb-4"><Notice tone="rose" title={`${d.openExceptions.toLocaleString("en-US")} ${d.openExceptions === 1 ? "thing needs" : "things need"} a look`}>
          The app couldn&apos;t tell what {d.openExceptions === 1 ? "it is" : "they are"}, so {d.openExceptions === 1 ? "it isn't" : "they aren't"} in any total yet. <Link href="/money/exceptions" className="font-medium underline">Open the review list</Link>
        </Notice></div>
      )}
      {d.writeOffsToConfirm > 0 && (
        <div className="mb-4"><Notice tone="blush">{d.writeOffsToConfirm.toLocaleString("en-US")} {d.writeOffsToConfirm === 1 ? "item is" : "items are"} marked donated, thrown away or damaged without a write-off entry. <Link href="/money/writeoffs" className="font-medium underline">Confirm {d.writeOffsToConfirm === 1 ? "it" : "them"}</Link></Notice></div>
      )}

      {s.salesCount === 0 && cash.purchasesCents === 0 && cash.expensesCents === 0 ? (
        <Card className="mb-4"><p className="font-display text-xl">Nothing recorded for {span} yet</p><p className="mt-1 text-charcoal-soft">Record a sale or a purchase and this page fills in.</p>
          <div className="mt-3 flex flex-wrap gap-2"><LinkButton href="/sales/new">Record a sale</LinkButton><LinkButton variant="secondary" href="/purchases/new">Record a purchase</LinkButton></div></Card>
      ) : null}

      <SectionTitle>1. What I earned from selling</SectionTitle>
      <p className="mb-2 text-sm text-charcoal-soft">Sales for {span}, counted on the day each one sold. This is earned, whether or not the money has reached you yet.</p>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Money kept from buyers" value={<Money cents={s.revenueCents} />} sub={`${s.salesCount} ${s.salesCount === 1 ? "sale" : "sales"}, after discounts and refunds${s.tipsCents ? `, with ${fmtCents(s.tipsCents)} in tips` : ""}`} href="/sales" />
        <Stat label="After item costs" value={<Money cents={s.grossProfitCents} />} sub={s.unknownCostSales ? `Overstated: ${s.unknownCostSales} sold with cost unknown` : "Gross profit"} tone={s.grossProfitCents < 0 ? "rose" : undefined} />
        <Stat label="After fees and shipping" value={<Money cents={s.contributionCents} />} sub="What selling actually earned" tone={s.contributionCents < 0 ? "rose" : "sage"} />
        <Stat label="After write-offs and expenses" value={<Money cents={s.operatingProfitCents} />} sub={<>Operating profit · {s.completeness.status}</>} tone={s.operatingProfitCents < 0 ? "rose" : "sage"} href="/money/reports" />
      </div>
      {(s.writeOffsCount > 0 || s.unboundSales > 0) && (
        <Card className="mt-3">
          {s.writeOffsCount > 0 && <Line label="Inventory written off" sub={`${s.writeOffsCount} ${s.writeOffsCount === 1 ? "item" : "items"} donated, thrown away, damaged or lost${s.writeOffsUnknownCount ? `. ${s.writeOffsUnknownCount} with cost unknown, not counted as $0` : ""}`}>-<Money cents={s.writeOffsKnownCents} /></Line>}
          {s.unboundSales > 0 && <Line label="Sold, waiting for the item to be scanned" sub="Their sale price is counted. Their cost is unknown until the actual item is picked.">{s.unboundSales} {s.unboundSales === 1 ? "sale" : "sales"}</Line>}
        </Card>
      )}

      <SectionTitle>How it&apos;s trending</SectionTitle>
      <Card><TrendChart points={t.points} unit={t.unit} />{t.truncated && <p className="mt-1 text-xs text-taupe-deep">Showing the most recent 60 {t.unit}s of this period.</p>}</Card>

      <SectionTitle>2. What marketplaces have paid me</SectionTitle>
      <Card>
        <CardTitle>Marketplaces still owe me</CardTitle>
        <p className="mb-1 text-sm text-charcoal-soft">For each marketplace: what you earned there after its fees and shipping, what it has paid out, and what is left. A payout is cash arriving for sales already counted above, never new income. These are estimates: marketplaces hold money back and time payouts their own way.</p>
        {d.reconciliation.length === 0 ? <p className="py-2 text-charcoal-soft">Nothing to show yet. This fills in once you have marketplace sales or payouts.</p> : (
          <div className="-mx-1 mt-2 overflow-x-auto">
            <table className="w-full min-w-[34rem] text-sm">
              <caption className="sr-only">Earned, paid out and still owed by marketplace</caption>
              <thead className="text-left text-xs uppercase tracking-wide text-taupe-deep">
                <tr><th rowSpan={2} className="px-1 py-1 align-bottom font-medium">Marketplace</th><th colSpan={4} className="px-1 pt-1 text-center font-medium">{p.kind === "all" ? "All time" : `This period (${span})`}</th><th colSpan={3} className="border-l border-taupe-soft px-1 pt-1 text-center font-medium">All time</th></tr>
                <tr><th className="px-1 py-1 text-right font-medium">Owed at start</th><th className="px-1 py-1 text-right font-medium">Earned</th><th className="px-1 py-1 text-right font-medium">Paid out</th><th className="px-1 py-1 text-right font-medium">Owed at end</th>
                  <th className="border-l border-taupe-soft px-1 py-1 text-right font-medium">Earned</th><th className="px-1 py-1 text-right font-medium">Paid out</th><th className="px-1 py-1 text-right font-medium">Still owed</th></tr>
              </thead>
              <tbody>
                {d.reconciliation.map((r) => (
                  <tr key={r.channel_id} className="border-t border-taupe-soft/60">
                    <td className="px-1 py-1.5">{r.name}{r.period.estimatedFeeSales > 0 && <div className="text-xs text-taupe-deep">{r.period.estimatedFeeSales} with estimated fees</div>}</td>
                    <td className="px-1 py-1.5 text-right"><Signed cents={r.period.owedAtStartCents} /></td><td className="px-1 py-1.5 text-right"><Signed cents={r.period.earnedCents} /></td>
                    <td className="px-1 py-1.5 text-right"><Signed cents={r.period.paidCents} /></td><td className="px-1 py-1.5 text-right font-medium"><Signed cents={r.period.owedAtEndCents} /></td>
                    <td className="border-l border-taupe-soft px-1 py-1.5 text-right"><Signed cents={r.allTime.earnedCents} /></td><td className="px-1 py-1.5 text-right"><Signed cents={r.allTime.paidCents} /></td><td className="px-1 py-1.5 text-right font-medium"><Signed cents={r.allTime.owedCents} /></td>
                  </tr>
                ))}
                <tr className="border-t border-taupe-soft font-semibold">
                  <td className="px-1 py-1.5">Total</td><td /><td className="px-1 py-1.5 text-right"><Signed cents={earnedIn} /></td><td className="px-1 py-1.5 text-right"><Signed cents={paidIn} /></td><td className="px-1 py-1.5 text-right"><Signed cents={d.receivablesAtPeriodEndCents} /></td>
                  <td className="border-l border-taupe-soft" /><td /><td className="px-1 py-1.5 text-right"><Signed cents={owedNow} /></td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
        {d.reconciliation.some((r) => r.allTime.owedCents < 0) && <p className="mt-1 text-xs text-taupe-deep">A negative amount usually means a payout was recorded before its sales were, or sales tax the marketplace passed along that isn&apos;t recorded on the sales.</p>}
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm"><Link href="/money/payouts" className="underline">Record a payout</Link><Link href="/money/adjustments" className="underline">Add a tip or adjustment</Link></div>
      </Card>

      <SectionTitle>3. Cash that actually moved</SectionTitle>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardTitle>Cash in and out</CardTitle>
          <p className="mb-1 text-sm text-charcoal-soft">From what&apos;s been recorded for {span}. Cash is different from profit: buying inventory uses cash now, but only counts against profit when each item sells.</p>
          <Line label="Payouts received" sub="Money marketplaces sent you">{cash.payoutsCents ? "+" : ""}<Money cents={cash.payoutsCents} /></Line>
          <Line label="Spent on inventory" sub={cash.purchasesUnknown ? `Plus ${cash.purchasesUnknown} ${cash.purchasesUnknown === 1 ? "purchase" : "purchases"} with an unknown amount, not included` : undefined}>{cash.purchasesCents ? "-" : ""}<Money cents={cash.purchasesCents} /></Line>
          <Line label="Business expenses">{cash.expensesCents ? "-" : ""}<Money cents={cash.expensesCents} /></Line>
          <Line label="My own money in, less taken out">{cash.ownerNetCents > 0 ? "+" : cash.ownerNetCents < 0 ? "-" : ""}<Money cents={Math.abs(cash.ownerNetCents)} /></Line>
          <Line label="Net cash movement" strong><Signed cents={cash.netCashCents} /></Line>
          {cash.purchasesUnknown > 0 && <p className="mt-1 text-xs text-taupe-deep">Provisional: cash spent is understated until those purchase amounts are known.</p>}
          {(cash.directSalesCents !== 0 || cash.salesTaxRemittedCents > 0) && (
            <div className="mt-3 rounded-2xl bg-ivory-deep p-3 text-sm">
              <p className="font-medium">Not in the total above</p>
              {cash.directSalesCents !== 0 && <Line label="Collected straight from buyers" sub="In-person and direct sales, with any sales tax collected. Left out of the total so it isn't counted twice if you also record the deposit as a payout."><Signed cents={cash.directSalesCents} /></Line>}
              {cash.salesTaxRemittedCents > 0 && <Line label="Sales tax I sent in">-<Money cents={cash.salesTaxRemittedCents} /></Line>}
              <Line label="Net cash movement including these" strong><Signed cents={cash.netCashWithDirectCents} /></Line>
            </div>
          )}
        </Card>

        <Card>
          <CardTitle>Bank lines to match</CardTitle>
          <p className="mt-1 font-display text-3xl tabular-nums">{d.unreconciled.toLocaleString("en-US")}</p>
          <p className="text-sm text-charcoal-soft">{d.unreconciled === 0 ? "Nothing waiting. Import a bank or card file to check your records against it." : "imported bank or card lines haven't been matched to a purchase, expense or payout yet."}</p>
          <div className="mt-3 flex flex-wrap gap-2">{d.unreconciled > 0 && <LinkButton size="sm" href="/money/bank/match">Match them</LinkButton>}<LinkButton size="sm" variant="secondary" href="/money/bank">Import a file</LinkButton></div>
        </Card>

        <Card>
          <CardTitle>Inventory on hand, at cost</CardTitle>
          <p className="mb-1 text-sm text-charcoal-soft">As of today. {inv.units.toLocaleString("en-US")} {inv.units === 1 ? "item" : "items"} on hand{inv.onHold ? `, ${inv.onHold.toLocaleString("en-US")} of them on hold` : ""}. Written-off and damaged items are not counted here.</p>
          <Line label="Items with a known cost" sub={`${(inv.unitsCostKnown + inv.unitsCostEstimated).toLocaleString("en-US")} items${inv.unitsCostEstimated ? `, ${inv.unitsCostEstimated.toLocaleString("en-US")} of them a best guess` : ""}`}><Money cents={inv.costKnownCents} /></Line>
          <Line label="Items with cost unknown" sub={noCost ? "Not included above. They are not counted as $0." : undefined}>{noCost ? <span>{noCost.toLocaleString("en-US")} {noCost === 1 ? "item" : "items"}</span> : <span>None</span>}</Line>
          {noCost > 0 && <div className="mt-2"><Notice tone="amber">The real value of your inventory is higher than <Money cents={inv.costKnownCents} /> by whatever those {noCost.toLocaleString("en-US")} {noCost === 1 ? "item" : "items"} cost. <Link href="/purchases/costs" className="font-medium underline">Sort out costs</Link></Notice></div>}
        </Card>

        {tax.settings.track && (
          <Card>
            <CardTitle>Sales tax collected (not income)</CardTitle>
            <p className="mb-1 text-sm text-charcoal-soft">Tax buyers paid on top of the price. It is never counted in the sales figures above.</p>
            <Line label={`Collected, ${span}`} sub={tax.period.unknownSales ? `${tax.period.unknownSales} ${tax.period.unknownSales === 1 ? "sale has" : "sales have"} no tax amount recorded` : undefined}><Money cents={tax.period.collectedCents} /></Line>
            <Line label="Tax you may owe, running total" sub="All time, less what you've sent in. Leaves out marketplaces you marked as sending it in for you." strong><Signed cents={tax.allTime.balanceCents} /></Line>
            <div className="mt-2"><Link href="/money/tax" className="text-sm underline">Sales tax details</Link></div>
          </Card>
        )}
      </div>
    </div>
  );
}
