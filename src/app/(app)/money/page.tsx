import Link from "next/link";
import { requireFin } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { Card, CardTitle, LinkButton, Money, Notice, PageHeader, SectionTitle, Stat } from "@/components/ui";
import { dashboard, resolvePeriod, trend } from "@/server/accounting";
import { Line, MoneyNav, PeriodSwitcher, Provisional, ReportLabel } from "./_ui/bits";
import { TrendChart } from "./_ui/trend-chart";

export const metadata = { title: "Money" };

export default async function MoneyPage({ searchParams }: { searchParams: Promise<{ period?: string; from?: string; to?: string }> }) {
  const ctx = await requireFin();
  const p = resolvePeriod(await searchParams);
  const { d, t } = await ctx.db(async (tx) => ({ d: await dashboard(tx, p.period), t: await trend(tx, p.period) }));
  const s = d.summary, inv = d.inventory, cash = d.cash;
  const noCost = inv.unitsCostUnknown;
  return (
    <div>
      <PageHeader title="Money" subtitle="Am I making money?" />
      <MoneyNav current="/money" />
      <PeriodSwitcher base="/money" kind={p.kind} from={p.from} to={p.to} />
      <div className="mb-3"><ReportLabel reviewed={d.settings.reviewed_with_accountant} /></div>
      {s.provisional && <div className="mb-4"><Provisional reasons={s.provisionalReasons} /></div>}

      {s.salesCount === 0 && cash.purchasesCents === 0 && cash.expensesCents === 0 ? (
        <Card className="mb-4"><p className="font-display text-xl">Nothing recorded for {p.label.toLowerCase()} yet</p><p className="mt-1 text-charcoal-soft">Record a sale or a purchase and this page fills in.</p>
          <div className="mt-3 flex flex-wrap gap-2"><LinkButton href="/sales/new">Record a sale</LinkButton><LinkButton variant="secondary" href="/purchases/new">Record a purchase</LinkButton></div></Card>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Money kept from buyers" value={<Money cents={s.revenueCents} />} sub={`${s.salesCount} ${s.salesCount === 1 ? "sale" : "sales"}, after discounts and refunds`} href="/sales" />
        <Stat label="After item costs" value={<Money cents={s.grossProfitCents} />} sub={s.unknownCostSales ? `Overstated: ${s.unknownCostSales} sold with cost unknown` : "Gross profit"} tone={s.grossProfitCents < 0 ? "rose" : undefined} />
        <Stat label="After fees and shipping" value={<Money cents={s.contributionCents} />} sub="What selling actually earned" tone={s.contributionCents < 0 ? "rose" : "sage"} />
        <Stat label="After business expenses" value={<Money cents={s.operatingProfitCents} />} sub="Operating profit" tone={s.operatingProfitCents < 0 ? "rose" : "sage"} href="/money/reports" />
      </div>

      <SectionTitle>How it&apos;s trending</SectionTitle>
      <Card><TrendChart points={t.points} unit={t.unit} /></Card>

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardTitle>Cash in and out</CardTitle>
          <p className="mb-1 text-sm text-charcoal-soft">From what&apos;s been recorded for {p.label.toLowerCase()}. Cash is different from profit: buying inventory uses cash now, but only counts against profit when each item sells.</p>
          <Line label="Payouts received">+<Money cents={cash.payoutsCents} /></Line>
          <Line label="Spent on inventory" sub={cash.purchasesUnknown ? `Plus ${cash.purchasesUnknown} ${cash.purchasesUnknown === 1 ? "purchase" : "purchases"} with an unknown amount, not included` : undefined}>-<Money cents={cash.purchasesCents} /></Line>
          <Line label="Business expenses">-<Money cents={cash.expensesCents} /></Line>
          <Line label="My own money in, less taken out">{cash.ownerNetCents >= 0 ? "+" : "-"}<Money cents={Math.abs(cash.ownerNetCents)} /></Line>
          <Line label="Net cash movement" strong><span className={cash.netCashCents < 0 ? "text-rose" : ""}>{cash.netCashCents < 0 ? "-" : ""}<Money cents={Math.abs(cash.netCashCents)} /></span></Line>
          {cash.purchasesUnknown > 0 && <p className="mt-1 text-xs text-taupe-deep">Provisional: cash spent is understated until those purchase amounts are known.</p>}
        </Card>

        <Card>
          <CardTitle>Inventory on hand, at cost</CardTitle>
          <p className="mb-1 text-sm text-charcoal-soft">As of today. {inv.units.toLocaleString()} {inv.units === 1 ? "item" : "items"} on hand.</p>
          <Line label="Items with a known cost" sub={`${(inv.unitsCostKnown + inv.unitsCostEstimated).toLocaleString()} items${inv.unitsCostEstimated ? `, ${inv.unitsCostEstimated.toLocaleString()} of them a best guess` : ""}`}><Money cents={inv.costKnownCents} /></Line>
          <Line label="Items with cost unknown" sub={noCost ? "Not included above. They are not counted as $0." : undefined}>{noCost ? <span>{noCost.toLocaleString()} {noCost === 1 ? "item" : "items"}</span> : <span>None</span>}</Line>
          {noCost > 0 && <div className="mt-2"><Notice tone="amber">The real value of your inventory is higher than <Money cents={inv.costKnownCents} /> by whatever those {noCost.toLocaleString()} {noCost === 1 ? "item" : "items"} cost. <Link href="/purchases/costs" className="font-medium underline">Sort out costs</Link></Notice></div>}
        </Card>

        <Card>
          <CardTitle>Marketplaces still owe me</CardTitle>
          <p className="mb-1 text-sm text-charcoal-soft">Sales less fees and shipping, minus payouts recorded so far. An estimate, all time.</p>
          {d.receivables.length === 0 ? <p className="py-2 text-charcoal-soft">Nothing to show yet. This fills in once you have marketplace sales or payouts.</p> : (
            <>
              {d.receivables.map((r) => <Line key={r.channel_id ?? "none"} label={r.name ?? "Marketplace"} sub={`Earned ${fmtCents(Number(r.earned))}, paid out ${fmtCents(Number(r.paid))}`}>{Number(r.outstanding) < 0 ? "-" : ""}<Money cents={Math.abs(Number(r.outstanding))} /></Line>)}
              <Line label="Total outstanding" strong>{d.receivablesCents < 0 ? "-" : ""}<Money cents={Math.abs(d.receivablesCents)} /></Line>
              {d.receivables.some((r) => Number(r.outstanding) < 0) && <p className="mt-1 text-xs text-taupe-deep">A negative amount usually means a payout was recorded before its sales were.</p>}
            </>
          )}
          <div className="mt-2"><Link href="/money/payouts" className="text-sm underline">Record a payout</Link></div>
        </Card>

        <Card>
          <CardTitle>Bank lines to match</CardTitle>
          <p className="mt-1 font-display text-3xl tabular-nums">{d.unreconciled.toLocaleString()}</p>
          <p className="text-sm text-charcoal-soft">{d.unreconciled === 0 ? "Nothing waiting. Import a bank or card file to check your records against it." : "imported bank or card lines haven't been matched to a purchase, expense or payout yet."}</p>
          <div className="mt-3 flex flex-wrap gap-2">{d.unreconciled > 0 && <LinkButton size="sm" href="/money/bank/match">Match them</LinkButton>}<LinkButton size="sm" variant="secondary" href="/money/bank">Import a file</LinkButton></div>
        </Card>
      </div>
    </div>
  );
}
