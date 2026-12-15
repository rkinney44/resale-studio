import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { Badge, Card, CardTitle, EmptyState, LinkButton, Notice, Progress, Row, SectionTitle, Stat } from "@/components/ui";
import { homeData, type BreakdownRow } from "@/server/dashboard";
import { buildQueue, CATEGORY_LABEL, openSession, type Category } from "@/server/tasks";
import { DEFAULT_TZ } from "@/server/aging";
import * as notify from "@/server/notify";
import { PairedBars, ShareBars } from "./_home/charts";

export const metadata = { title: "Home" };

const pct = (bp: number | null) => (bp === null ? null : `${Math.round(bp / 100)}%`);
/** Whole dollars with "about" when the number rests on incomplete records; exact cents only when it is exact. */
const money = (cents: number | null, approx: boolean) => (cents === null ? null : approx ? `about ${fmtCents(cents, { whole: true })}` : fmtCents(cents));
const NotYet = ({ children = "Not enough data yet" }: { children?: React.ReactNode }) => <span className="text-base italic text-taupe-deep">{children}</span>;
const shortDate = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

function waitingLine(counts: Record<Category, number>): string {
  const order: [Category, string, string][] = [["ship_orders", "order to ship", "orders to ship"], ["delist", "listing to take down", "listings to take down"], ["photos", "item waiting for photos", "items waiting for photos"],
    ["list", "item ready to list", "items ready to list"], ["unpack", "purchase to unpack", "purchases to unpack"], ["shelve", "item needing a shelf", "items needing a shelf"], ["costs", "cost to fill in", "costs to fill in"]];
  const parts = order.filter(([c]) => counts[c] > 0).slice(0, 3).map(([c, one, many]) => `${counts[c].toLocaleString()} ${counts[c] === 1 ? one : many}`);
  return parts.length ? parts.join(" · ") : "Nothing urgent is waiting. A lovely place to be.";
}

