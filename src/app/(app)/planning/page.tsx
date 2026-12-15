import Link from "next/link";
import { requireFin } from "@/lib/auth";
import { fmtCents, parseCents } from "@/lib/money";
import { Button, Card, CardTitle, Field, Input, Notice, PageHeader, Progress, SectionTitle, Select, Stat } from "@/components/ui";
import { UserError } from "@/server/core";
import { evaluatePurchase, getPurchasing, PICKER_CAP, planningPickers, RULES, similarItems, type Evaluation, type History } from "@/server/planning";
import { ActionForm } from "../_home/action-form";
import { saveBudgetAction } from "./actions";

export const metadata = { title: "Before I Buy" };

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pct = (bp: number | null) => (bp === null ? "Not enough history" : `${Math.round(bp / 100)}%`);
const Soft = ({ children }: { children: React.ReactNode }) => <span className="text-base italic text-taupe-deep">{children}</span>;

function HistoryCard({ title, h, empty }: { title: string; h: History; empty: string }) {
  return (
    <Card>
      <CardTitle>{title}</CardTitle>
      {h.unitsBought === 0 ? <p className="mt-2 text-charcoal-soft">{empty}</p> : (
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          <div><dt className="text-taupe-deep">Bought</dt><dd className="tabular-nums">{h.unitsBought.toLocaleString()}</dd></div>
          <div><dt className="text-taupe-deep">Sold</dt><dd className="tabular-nums">{h.unitsSold.toLocaleString()} ({pct(h.sellThroughBp)})</dd></div>
          <div><dt className="text-taupe-deep">Average profit each</dt><dd className="tabular-nums">{h.avgProfitCents === null ? "Not enough history" : `${fmtCents(h.avgProfitCents)} (${h.profitSales} sales with a known cost)`}</dd></div>
          <div><dt className="text-taupe-deep">Average days to sell</dt><dd className="tabular-nums">{h.avgDaysToSell === null ? "Not enough history" : `${Math.round(h.avgDaysToSell)} days`}</dd></div>
        </dl>
      )}
    </Card>
  );
}

