import Link from "next/link";
import { can, requireFin } from "@/lib/auth";
import { Badge, Card, CardTitle, EmptyState, Field, Input, Money, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { channelOptions, listTaxRemittancesPage, resolvePeriod, salesTaxByChannel } from "@/server/accounting";
import { salesTaxSummary } from "@/server/reports";
import { saveSalesTaxSettingsAction, saveTaxRemittanceAction, setRemitsTaxAction } from "../actions";
import { ActionForm, Submit } from "../_ui/action-form";
import { Line, MoneyNav, Pager, PeriodSwitcher } from "../_ui/bits";
import { fmtDay, today } from "../_ui/format";

export const metadata = { title: "Sales tax" };

export default async function SalesTaxPage({ searchParams }: { searchParams?: Promise<{ period?: string; from?: string; to?: string; page?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const p = resolvePeriod(sp);
  const { tax, byChannel, channels, paid } = await ctx.db(async (tx) => ({ tax: await salesTaxSummary(tx, p.period), byChannel: await salesTaxByChannel(tx, p.period), channels: await channelOptions(tx), paid: await listTaxRemittancesPage(tx, { page: sp.page }) }));
  const write = can(ctx, "finance");
  const on = tax.settings.track;
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Sales tax" subtitle="Tax collected from buyers. It is never income." back="/money" />
      <MoneyNav current="/money/tax" />
      <div className="mb-4"><Notice tone="blush" title="This screen keeps count. It doesn't give tax advice.">Whether you owe sales tax, where, and how much depends on rules this app doesn&apos;t know. Ask your accountant whether each marketplace collects and remits sales tax for you, then mark it below.</Notice></div>

      <Card>
        <CardTitle>Track sales tax</CardTitle>
        {write ? (
          <ActionForm action={saveSalesTaxSettingsAction} className="mt-2 space-y-3">
            <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl border border-taupe-soft bg-paper p-3"><input type="checkbox" name="track" defaultChecked={on} className="h-5 w-5 accent-[#33302d]" />
              <span>Keep track of sales tax I collect<span className="block text-sm text-charcoal-soft">Adds a sales tax box when recording a sale, and a running total here and on the Money page.</span></span></label>
            <Field label="My own note" hint="For example what your accountant told you, or your filing schedule"><Input name="note" defaultValue={tax.settings.note ?? ""} maxLength={500} /></Field>
            <Submit variant="secondary" className="w-full">Save</Submit>
          </ActionForm>
        ) : <p className="mt-1 text-charcoal-soft">{on ? "Tracking is on." : "Tracking is off."}{tax.settings.note ? ` Note: ${tax.settings.note}` : ""}</p>}
      </Card>

      <SectionTitle>Tax you may owe</SectionTitle>
      <Card>
        <p className="text-sm text-charcoal-soft">A running total since you started: sales tax collected where the marketplace does <em>not</em> send it in for you, less what you&apos;ve sent in yourself. It works like money you&apos;re holding for someone else.</p>
        <Line label="Collected on sales where I send it in" sub="All time, after tax refunded to buyers"><Money cents={tax.allTime.mayOweCollectedCents} /></Line>
        <Line label="Sent in by me" indent>-<Money cents={tax.allTime.remittedCents} /></Line>
        <Line label="Tax you may owe" strong><span className={tax.allTime.balanceCents < 0 ? "text-rose" : undefined}>{tax.allTime.balanceCents < 0 ? "-" : ""}<Money cents={Math.abs(tax.allTime.balanceCents)} /></span></Line>
        {tax.allTime.marketplaceHandledCents !== 0 && <Line label="Collected where the marketplace sends it in" sub="Left out of the total above, because you marked those marketplaces below"><Money cents={tax.allTime.marketplaceHandledCents} /></Line>}
        {tax.allTime.unknownSales > 0 && <div className="mt-2"><Notice tone="amber">{tax.allTime.unknownSales} {tax.allTime.unknownSales === 1 ? "sale has" : "sales have"} no sales tax amount recorded (unknown, not $0), so this total may be too low. Open the sale and add it under Correct this sale.</Notice></div>}
        {tax.allTime.balanceCents < 0 && <p className="mt-1 text-xs text-taupe-deep">A negative amount means more was sent in than is recorded as collected. Check that sales tax is entered on your sales.</p>}
      </Card>

      <SectionTitle>Collected in a period</SectionTitle>
      <PeriodSwitcher base="/money/tax" kind={p.kind} from={p.from} to={p.to} />
      <Card>
        <Line label="Sales tax collected (not income)" sub={tax.period.unknownSales ? `${tax.period.unknownSales} ${tax.period.unknownSales === 1 ? "sale" : "sales"} with the amount unknown` : undefined}><Money cents={tax.period.collectedCents} /></Line>
        <Line label="Of that, where the marketplace sends it in" indent><Money cents={tax.period.marketplaceHandledCents} /></Line>
        <Line label="Of that, tax you may owe" indent><Money cents={tax.period.mayOweCents} /></Line>
        <Line label="Sent in by me in this period"><Money cents={tax.period.remittedCents} /></Line>
        {byChannel.length > 0 && (
          <div className="mt-2 border-t border-taupe-soft/60 pt-2">
            {byChannel.map((c) => <Line key={c.channelId ?? "direct"} label={c.name} sub={`${c.sales} ${c.sales === 1 ? "sale" : "sales"}${c.unknownSales ? `, ${c.unknownSales} with tax unknown` : ""}${c.remits ? " · marketplace sends it in" : ""}`} indent><Money cents={c.collectedCents} /></Line>)}
          </div>
        )}
      </Card>

      <SectionTitle>Who sends the tax in?</SectionTitle>
      <Card>
        <p className="text-sm text-charcoal-soft">Ask your accountant whether the marketplace collects and remits for you. Turn it on for the ones that do, and their sales leave the &quot;tax you may owe&quot; total. Nothing here is decided for you.</p>
        <ul className="mt-2 divide-y divide-taupe-soft/60">
          {channels.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div><span className="font-medium">{c.name}</span> <Badge tone={c.marketplace_remits_tax ? "sage" : "neutral"}>{c.marketplace_remits_tax ? "Marketplace sends it in" : "I send it in"}</Badge></div>
              {write && <ActionForm action={setRemitsTaxAction.bind(null, c.id)}><input type="hidden" name="remits" value={c.marketplace_remits_tax ? "no" : "yes"} />
                <Submit variant="secondary" size="sm">{c.marketplace_remits_tax ? "Change to: I send it in" : "Change to: marketplace sends it in"}</Submit></ActionForm>}
            </li>))}
        </ul>
      </Card>

      <SectionTitle>Tax I&apos;ve sent in</SectionTitle>
      {write && (
        <Card>
          <CardTitle>Record a payment</CardTitle>
          <ActionForm action={saveTaxRemittanceAction.bind(null, null)} className="mt-2 space-y-3" resetOnSuccess>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Amount"><Input name="amount" inputMode="decimal" placeholder="0.00" required /></Field>
              <Field label="Date paid"><Input type="date" name="paid_on" required defaultValue={today()} max={today()} /></Field>
            </div>
            <Field label="What it covered" hint="Optional. For example: January to March"><Input name="period_note" maxLength={120} /></Field>
            <Field label="Note" hint="Optional"><Input name="note" maxLength={300} /></Field>
            <Submit className="w-full">Add payment</Submit>
          </ActionForm>
          <p className="mt-2 text-xs text-taupe-deep">Sending in tax you collected isn&apos;t a business expense, so it doesn&apos;t change profit. If the payment is in an imported bank file, you can also mark that bank line as &quot;Sales tax I sent in&quot; under <Link className="underline" href="/money/bank/match">Match bank lines</Link>.</p>
        </Card>
      )}
      {paid.total === 0 ? <div className="mt-3"><EmptyState title="No payments recorded" body="When you send collected sales tax to the state, add it here so the running total stays right." /></div> : (
        <ul className="mt-3 space-y-2">{paid.rows.map((r) => (
          <li key={r.id} className="flex items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3">
            <div className="min-w-0 flex-1"><div className="font-medium"><Money cents={Number(r.amount_cents)} /></div><div className="text-sm text-charcoal-soft">{fmtDay(r.paid_on)}{r.period_note ? ` · ${r.period_note}` : ""}{r.note ? ` · ${r.note}` : ""}</div></div>
            {write && <ActionForm action={saveTaxRemittanceAction.bind(null, r.id)}><Submit name="intent" value="delete" variant="ghost" size="sm" confirm="Delete this payment? Any bank line matched to it goes back to waiting.">Delete</Submit></ActionForm>}
          </li>))}</ul>
      )}
      <Pager base="/money/tax" page={paid.page} pages={paid.pages} total={paid.total} pageSize={paid.pageSize} noun="payment" params={{ period: p.kind, from: p.kind === "custom" ? p.from : null, to: p.kind === "custom" ? p.to : null }} />
    </div>
  );
}