function Breakdown({ title, rows, empty }: { title: string; rows: BreakdownRow[]; empty: string }) {
  return (
    <Card>
      <div className="flex items-center justify-between"><CardTitle>{title}</CardTitle><Link href="/money/reports" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">See all</Link></div>
      {rows.length === 0 ? <p className="mt-2 text-sm text-charcoal-soft">{empty}</p> : (
        <ul className="mt-2 divide-y divide-taupe-soft/70">
          {rows.map((r) => (
            <li key={r.label} className="flex items-baseline justify-between gap-3 py-2">
              <div className="min-w-0"><div className="truncate">{r.label}</div><div className="text-xs text-taupe-deep">{r.sales} sold · {fmtCents(r.revenueCents, { whole: true })} in sales</div></div>
              <div className="shrink-0 text-right tabular-nums">
                <div>{money(r.profitCents, r.unknownCostSales > 0)}</div>
                {r.unknownCostSales > 0 && <div className="text-xs text-taupe-deep">{r.unknownCostSales} cost unknown</div>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export default async function Home({ searchParams }: { searchParams: Promise<{ denied?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const now = new Date();

  // Keeps notices flowing even if the scheduled jobs were never set up. At most once an hour, owner only, and never in the way of the page.
  if (ctx.isAdmin && ctx.canFin) { try { await ctx.db((tx) => notify.runIfDue(tx, now)); } catch (e) { console.error("notices skipped", e); } }

  const { data, queue, session, unread } = await ctx.db(async (tx) => ({
    data: await homeData(tx, { canFin: ctx.canFin, now }),
    queue: await buildQueue(tx, { canFin: ctx.canFin, now }),
    session: await openSession(tx, ctx.userId),
    unread: await notify.unreadCount(tx, ctx.canFin),
  }));
  const m = data.money;
  const hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: DEFAULT_TZ }).format(now)) % 24;
  const hello = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const name = ctx.profile.display_name || "there";
  const c = data.counts, st = data.storage;
  const totalMinutes = queue.totalMinutes;

  return (
    <div className="space-y-2">
      <header className="animate-rise">
        <div className="flex items-start justify-between gap-3">
          <h1 className="font-display text-[1.75rem] leading-tight sm:text-3xl">{hello}, {name}</h1>
          <Link href="/notifications" className="relative mt-1 shrink-0 rounded-full border border-taupe-soft bg-paper px-3.5 py-2 text-sm hover:border-taupe" aria-label={unread ? `Heads up: ${unread} unread` : "Heads up"}>
            Heads up{unread > 0 && <span className="ml-1.5 rounded-full bg-blush px-1.5 text-xs font-medium">{unread}</span>}
          </Link>
        </div>
      </header>

      {sp.denied && <Notice tone="blush" title="That page is for the owner">{sp.denied === "financials" ? "Money pages are only for people the owner has cleared." : "Only the owner can open that page."}</Notice>}

      {/* 1. What should I work on today? */}
      <section className="animate-rise rounded-[var(--radius-card)] bg-blush-soft p-5 sm:p-6" aria-label="What to work on today">
        <p className="text-sm font-medium uppercase tracking-wide text-blush-deep">Today</p>
        <p className="mt-1 font-display text-xl leading-snug">{waitingLine(queue.counts)}</p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <LinkButton href={session ? `/work/run?s=${session.id}` : "/work"} size="lg" className="w-full sm:w-auto">{session ? "Continue Working" : "Start Working"}</LinkButton>
          {queue.entries.length > 0 && <span className="text-sm text-charcoal-soft">About {totalMinutes >= 90 ? `${Math.round(totalMinutes / 60)} hours` : `${totalMinutes} minutes`} of to-dos in all. Pick any amount of time.</span>}
        </div>
      </section>

      {queue.entries.length > 0 && (
        <section aria-label="Top of today's list">
          <SectionTitle action={<Link href="/work" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">See everything</Link>}>First up</SectionTitle>
          <div className="space-y-2">
            {queue.entries.slice(0, 4).map((e) => (
              <Row key={e.key} href={e.href}>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{e.title}</div>
                  <div className="truncate text-sm text-charcoal-soft">{e.why}</div>
                </div>
                {e.urgent && <Badge tone="amber">Time-sensitive</Badge>}
                <span className="shrink-0 text-sm tabular-nums text-taupe-deep">{e.minutes} min</span>
              </Row>
            ))}
          </div>
        </section>
      )}

      {data.brandNew && (
        <div className="pt-4">
          <EmptyState title="Let's get your studio set up" body="Nothing is in the system yet, so every number here is blank on purpose. Get Organized walks you through labeling and shelving what you already own, one small batch at a time."
            action={<LinkButton href="/recovery">Open Get Organized</LinkButton>} />
        </div>
      )}

      {/* 2. Am I making money? */}
      {m && (
        <section aria-label="Am I making money?">
          <SectionTitle action={<Link href="/money" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Money</Link>}>Am I making money?</SectionTitle>
          {m.tiles.provisional && (
            <div className="mb-3">
              <Notice tone="amber" title="These profit numbers are provisional">
                <ul className="list-disc pl-5">{m.tiles.provisionalReasons.map((r) => <li key={r}>{r}.</li>)}</ul>
                <p className="mt-1">They&apos;ll firm up as costs and fees get filled in. <Link href="/purchases/costs" className="underline">Fill in costs</Link></p>
              </Notice>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Sales today" value={m.tiles.today.salesCount ? fmtCents(m.tiles.today.revenueCents) : <NotYet>No sales yet today</NotYet>} sub={m.tiles.today.salesCount ? `${m.tiles.today.salesCount} sold` : undefined} href="/sales" />
            <Stat label="Profit today" value={m.tiles.today.salesCount ? money(m.tiles.today.contributionCents, m.tiles.today.provisional) : <NotYet>—</NotYet>} sub="after cost, fees, shipping" />
            <Stat label="Sales, last 7 days" value={fmtCents(m.tiles.week.revenueCents, { whole: true })} sub={`${m.tiles.week.salesCount} sold`} href="/sales" />
            <Stat label="Sales this month" value={fmtCents(m.tiles.month.revenueCents, { whole: true })} sub={`${m.tiles.month.salesCount} sold`} href="/sales" />
            <Stat label="Profit this month" value={m.tiles.month.salesCount || m.tiles.month.expensesCents ? money(m.tiles.month.operatingProfitCents, m.tiles.month.provisional) : <NotYet>Nothing recorded yet</NotYet>}
              sub="after business expenses" tone={m.tiles.month.operatingProfitCents > 0 ? "sage" : undefined} href="/money" />
            <Stat label="Business cash" value={m.tiles.cash.netCents === null ? <NotYet>Unknown</NotYet> : money(m.tiles.cash.netCents, m.tiles.cash.purchasesUnknown > 0 || m.tiles.cash.undatedPurchases > 0)}
              sub={m.tiles.cash.netCents === null ? "nothing has been entered yet" : "based on what's been entered"} href="/money" />
            <Stat label="Marketplaces owe you" value={m.tiles.receivables.cents === null ? <NotYet>Nothing recorded yet</NotYet> : `about ${fmtCents(m.tiles.receivables.cents, { whole: true })}`}
              sub={m.tiles.receivables.cents === null ? undefined : "sales not yet paid out (estimate)"} href="/money" />
            <Stat label="Bought vs sold this month" value={<span className="text-lg">{money(m.tiles.monthPurchases.cents, m.tiles.monthPurchases.unknown > 0)} bought · {fmtCents(m.tiles.month.revenueCents, { whole: true })} sold</span>}
              sub={m.tiles.monthPurchases.unknown > 0 ? `${m.tiles.monthPurchases.unknown} purchase total unknown` : "what you spent on inventory next to what you sold"} href="/purchases" />
          </div>
          {m.tiles.cash.netCents !== null && <p className="mt-2 text-xs text-taupe-deep">Business cash = payouts received − purchases − expenses + money you put in − money you took out, from everything recorded so far. It is not your bank balance.{m.tiles.cash.undatedPurchases > 0 ? ` ${m.tiles.cash.undatedPurchases} purchase${m.tiles.cash.undatedPurchases === 1 ? " has" : "s have"} no date and aren't counted.` : ""}</p>}
        </section>
      )}

      {/* 3. How much do I own, have invested, have sold? */}
      {!data.brandNew && (
        <section aria-label="What I own">
          <SectionTitle action={<Link href="/inventory" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Inventory</Link>}>What I own</SectionTitle>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Items on hand" value={c.units.toLocaleString()} href="/inventory" />
            <Stat label="Listed" value={c.listed.toLocaleString()} href="/inventory?status=listed" />
            <Stat label="Not listed yet" value={c.unlisted.toLocaleString()} sub={c.noPhotos ? `${c.noPhotos.toLocaleString()} need photos` : undefined} href="/listings" />
            <Stat label="Sold so far" value={c.soldAllTime.toLocaleString()} href={ctx.canFin ? "/sales" : undefined} />
            {m && <>
              <Stat label="Invested in inventory" value={m.inventory.costKnownCents > 0 || m.inventory.unitsCostUnknown === 0 ? money(m.inventory.costKnownCents, m.inventory.unitsCostUnknown > 0 || m.inventory.unitsCostEstimated > 0) : <NotYet>Unknown</NotYet>}
                sub={m.inventory.unitsCostUnknown > 0 ? `plus ${m.inventory.unitsCostUnknown.toLocaleString()} items with cost unknown` : "what you paid for what's here"} href="/purchases/costs" />
              <Stat label="Could sell for" value={m.inventory.resaleEstimateCents === null ? <NotYet>Not enough prices yet</NotYet> : `about ${fmtCents(m.inventory.resaleEstimateCents, { whole: true })}`}
                sub={`priced: ${m.inventory.unitsWithPrice.toLocaleString()} of ${c.units.toLocaleString()} items`} href="/listings" />
              <Stat label="Costs to fill in" value={m.inventory.unitsCostUnknown.toLocaleString()} sub={m.inventory.unitsCostUnknown ? "items with no cost yet" : "every item has a cost"} href="/purchases/costs" />
              <Stat label="Bank lines to match" value={m.tiles.unreconciled.toLocaleString()} sub={m.tiles.unreconciled ? "not matched yet" : "all matched"} href="/money/bank" />
            </>}
          </div>
        </section>
      )}

      {m && !data.brandNew && (
        <section aria-label="How it's going">
          <SectionTitle>How it&apos;s going</SectionTitle>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
            <Stat label="Average profit per item" value={m.performance.avgProfit.cents === null ? <NotYet /> : fmtCents(m.performance.avgProfit.cents)}
              sub={`${m.performance.avgProfit.sales} sales${m.performance.avgProfit.excludedUnknownCost ? ` · ${m.performance.avgProfit.excludedUnknownCost} left out (cost unknown)` : ""}`} />
            <Stat label="Average days to sell" value={m.performance.avgDaysToSell.days === null ? <NotYet /> : `${Math.round(m.performance.avgDaysToSell.days)} days`} sub="from arriving to sold" />
            <Stat label="Sold in the last 30 days" value={pct(m.performance.sellThrough.bp) ?? <NotYet />} sub={`${m.performance.sellThrough.sold30} of the ${m.performance.sellThrough.onHand + m.performance.sellThrough.sold30} you had available`} />
            <Stat label="Inventory turnover" value={m.performance.turnover.perYear === null ? <NotYet /> : `about ${m.performance.turnover.perYear}× a year`} sub={m.performance.turnover.reason ?? "at the last 90 days' pace"} />
            <Stat label="Came back" value={pct(m.performance.returnRate.bp) ?? <NotYet />} sub={`${m.performance.returnRate.returned} of ${m.performance.returnRate.sales} sales returned, last 90 days`} />
          </div>

          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <Card>
              <CardTitle>Sales and profit by week</CardTitle>
              <div className="mt-3">
                <PairedBars aName="Sales" bName="Profit" caption="Sales and profit for each of the last 12 weeks"
                  format={(n) => fmtCents(n, { whole: true })}
                  points={m.trend.map((w) => ({ label: shortDate(w.start), a: w.revenueCents, b: w.profitCents, note: w.unknownCostSales ? `${w.unknownCostSales} cost unknown` : undefined }))}
                  summary={(() => {
                    const rev = m.trend.reduce((s, w) => s + w.revenueCents, 0), pr = m.trend.reduce((s, w) => s + w.profitCents, 0), unk = m.trend.reduce((s, w) => s + w.unknownCostSales, 0);
                    const best = m.trend.reduce((a, b) => (b.revenueCents > a.revenueCents ? b : a), m.trend[0]);
                    return rev === 0 ? "No sales in the last 12 weeks yet." : `Last 12 weeks: ${fmtCents(rev, { whole: true })} in sales and ${unk ? "about " : ""}${fmtCents(pr, { whole: true })} profit before expenses. Best week started ${shortDate(best.start)}.${unk ? ` ${unk} sales have no cost yet, so profit is overstated.` : ""}`;
                  })()} />
              </div>
            </Card>
            <Card>
              <CardTitle>Items added and sold by week</CardTitle>
              <div className="mt-3">
                <PairedBars aName="Added" bName="Sold" caption="Items added and items sold for each of the last 12 weeks" format={(n) => n.toLocaleString()}
                  points={m.trend.map((w) => ({ label: shortDate(w.start), a: w.added, b: w.sold }))}
                  summary={`Last 12 weeks: ${m.trend.reduce((s, w) => s + w.added, 0).toLocaleString()} items added and ${m.trend.reduce((s, w) => s + w.sold, 0).toLocaleString()} sold.`} />
              </div>
            </Card>
          </div>
        </section>
      )}

      {/* 4. What needs to sell first? */}
      {!data.brandNew && (
        <section aria-label="What needs to sell first">
          <SectionTitle action={<Link href="/aging" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Move It Along</Link>}>What needs to sell first?</SectionTitle>
          <Card>
            <p className="mb-3 text-sm text-charcoal-soft">How long what&apos;s here has been here. The longest-waiting pieces are at the bottom; tap a row for ideas.</p>
            <ShareBars rows={data.aging.map((b) => ({ label: b.label, value: b.count, href: `/aging?bucket=${b.key}`,
              sub: b.cost ? `${fmtCents(b.cost.knownCents, { whole: true })} cost${b.cost.unknownUnits ? `, ${b.cost.unknownUnits} unknown` : ""}` : undefined }))} />
          </Card>
        </section>
      )}

      {/* 5. How much space is left? */}
      {!data.brandNew && (
        <section aria-label="How much space is left">
          <SectionTitle action={<Link href="/locations" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Shelves & Bins</Link>}>How much space is left?</SectionTitle>
          <Card>
            {st.capacity === null
              ? <p className="text-charcoal-soft">No shelf or bin has a capacity set yet, so there&apos;s no way to say how full things are. Add a capacity to a few bins in Shelves & Bins and this will fill in.</p>
              : <>
                  <Progress value={st.used} max={st.capacity} tone={st.used * 10 > st.capacity * 9 ? "amber" : "sage"} label="Spots in use" />
                  <p className="mt-2 text-sm text-charcoal-soft">{st.used >= st.capacity ? "The shelves with a capacity set are full." : `Room for about ${(st.capacity - st.used).toLocaleString()} more.`}{st.overFull.length > 0 ? ` ${st.overFull.length} ${st.overFull.length === 1 ? "bin is" : "bins are"} over capacity: ${st.overFull.slice(0, 4).map((b) => b.code).join(", ")}.` : ""}</p>
                </>}
            <div className="mt-3 flex flex-wrap gap-2 text-sm">
              {st.noShelf > 0 && <Link href="/inventory?noshelf=1"><Badge tone="amber">{st.noShelf.toLocaleString()} with no shelf yet</Badge></Link>}
              {st.shelvedElsewhere > 0 && <Badge>{st.shelvedElsewhere.toLocaleString()} on shelves with no capacity set</Badge>}
              {c.missing > 0 && <Link href="/work"><Badge tone="blush">{c.missing.toLocaleString()} marked missing</Badge></Link>}
            </div>
          </Card>
        </section>
      )}

      {m && !data.brandNew && (
        <section aria-label="Where the profit comes from">
          <SectionTitle>Where the profit comes from</SectionTitle>
          <p className="-mt-1 mb-3 text-sm text-charcoal-soft">All sales so far, top five of each. Profit here is after cost, fees and shipping, before business expenses.</p>
          <div className="grid gap-3 lg:grid-cols-2">
            <Breakdown title="By where it sold" rows={m.breakdowns.channel} empty="No sales recorded yet." />
            <Breakdown title="By supplier" rows={m.breakdowns.supplier} empty="No sales recorded yet." />
            <Breakdown title="By brand" rows={m.breakdowns.brand} empty="No sales recorded yet." />
            <Breakdown title="By category" rows={m.breakdowns.category} empty="No sales recorded yet." />
            <Breakdown title="By live show" rows={m.breakdowns.show} empty="No live show sales recorded yet." />
          </div>
        </section>
      )}

      {!ctx.canFin && !data.brandNew && (
        <p className="pt-4 text-sm text-taupe-deep">Showing {Object.entries(queue.counts).filter(([, n]) => n > 0).map(([k, n]) => `${CATEGORY_LABEL[k as Category].toLowerCase()}: ${n}`).join(" · ") || "an empty to-do list"}.</p>
      )}
    </div>
  );
}