/** Advice for the owner's own decision. Nothing typed here is saved, and nobody else is told about it. */
export default async function PlanningPage({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await requireFin();
  const sp = await searchParams;
  const f = { product: one(sp.product), brand: one(sp.brand), category: one(sp.category), supplier: one(sp.supplier), qty: one(sp.qty), cost: one(sp.cost), price: one(sp.price), pq: one(sp.pq).slice(0, 100), after: one(sp.after) };
  const match = { productId: UUID.test(f.product) ? f.product : null, brand: f.brand, category: f.category };
  const moreHref = (after: string | null) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ product: f.product, brand: f.brand, category: f.category, supplier: f.supplier, qty: f.qty, cost: f.cost, price: f.price, pq: f.pq, after: after ?? "" })) if (v) qs.set(k, v);
    return `/planning?${qs.toString()}#similar`;
  };
  const asked = f.qty !== "" || f.cost !== "" || f.price !== "";
  const isOwner = ctx.profile.role === "owner";

  const { pickers, settings, result, problem, similar } = await ctx.db(async (tx) => {
    const pickers = await planningPickers(tx, { q: f.pq, keep: match.productId });
    const settings = await getPurchasing(tx);
    let result: Evaluation | null = null, problem: string | null = null;
    if (asked) {
      const qty = Number(f.qty), cost = parseCents(f.cost), price = parseCents(f.price);
      if (!Number.isInteger(qty) || qty < 1) problem = "Enter how many pieces you'd be buying.";
      else if (cost === null || cost < 0) problem = "Enter the total cost, like 250.00.";
      else if (price === null || price < 0) problem = "Enter what you expect each one to sell for, like 28.00.";
      else {
        try {
          result = await evaluatePurchase(tx, { productId: UUID.test(f.product) ? f.product : null, brand: f.brand, category: f.category, supplierId: UUID.test(f.supplier) ? f.supplier : null, qty, totalCostCents: cost, expectedPriceCents: price });
        } catch (e) { if (e instanceof UserError) problem = e.message; else throw e; }
      }
    }
    return { pickers, settings, result, problem, similar: result && result.matchedBy !== "none" ? await similarItems(tx, match, { after: f.after }) : null };
  });
  const r = result;

  return (
    <div>
      <PageHeader title="Before I Buy" subtitle="Thinking about a purchase? See it next to what you already have and how similar things have sold. It's only here to help you decide." back="/more" />

      <Card>
        <CardTitle>What are you thinking of buying?</CardTitle>
        <form method="get" action="/planning" className="mt-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="A product you already carry" hint="Optional. If you pick one, brand and category are ignored.">
              <Select name="product" defaultValue={f.product}><option value="">Not one in particular</option>{pickers.products.map((p) => <option key={p.id} value={p.id}>{[p.brand, p.name].filter(Boolean).join(" · ")}</option>)}</Select>
            </Field>
            {(pickers.productsTotal > pickers.products.length || f.pq) && (
              <Field label="Narrow the product list" hint={pickers.productsTotal > pickers.products.length ? `Showing ${pickers.products.length} of ${pickers.productsTotal.toLocaleString("en-US")} products. Type part of a name or brand, then tap Take a look to shorten the list.` : `${pickers.productsTotal.toLocaleString("en-US")} products match.`}>
                <Input name="pq" defaultValue={f.pq} placeholder="Part of a name or brand" autoComplete="off" />
              </Field>
            )}
            <Field label="Supplier" hint="Optional.">
              <Select name="supplier" defaultValue={f.supplier}><option value="">Not sure yet</option>{pickers.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>
              {pickers.suppliersTotal > pickers.suppliers.length && <span className="mt-1 block text-xs text-taupe-deep">Showing the first {PICKER_CAP} of {pickers.suppliersTotal.toLocaleString("en-US")} suppliers, A to Z.</span>}
            </Field>
            <Field label="Brand"><Input name="brand" defaultValue={f.brand} list="brands" placeholder="Free People" autoComplete="off" /></Field>
            <Field label="Category"><Input name="category" defaultValue={f.category} list="categories" placeholder="Dresses" autoComplete="off" /></Field>
            <datalist id="brands">{pickers.brands.map((b) => <option key={b} value={b} />)}</datalist>
            <datalist id="categories">{pickers.categories.map((c) => <option key={c} value={c} />)}</datalist>
            <Field label="How many pieces"><Input name="qty" defaultValue={f.qty} inputMode="numeric" pattern="[0-9]*" placeholder="24" required /></Field>
            <Field label="Total cost" hint="Everything: merchandise, shipping, tax."><Input name="cost" defaultValue={f.cost} inputMode="decimal" placeholder="250.00" required /></Field>
            <Field label="Expected sale price, each"><Input name="price" defaultValue={f.price} inputMode="decimal" placeholder="28.00" required /></Field>
          </div>
          {problem && <p role="alert" className="mt-3 rounded-2xl bg-rose-soft px-4 py-2.5 text-sm text-rose">{problem}</p>}
          <Button type="submit" size="lg" className="mt-4 w-full sm:w-auto">Take a look</Button>
        </form>
      </Card>

      {r && (
        <section aria-label="How this purchase looks" className="animate-rise">
          <SectionTitle>How it looks</SectionTitle>
          {r.warnings.length === 0
            ? <Notice tone="sage" title="Nothing stands out">Based on what&apos;s recorded so far, there&apos;s nothing here to flag. The details are below.</Notice>
            : <Notice tone="amber" title="Worth a second look"><ul className="list-disc space-y-1 pl-5">{r.warnings.map((w) => <li key={w.key}>{w.text}</li>)}</ul></Notice>}

          {r.budget.monthlyCents !== null && r.budget.overByCents !== null && r.budget.overByCents > 0 && (
            <div className="mt-3">
              <Notice tone={r.budget.hardLimit ? "blush" : "amber"} title={r.budget.hardLimit ? "This goes past the monthly limit you set" : "This goes past your monthly budget"}>
                It would bring this month&apos;s buying to {fmtCents(r.budget.afterCents)}, which is {fmtCents(r.budget.overByCents)} over the {fmtCents(r.budget.monthlyCents)} you chose.
                {r.budget.hardLimit ? " You set that as a firm limit for yourself. It's your call; the app doesn't block purchases or tell anyone." : " It's a guide you set for yourself, nothing more."}
              </Notice>
            </div>
          )}

          <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Cost each" value={fmtCents(r.costEachCents)} sub={`${f.qty} pieces`} />
            <Stat label="Expected margin" value={r.marginBp === null ? <Soft>Enter a price</Soft> : `about ${Math.round(r.marginBp / 100)}%`} sub={r.targetMarginBp === null ? "before fees and shipping · no target set" : `before fees and shipping · your target is ${Math.round(r.targetMarginBp / 100)}%`} />
            <Stat label="Time to earn it back" value={r.recovery.weeks === null ? <Soft>{r.recovery.note === "Not enough history" ? "Not enough history" : "Can't say yet"}</Soft> : r.recovery.weeks === 0 ? "Right away" : `about ${r.recovery.weeks} ${r.recovery.weeks === 1 ? "week" : "weeks"}`}
              sub={r.recovery.weeks === null ? (r.recovery.note !== "Not enough history" ? r.recovery.note : "similar pieces haven't sold enough to estimate") : `at about ${fmtCents(r.recovery.weeklyNetCents, { whole: true })} a week after fees`} />
            <Stat label="Similar pieces sell at" value={r.velocityPerWeek === null ? <Soft>Not enough history</Soft> : `about ${r.velocityPerWeek} a week`} sub={r.velocityPerWeek === null ? undefined : `last ${RULES.velocityWindowDays} days`} />
          </div>

          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <Card>
              <CardTitle>Similar pieces you already have</CardTitle>
              <p className="mt-1 text-sm text-taupe-deep">{r.matchedBy === "none" ? "Add a brand, category or product above to compare." : `Compared with: ${r.matchLabel}`}</p>
              {r.matchedBy !== "none" && (r.similar.onHand === 0 ? <p className="mt-2 text-charcoal-soft">None on hand right now.</p> : (
                <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <div><dt className="text-taupe-deep">On hand</dt><dd className="tabular-nums">{r.similar.onHand.toLocaleString()}</dd></div>
                  <div><dt className="text-taupe-deep">Sitting for</dt><dd className="tabular-nums">{r.similar.avgAgeDays} days on average, {r.similar.oldestDays} at most</dd></div>
                  <div><dt className="text-taupe-deep">What you paid</dt><dd className="tabular-nums">{fmtCents(r.similar.knownCostCents)}{r.similar.unknownCostUnits ? `, plus ${r.similar.unknownCostUnits} with cost unknown` : ""}</dd></div>
                </dl>
              ))}
              {similar && similar.total > 0 && (
                <div id="similar" className="mt-3 scroll-mt-4 border-t border-taupe-soft/70 pt-2">
                  <p className="text-sm text-charcoal-soft">{similar.items.length < similar.total || f.after ? `Showing ${similar.items.length} of the ${similar.total.toLocaleString("en-US")} on hand, longest-waiting first.` : `All ${similar.total.toLocaleString("en-US")} on hand, longest-waiting first.`}</p>
                  <ul className="mt-1 divide-y divide-taupe-soft/70 text-sm">
                    {similar.items.map((i) => (
                      <li key={i.id}>
                        <Link href={`/inventory/${i.item_code}`} className="flex min-h-11 items-center justify-between gap-3 py-1.5">
                          <span className="min-w-0 truncate">{i.item_code} · {i.display_name}{i.size ? ` · ${i.size}` : ""}{i.color ? ` · ${i.color}` : ""}</span>
                          <span className="shrink-0 tabular-nums text-charcoal-soft">{i.age_days} days · {i.location_code ?? "no shelf"}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                  <div className="mt-2 flex flex-wrap gap-3 text-sm">
                    {f.after && <Link href={moreHref(null)} className="underline">Back to the longest-waiting</Link>}
                    {similar.next && <Link href={moreHref(similar.next)} className="inline-flex min-h-11 items-center rounded-full border border-taupe-soft bg-paper px-4 font-medium hover:bg-ivory-deep">Show more</Link>}
                  </div>
                </div>
              )}
            </Card>
            <HistoryCard title="How similar pieces have done" h={r.history} empty={r.matchedBy === "none" ? "Nothing to compare with yet." : "Not enough history: you haven't had any of these before."} />
            {r.supplier && <HistoryCard title={`${r.supplier.name} so far`} h={r.supplier} empty="Not enough history: nothing from this supplier is recorded yet." />}
            <Card>
              <CardTitle>Shelf space</CardTitle>
              {r.storage.capacity === null ? <p className="mt-2 text-charcoal-soft">No shelf or bin has a capacity set, so there&apos;s no way to check whether this fits.</p> : (
                <div className="mt-3">
                  <Progress value={r.storage.used} max={r.storage.capacity} label="Spots in use now" tone={r.storage.afterFree !== null && r.storage.afterFree < 0 ? "amber" : "sage"} />
                  <p className="mt-2 text-sm text-charcoal-soft">Room for about {Math.max(0, r.storage.free ?? 0).toLocaleString()} more. {r.storage.afterFree !== null && r.storage.afterFree >= 0 ? `After this purchase: about ${r.storage.afterFree.toLocaleString()} left.` : `This purchase is about ${Math.abs(r.storage.afterFree ?? 0).toLocaleString()} more than fits.`}</p>
                </div>
              )}
            </Card>
            <Card>
              <CardTitle>Money already in inventory</CardTitle>
              <p className="mt-2 font-display text-2xl tabular-nums">{r.investment.unitsCostUnknown > 0 ? `about ${fmtCents(r.investment.costKnownCents, { whole: true })}` : fmtCents(r.investment.costKnownCents)}</p>
              <p className="text-sm text-charcoal-soft">across {r.investment.units.toLocaleString()} items on hand{r.investment.unitsCostUnknown ? `, plus ${r.investment.unitsCostUnknown.toLocaleString()} with cost unknown` : ""}</p>
            </Card>
            <Card>
              <CardTitle>This month&apos;s buying</CardTitle>
              {r.budget.monthlyCents === null ? (
                <p className="mt-2 text-charcoal-soft">{fmtCents(r.budget.spentCents)} so far this month. No budget is set{isOwner ? "; you can add one below if you'd like a guide." : "."}</p>
              ) : (
                <div className="mt-3">
                  <Progress value={Math.round(r.budget.spentCents / 100)} max={Math.max(1, Math.round(r.budget.monthlyCents / 100))} label="Dollars spent of your budget" tone="blush" />
                  <p className="mt-2 text-sm text-charcoal-soft">{fmtCents(r.budget.spentCents)} of {fmtCents(r.budget.monthlyCents)} so far. With this purchase: {fmtCents(r.budget.afterCents)}.</p>
                </div>
              )}
              {r.budget.spentUnknown > 0 && <p className="mt-1 text-sm text-taupe-deep">{r.budget.spentUnknown} purchase this month has no total yet, so the real figure is higher.</p>}
            </Card>
          </div>
          <p className="mt-3 text-xs text-taupe-deep">How these are worked out: pace = similar pieces sold in the last {RULES.velocityWindowDays} days, per week. Time to earn it back = total cost ÷ (pace × expected price × the share similar sales kept after fees and shipping). &quot;Not enough history&quot; means fewer than {RULES.minSalesForVelocity} similar pieces have ever sold.</p>
        </section>
      )}

      <SectionTitle>My buying guide</SectionTitle>
      <Card>
        <p className="text-sm text-charcoal-soft">Optional numbers you choose for yourself. They only change the notes on this page. Nothing is blocked, and nobody is notified.</p>
        {isOwner ? (
          <ActionForm action={saveBudgetAction} className="mt-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Monthly buying budget" hint="Leave blank for none."><Input name="budget" inputMode="decimal" placeholder="1500.00" defaultValue={settings.monthly_budget_cents === null ? "" : (settings.monthly_budget_cents / 100).toFixed(2)} /></Field>
              <Field label="Target margin (%)" hint="Before fees. Leave blank for none."><Input name="margin" inputMode="decimal" placeholder="50" defaultValue={settings.target_margin_bp === null ? "" : String(settings.target_margin_bp / 100)} /></Field>
            </div>
            <label className="mt-3 flex min-h-11 items-start gap-3">
              <input type="checkbox" name="hard" defaultChecked={settings.hard_limit} className="mt-1 h-5 w-5 accent-[#33302d]" />
              <span><span className="font-medium">Treat the budget as a firm limit</span><span className="block text-sm text-charcoal-soft">You&apos;ll see a stronger note here when a purchase would go past it. It still won&apos;t stop you.</span></span>
            </label>
            <Button type="submit" variant="secondary" className="mt-4">Save my guide</Button>
          </ActionForm>
        ) : (
          <p className="mt-2 text-charcoal-soft">Budget: {settings.monthly_budget_cents === null ? "not set" : fmtCents(settings.monthly_budget_cents)} · Target margin: {settings.target_margin_bp === null ? "not set" : `${Math.round(settings.target_margin_bp / 100)}%`}. Only the owner can change these.</p>
        )}
      </Card>
    </div>
  );
}
