import { requireFin } from "@/lib/auth";
import { fmtCents, parseCents } from "@/lib/money";
import { Button, Card, CardTitle, EmptyState, Field, Input, LinkButton, Notice, PageHeader, Select } from "@/components/ui";
import { agingSummary, channelFeeList, liquidationScenario, onHandFacets, SCENARIO_CAP, scenarioItems, type ScenarioResult } from "@/server/aging";

export const metadata = { title: "Ways to clear inventory" };

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULTS = [
  { label: "Live show", mode: "percent", value: "60", ship: "" },
  { label: "Wholesale lot", mode: "price", value: "5.00", ship: "" },
  { label: "Donate", mode: "price", value: "0", ship: "" },
];

/** A calculator only. It reads inventory and shows estimates; it never changes a price, a listing or an item. */
export default async function LiquidationPage({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await requireFin();
  const sp = await searchParams;
  const tickedAll = (Array.isArray(sp.item) ? sp.item : sp.item ? [sp.item] : []).filter((x) => UUID.test(x));
  const ids = tickedAll.slice(0, 500);
  const pick = { bucket: one(sp.bucket), category: one(sp.category), brand: one(sp.brand) };

  const { summary, facets, channels, set } = await ctx.db(async (tx) => {
    const summary = await agingSummary(tx, true);
    const bucket = summary.find((b) => b.key === pick.bucket) ?? null;
    // every item in the chosen set goes into the math (only its cost and price are read); `set.total` is the true size of the set
    const set = await scenarioItems(tx, ids.length ? { ids } : { bucket, category: pick.category || null, brand: pick.brand || null });
    return { summary, facets: await onHandFacets(tx), channels: await channelFeeList(tx), set };
  });
  const items = set.items;
  const scItems = items.map((i) => ({ cost_cents: i.cost_cents ?? null, price_cents: i.price_cents }));
  const partial = set.total > items.length;
  const whatnot = channels.find((c) => c.key === "whatnot");

  const cols = [1, 2, 3].map((n) => {
    const d = DEFAULTS[n - 1];
    const touched = sp[`l${n}`] !== undefined;
    const label = touched ? one(sp[`l${n}`]) : d.label;
    const mode = (touched ? one(sp[`m${n}`]) : d.mode) === "percent" ? "percent" as const : "price" as const;
    const value = touched ? one(sp[`v${n}`]) : d.value;
    const channelId = touched ? one(sp[`c${n}`]) : n === 1 ? whatnot?.id ?? "" : "";
    const ship = touched ? one(sp[`h${n}`]) : d.ship;
    const ch = channels.find((c) => c.id === channelId) ?? null;
    const shipCents = parseCents(ship) ?? 0;
    let result: ScenarioResult | null = null, problem: string | null = null;
    if (label.trim()) {
      if (mode === "percent") {
        const p = Number(value);
        if (!Number.isFinite(p) || p < 0 || p > 500) problem = "Enter a percent, like 60.";
        else result = liquidationScenario(scItems, { label, mode, percentBp: Math.round(p * 100), fees: ch, shippingPerItemCents: shipCents });
      } else {
        const c = parseCents(value);
        if (c === null || c < 0) problem = "Enter a price, like 12.00.";
        else result = liquidationScenario(scItems, { label, mode, priceCents: c, fees: ch, shippingPerItemCents: shipCents });
      }
    }
    return { n, label, mode, value, channelId, ship, ch, result, problem };
  });
  const active = cols.filter((c) => c.result);
  const unknownCost = scItems.filter((i) => i.cost_cents === null).length;
  const knownCost = scItems.reduce((s, i) => s + (i.cost_cents ?? 0), 0);
  const rows: [string, (r: ScenarioResult) => React.ReactNode][] = [
    ["Items", (r) => `${r.units}${r.unitsNoPrice ? ` (${r.unitsNoPrice} left out: no price)` : ""}`],
    ["What you paid (known)", (r) => `${fmtCents(r.knownCostCents)}${r.unknownCostUnits ? ` + ${r.unknownCostUnits} unknown` : ""}`],
    ["Expected sales", (r) => fmtCents(r.revenueCents)],
    ["Estimated fees", (r) => (r.feesCents ? `−${fmtCents(r.feesCents)}` : fmtCents(0))],
    ["Shipping you pay", (r) => (r.shippingCents ? `−${fmtCents(r.shippingCents)}` : fmtCents(0))],
    ["You'd get back", (r) => <span className="font-semibold">{fmtCents(r.recoveryCents)}</span>],
    ["Profit or loss", (r) => r.profitCents === null ? <span className="italic text-taupe-deep">Unknown (no costs)</span> : <span className="font-semibold">{r.profitCents < 0 ? `loss of ${fmtCents(-r.profitCents)}` : `profit of ${fmtCents(r.profitCents)}`}{r.unknownCostUnits ? "*" : ""}</span>],
    ["Share of cost recovered", (r) => r.recoveryPctBp === null ? <span className="italic text-taupe-deep">Unknown</span> : `${Math.round(r.recoveryPctBp / 100)}%${r.unknownCostUnits ? "*" : ""}`],
  ];

  return (
    <div>
      <PageHeader title="Ways to clear inventory" subtitle="Try up to three what-ifs side by side. These are estimates to help you decide. Nothing here changes a price or lists anything." back="/aging" />

      <form method="get" action="/aging/liquidation">
        <Card>
          <CardTitle>Which items?</CardTitle>
          {ids.length > 0 ? (
            <>
              <p className="mt-2 text-charcoal-soft">The {items.length} {items.length === 1 ? "item" : "items"} you ticked{ids.length > items.length ? ` (${ids.length - items.length} of them ${ids.length - items.length === 1 ? "is" : "are"} no longer on hand, so ${ids.length - items.length === 1 ? "it is" : "they are"} left out)` : ""}.</p>
              {tickedAll.length > ids.length && <p className="mt-1 text-sm text-taupe-deep">Only the first 500 of the {tickedAll.length.toLocaleString("en-US")} ticked items are included here. Choose by age, category or brand instead to cover more.</p>}
              {ids.map((id) => <input key={id} type="hidden" name="item" value={id} />)}
              <div className="mt-2"><LinkButton href="/aging/liquidation" variant="ghost" size="sm">Choose a different set</LinkButton></div>
            </>
          ) : (
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <Field label="How long it's been here"><Select name="bucket" defaultValue={pick.bucket}><option value="">Any age</option>{summary.map((b) => <option key={b.key} value={b.key}>{b.label} ({b.count})</option>)}</Select></Field>
              <Field label="Category"><Select name="category" defaultValue={pick.category}><option value="">Any category</option>{facets.categories.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
              <Field label="Brand"><Select name="brand" defaultValue={pick.brand}><option value="">Any brand</option>{facets.brands.map((b) => <option key={b} value={b}>{b}</option>)}</Select></Field>
            </div>
          )}
          <p className="mt-3 text-sm text-charcoal-soft">{items.length.toLocaleString()} {items.length === 1 ? "item" : "items"} · you paid {fmtCents(knownCost)}{unknownCost ? ` for the ${items.length - unknownCost} with a known cost; ${unknownCost} have no cost yet` : ""}</p>
          {partial && <div className="mt-2"><Notice tone="amber" title={`These figures cover ${SCENARIO_CAP.toLocaleString("en-US")} of ${set.total.toLocaleString("en-US")} items`}>That set is larger than this page can work through at once, so the what-ifs below use the {SCENARIO_CAP.toLocaleString("en-US")} that have waited longest. Narrow it by age, category or brand to cover a whole set.</Notice></div>}
          {(facets.moreBrands || facets.moreCategories) && <p className="mt-2 text-xs text-taupe-deep">The brand and category lists show the first 300 in alphabetical order.</p>}
        </Card>

        <div className="mt-4 grid gap-3 lg:grid-cols-3">
          {cols.map((c) => (
            <Card key={c.n}>
              <CardTitle>What-if {c.n}</CardTitle>
              <div className="mt-3 space-y-3">
                <Field label="Name" hint="Clear the name to leave this one out."><Input name={`l${c.n}`} defaultValue={c.label} maxLength={40} /></Field>
                <Field label="Each item sells for"><Select name={`m${c.n}`} defaultValue={c.mode}><option value="percent">A percent of its current price</option><option value="price">The same price each</option></Select></Field>
                <Field label="Percent or price" hint="60 means 60% of the current price. 12.00 means $12 each."><Input name={`v${c.n}`} defaultValue={c.value} inputMode="decimal" /></Field>
                <Field label="Where it would sell" hint={c.ch ? (c.ch.fees_verified ? "Uses the fees you entered for it." : "Fees for this one aren't confirmed yet, so the fee estimate may be off.") : "No fees are subtracted."}>
                  <Select name={`c${c.n}`} defaultValue={c.channelId}><option value="">No marketplace fees</option>{channels.map((ch) => <option key={ch.id} value={ch.id}>{ch.name}</option>)}</Select></Field>
                <Field label="Shipping you'd pay per item"><Input name={`h${c.n}`} defaultValue={c.ship} inputMode="decimal" placeholder="0.00" /></Field>
                {c.problem && <p role="alert" className="rounded-2xl bg-rose-soft px-4 py-2 text-sm text-rose">{c.problem}</p>}
              </div>
            </Card>
          ))}
        </div>
        <Button type="submit" size="lg" className="mt-4 w-full sm:w-auto">Work it out</Button>
      </form>

      <h2 className="mb-2 mt-8 font-display text-xl">Side by side</h2>
      {items.length === 0 ? <EmptyState title="No items in that set" body="Choose a different age, category or brand above." /> : active.length === 0 ? <p className="text-charcoal-soft">Name at least one what-if above.</p> : (
        <>
          <Notice tone="amber" title="Estimates, not promises">Based on the prices and fees entered so far. Real sale prices, fees and shipping will differ.</Notice>
          <Card className="mt-3 overflow-x-auto p-0">
            <table className="w-full min-w-[30rem] text-left">
              <caption className="sr-only">Comparison of what-if scenarios</caption>
              <thead><tr className="border-b border-taupe-soft"><th className="p-3 text-sm font-medium text-taupe-deep"><span className="sr-only">Measure</span></th>{active.map((c) => <th key={c.n} scope="col" className="p-3 font-display text-lg font-normal">{c.label}</th>)}</tr></thead>
              <tbody>
                {rows.map(([label, cell]) => (
                  <tr key={label} className="border-b border-taupe-soft/60 last:border-0"><th scope="row" className="p-3 text-sm font-medium text-charcoal-soft">{label}</th>{active.map((c) => <td key={c.n} className="p-3 tabular-nums">{cell(c.result!)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </Card>
          {active.some((c) => c.result!.unknownCostUnits > 0) && <p className="mt-2 text-sm text-charcoal-soft">* Profit and share recovered only count the items whose cost is known, so an unknown cost never makes a what-if look better than it is.</p>}
          {active.some((c) => c.ch && c.ch.fee_percent_bp === 0 && c.ch.processing_percent_bp === 0) && <p className="mt-2 text-sm text-charcoal-soft">A marketplace you chose has no fees entered yet, so its fee estimate is zero. Enter its fees under Where I Sell for a better estimate.</p>}
        </>
      )}
    </div>
  );
}
