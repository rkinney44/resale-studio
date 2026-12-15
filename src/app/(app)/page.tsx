import Link from "next/link";
import { FileUp } from "lucide-react";
import { redirect } from "next/navigation";
import { firstRunState } from "@/server/intake";
import { needsReviewCount } from "@/server/whatnot";
import { requireUser } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { fmtDay, tz } from "@/lib/time";
import { Badge, Card, CardTitle, EmptyState, LinkButton, Notice, Progress, SectionTitle, Stat } from "@/components/ui";
import { firstRun, homeData, WHERE_LINKS, type BreakdownRow, type Metric, type MetricStatus } from "@/server/dashboard";
import { buildQueue, openSession, type Category } from "@/server/tasks";
import { snapshotIfDue } from "@/server/snapshots";
import * as notify from "@/server/notify";
import { PairedBars, ShareBars, TrendLine } from "./_home/charts";
import { ItemFinder } from "./_home/finder";

export const metadata = { title: "Home" };

const pct = (bp: number | null) => (bp === null ? null : `${Math.round(bp / 100)}%`);
/** Whole dollars with "about" when the number rests on incomplete records; exact cents only when it is exact. */
const money = (cents: number | null, approx: boolean) => (cents === null ? null : approx ? `about ${fmtCents(cents, { whole: true })}` : fmtCents(cents));
const NotYet = ({ children = "Not enough data yet" }: { children?: React.ReactNode }) => <span className="text-base italic text-taupe-deep">{children}</span>;
const num = (n: number) => n.toLocaleString("en-US");
const duration = (minutes: number) => (minutes >= 90 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`);

const STATUS: Record<MetricStatus, { label: string; tone: "sage" | "amber" | "blush" }> = {
  verified: { label: "Verified", tone: "sage" }, estimated: { label: "Estimated", tone: "amber" }, incomplete: { label: "Incomplete", tone: "blush" },
};
/** The completeness label that goes with a number. Always words, never color alone. */
function StatusBadge({ status }: { status: MetricStatus }) {
  return <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>;
}

function waitingLine(counts: Record<Category, number>): string {
  const order: [Category, string, string][] = [["ship_orders", "order to ship", "orders to ship"], ["delist", "listing to take down", "listings to take down"], ["photos", "item waiting for photos", "items waiting for photos"],
    ["list", "item ready to list", "items ready to list"], ["unpack", "purchase to unpack", "purchases to unpack"], ["shelve", "item needing a shelf", "items needing a shelf"], ["costs", "cost to fill in", "costs to fill in"]];
  const parts = order.filter(([c]) => counts[c] > 0).slice(0, 3).map(([c, one, many]) => `${num(counts[c])} ${counts[c] === 1 ? one : many}`);
  return parts.length ? parts.join(" · ") : "Nothing urgent is waiting. A lovely place to be.";
}

function metricValue(m: Metric): React.ReactNode {
  const v = m.value;
  if (v.kind === "money") return v.amount === null ? <NotYet>Unknown</NotYet> : money(v.amount, m.status !== "verified");
  if (v.kind === "count") return v.n === null ? <NotYet>Unknown</NotYet> : num(v.n);
  if (v.kind === "percent") return v.bp === null ? <NotYet /> : `${Math.round(v.bp / 100)}%`;
  return v.text;
}

/** One number with its label, what it covers, and how far it can be trusted. */
function MetricRow({ m }: { m: Metric }) {
  const body = (
    <div className="flex items-start justify-between gap-3 py-3">
      <div className="min-w-0">
        <div className="text-sm text-charcoal-soft">{m.label}</div>
        <div className="font-display text-xl tabular-nums">{metricValue(m)}</div>
        {m.note && <div className="text-sm text-charcoal-soft">{m.note}</div>}
        {m.reason && <div className="mt-0.5 text-sm text-taupe-deep">{m.reason}</div>}
      </div>
      <div className="shrink-0 pt-0.5"><StatusBadge status={m.status} /></div>
    </div>
  );
  return <li>{m.href ? <Link href={m.href} className="block rounded-xl hover:bg-ivory-deep/60">{body}</Link> : body}</li>;
}

/** A count that opens exactly the list it counted. */
function PlaceRow({ label, n, href, tone, hint }: { label: string; n: number; href: string; tone?: "amber" | "blush" | "rose"; hint?: string }) {
  return (
    <li>
      <Link href={href} className="flex min-h-12 items-center justify-between gap-3 rounded-xl px-1 py-1.5 hover:bg-ivory-deep/60">
        <span className="min-w-0"><span className="block">{label}</span>{hint && <span className="block text-sm text-charcoal-soft">{hint}</span>}</span>
        <span className="flex shrink-0 items-center gap-2">
          {tone && n > 0 ? <Badge tone={tone}>{num(n)}</Badge> : <span className="font-display text-xl tabular-nums">{num(n)}</span>}
          <span aria-hidden className="text-taupe-deep">›</span>
        </span>
      </Link>
    </li>
  );
}

function Breakdown({ title, rows, groups, empty }: { title: string; rows: BreakdownRow[]; groups: number; empty: string }) {
  return (
    <Card>
      <div className="flex items-center justify-between"><CardTitle>{title}</CardTitle><Link href="/money/reports" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">See all</Link></div>
      {rows.length === 0 ? <p className="mt-2 text-sm text-charcoal-soft">{empty}</p> : (
        <>
          <p className="mt-0.5 text-xs text-taupe-deep">{groups > rows.length ? `Top ${rows.length} of ${num(groups)} by profit` : `All ${num(groups)}`}</p>
          <ul className="mt-1 divide-y divide-taupe-soft/70">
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
        </>
      )}
    </Card>
  );
}

export default async function Home({ searchParams }: { searchParams: Promise<{ denied?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const now = new Date();
  // a brand-new studio: the owner gets the guided first-run setup instead of an empty Home
  if ((await ctx.db((tx) => firstRunState(tx))).isFirstRun) redirect("/welcome");

  // Keeps notices flowing even if the scheduled jobs were never set up. At most once an hour, owner only, and never in the way of the page.
  if (ctx.isAdmin && ctx.canFin) { try { await ctx.db((tx) => notify.runIfDue(tx, now)); } catch (e) { console.error("notices skipped", e); } }
  // Today's backlog snapshot, if the morning job hasn't taken it: at most one write a day, and never in the way of the page.
  try { await ctx.db((tx) => snapshotIfDue(tx)); } catch (e) { console.error("snapshot skipped", e); }

  const { data, queue, session, unread, setup, whatnotReview } = await ctx.db(async (tx) => {
    const data = await homeData(tx, { canFin: ctx.canFin, now, fmtDay: (d) => fmtDay(d) });
    return {
      data,
      queue: await buildQueue(tx, { canFin: ctx.canFin, now }),
      session: await openSession(tx, ctx.userId),
      unread: await notify.unreadCount(tx),
      setup: data.brandNew ? await firstRun(tx) : null,
      whatnotReview: ctx.isAdmin ? await needsReviewCount(tx, { fin: ctx.canFin }).catch(() => 0) : 0,
    };
  });
  const m = data.money;
  const hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: tz() }).format(now)) % 24;
  const hello = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const name = ctx.profile.display_name || "there";
  const c = data.counts, st = data.storage, w = data.where, b = data.backlog;
  const metric = (key: string) => data.metrics.find((x) => x.key === key);
  const opProfit = metric("operating_profit"), invest = metric("investment"), cash = metric("cash");
  const comparisons = [b.week, b.month].filter((x): x is NonNullable<typeof x> => !!x);

  return (
    <div className="space-y-3">
      <header className="animate-rise">
        <div className="flex items-start justify-between gap-3">
          <h1 className="font-display text-[1.75rem] leading-tight sm:text-3xl">{hello}, {name}</h1>
          <Link href="/notifications" className="relative mt-1 shrink-0 rounded-full border border-taupe-soft bg-paper px-3.5 py-2 text-sm hover:border-taupe" aria-label={unread ? `Heads up: ${unread} unread` : "Heads up"}>
            Heads up{unread > 0 && <span className="ml-1.5 rounded-full bg-blush px-1.5 text-xs font-medium">{unread}</span>}
          </Link>
        </div>
      </header>

      {ctx.canFin && ctx.isAdmin && (
        <Link href="/inbox" className="flex min-h-16 items-center gap-3 rounded-[var(--radius-card)] border border-taupe-soft bg-paper px-4 py-3 shadow-[var(--shadow-soft)] hover:bg-ivory-deep animate-rise">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-blush-soft"><FileUp className="h-5 w-5 text-blush-deep" aria-hidden /></span>
          <span className="min-w-0 flex-1"><span className="block font-medium">Add from a file</span><span className="block text-sm text-charcoal-soft">Receipts, reports, statements. You check everything before it is saved.</span></span>
          <span className="shrink-0 rounded-full bg-charcoal px-4 py-2 text-sm font-medium text-ivory">Add</span>
        </Link>
      )}

      {whatnotReview > 0 && (
        <Notice tone="amber" title={`${num(whatnotReview)} Whatnot ${whatnotReview === 1 ? "row needs" : "rows need"} a look`}>
          The app couldn&apos;t match {whatnotReview === 1 ? "it" : "them"} on its own. <Link className="font-medium underline" href="/whatnot?tab=review">Review on the Whatnot page</Link>
        </Notice>
      )}
      {sp.denied && <Notice tone="blush" title="That page is for the owner">{sp.denied === "financials" ? "Money pages are only for people the owner has cleared." : "Only the owner can open that page."}</Notice>}

      {data.brandNew && setup && (
        <EmptyState title="Let's get your studio set up"
          body={setup.source === "welcome"
            ? "Nothing is in the system yet, so every number below is blank on purpose. The setup guide walks you through shelves, labels and your first items, one small step at a time."
            : "Nothing is in the system yet, so every number below is blank on purpose. Get Organized walks you through labeling and shelving what you already own, one small batch at a time."}
          action={<LinkButton href={setup.href} size="lg">{setup.source === "welcome" ? "Start setup" : "Open Get Organized"}</LinkButton>} />
      )}

      {/* 1. What should I work on today? */}
      <section className="animate-rise rounded-[var(--radius-card)] bg-blush-soft p-4 sm:p-6" aria-labelledby="q-today">
        <h2 id="q-today" className="text-sm font-medium uppercase tracking-wide text-blush-deep">What should I work on today?</h2>
        <p className="mt-1 font-display text-xl leading-snug">{waitingLine(queue.counts)}</p>
        {queue.entries.length > 0 && (
          <ul className="mt-3 space-y-1.5">
            {queue.entries.slice(0, 3).map((e) => (
              <li key={e.key}>
                <Link href={e.href} className="flex min-h-12 items-center gap-3 rounded-2xl bg-paper/80 px-3 py-2 hover:bg-paper">
                  <span className="min-w-0 flex-1"><span className="block truncate font-medium">{e.title}</span><span className="block truncate text-sm text-charcoal-soft">{e.why}</span></span>
                  {e.urgent && <Badge tone="amber">Time-sensitive</Badge>}
                  <span className="shrink-0 text-sm tabular-nums text-taupe-deep">{e.minutes} min</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
          <LinkButton href={session ? `/work/run?s=${session.id}` : "/work"} size="lg" className="w-full sm:w-auto">{session ? "Continue Working" : "Start Working"}</LinkButton>
          {queue.totalEntries > 0 && (
            <span className="text-sm text-charcoal-soft">
              {queue.totalEntries > 3 ? <>Showing the first 3 of {num(queue.totalEntries)} to-dos. </> : null}
              About {duration(queue.totalMinutes)} in all. Pick any amount of time. <Link href="/work" className="underline">See everything</Link>
            </span>
          )}
        </div>
      </section>

      {/* 2. Where is my inventory? */}
      <section aria-labelledby="q-where">
        <Card>
          <div className="flex items-baseline justify-between gap-3"><CardTitle id="q-where">Where is my inventory?</CardTitle><Link href="/inventory" className="shrink-0 text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Inventory</Link></div>
          <div className="mt-3"><ItemFinder /></div>
          {w.total === 0 ? <p className="mt-3 text-charcoal-soft">Nothing is in the system yet.</p> : (
            <>
              {data.toFetch.length > 0 && (
                <div className="mt-3 rounded-2xl bg-amber-soft p-3">
                  <p className="font-semibold text-[#8a6420]">Sold. Go get {w.soldWaiting === 1 ? "it" : "these"} from:</p>
                  <ul className="mt-1 divide-y divide-[#8a6420]/15">
                    {data.toFetch.map((f) => (
                      <li key={f.item_code}>
                        <Link href={`/inventory/${f.item_code}`} className="flex min-h-12 items-center justify-between gap-3 py-1.5">
                          <span className="min-w-0"><span className="block truncate">{f.display_name}</span><span className="block text-sm text-charcoal-soft">{f.item_code}</span></span>
                          <span className={f.location_code ? "shrink-0 font-display text-3xl leading-none" : "shrink-0 text-sm text-charcoal-soft"}>{f.location_code ?? "No shelf recorded"}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                  {w.soldWaiting > data.toFetch.length && <Link href={WHERE_LINKS.soldWaiting} className="mt-1 block py-1 text-sm underline">Showing {data.toFetch.length} of {num(w.soldWaiting)}. See them all with their bins</Link>}
                </div>
              )}
              <ul className="mt-2 divide-y divide-taupe-soft/70">
                <PlaceRow label="On shelves" n={w.onShelves} href={WHERE_LINKS.onShelves} />
                <PlaceRow label="No shelf yet" n={w.noShelf} href={WHERE_LINKS.noShelf} tone="amber" />
                <PlaceRow label="At a photo or prep station" n={w.atStations} href={WHERE_LINKS.atStations}
                  hint={w.atStations ? [w.stations.photography ? `${num(w.stations.photography)} photography` : "", w.stations.processing ? `${num(w.stations.processing)} prep` : "", w.stations.fulfillment ? `${num(w.stations.fulfillment)} packing` : "", w.stations.other ? `${num(w.stations.other)} other` : ""].filter(Boolean).join(" · ") : undefined} />
                <PlaceRow label="Sold, waiting to ship" n={w.soldWaiting} href={WHERE_LINKS.soldWaiting} tone="amber" />
                <PlaceRow label="On hold" n={w.onHold} href={WHERE_LINKS.onHold} />
                <PlaceRow label="Missing" n={w.missing} href={WHERE_LINKS.missing} tone="rose" />
                {w.damaged !== null && <PlaceRow label="Damaged" n={w.damaged} href={WHERE_LINKS.damaged} tone="blush" />}
              </ul>
              <p className="mt-1 text-xs text-taupe-deep">These add up to all {num(w.total)} pieces the studio is responsible for right now. Each piece is counted once.</p>
            </>
          )}
        </Card>
      </section>

      {/* 3. Am I making money? Only for people cleared for financials; nothing financial is queried for anyone else. */}
      {m && opProfit && (
        <section aria-labelledby="q-money">
          <Card>
            <div className="flex items-baseline justify-between gap-3"><CardTitle id="q-money">Am I making money?</CardTitle><Link href="/money" className="shrink-0 text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Money</Link></div>
            <div className="mt-2 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm text-charcoal-soft">Profit this month, after expenses</div>
                <div className={`font-display text-3xl tabular-nums ${opProfit.value.kind === "money" && (opProfit.value.amount ?? 0) > 0 ? "text-sage-deep" : ""}`}>{metricValue(opProfit)}</div>
              </div>
              <StatusBadge status={opProfit.status} />
            </div>
            {opProfit.reason && <p className="mt-1 text-sm text-taupe-deep">{opProfit.reason} {m.tiles.month.unknownCostSales > 0 && <Link href="/purchases/costs" className="underline">Fill in costs</Link>}</p>}
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <div><dt className="text-charcoal-soft">Sales this month</dt><dd className="font-display text-lg tabular-nums">{m.tiles.month.salesCount ? <>{fmtCents(m.tiles.month.revenueCents, { whole: true })} <span className="text-sm text-charcoal-soft">· {num(m.tiles.month.salesCount)} sold</span></> : <NotYet>None yet</NotYet>}</dd></div>
              <div><dt className="text-charcoal-soft">Sales today</dt><dd className="font-display text-lg tabular-nums">{m.tiles.today.salesCount ? fmtCents(m.tiles.today.revenueCents) : <NotYet>None yet</NotYet>}</dd></div>
            </dl>
          </Card>
        </section>
      )}

      {/* 4. How much money is tied up in inventory? */}
      {m && invest && (
        <section aria-labelledby="q-tied">
          <Card>
            <div className="flex items-baseline justify-between gap-3"><CardTitle id="q-tied">How much money is tied up in inventory?</CardTitle><Link href="/purchases/costs" className="shrink-0 text-sm text-charcoal-soft underline-offset-2 hover:underline">Costs</Link></div>
            <div className="mt-2 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm text-charcoal-soft">What you paid for the {num(c.units)} pieces on hand</div>
                <div className="font-display text-3xl tabular-nums">{metricValue(invest)}{m.inventory.unitsCostUnknown > 0 && invest.value.kind === "money" && invest.value.amount !== null ? <span className="text-base text-charcoal-soft"> known so far</span> : null}</div>
              </div>
              <StatusBadge status={invest.status} />
            </div>
            {invest.reason && <p className="mt-1 text-sm text-taupe-deep">{invest.reason}</p>}
            <p className="mt-2 text-sm text-charcoal-soft">
              Could sell for {m.inventory.resaleEstimateCents === null ? "an amount that can't be estimated yet (no prices set)" : `about ${fmtCents(m.inventory.resaleEstimateCents, { whole: true })}`}
              {" "}· priced: {num(m.inventory.unitsWithPrice)} of {num(c.units)} pieces{m.inventory.unitsWithPrice < c.units ? ", so this is a floor, not a total" : ""}.
            </p>
          </Card>
        </section>
      )}

      {/* 5. Is my backlog getting smaller? */}
      <section aria-labelledby="q-backlog">
        <Card>
          <div className="flex items-baseline justify-between gap-3"><CardTitle id="q-backlog">Is my backlog getting smaller?</CardTitle><Link href="/inventory?needs=backlog" className="shrink-0 text-sm text-charcoal-soft underline-offset-2 hover:underline">See the pile</Link></div>
          <div className="mt-2 flex items-end justify-between gap-4">
            <div>
              <div className="text-sm text-charcoal-soft">Pieces that still need something</div>
              <div className="font-display text-3xl tabular-nums">{num(b.now.backlogUnits)}</div>
            </div>
            <dl className="flex gap-4 text-right text-sm">
              {comparisons.map((x) => (
                <div key={x.day}><dt className="text-charcoal-soft">{x.daysAgo === 7 ? "7 days ago" : x.daysAgo === 30 ? "30 days ago" : fmtDay(x.day)}</dt><dd className="font-display text-lg tabular-nums">{num(x.backlog)}</dd></div>
              ))}
            </dl>
          </div>
          <p className="mt-2">{b.sentence}</p>
          {b.points.length >= 2 && (
            <div className="mt-2">
              <TrendLine unit="pieces" points={b.points.map((p) => ({ label: fmtDay(p.day), value: p.backlog }))}
                summary={`To-do pile on each measured day since ${fmtDay(b.points[0].day)}: from ${num(b.points[0].backlog)} to ${num(b.now.backlogUnits)} today.`}
                caption="Pieces that still needed something, on each day it was measured" />
            </div>
          )}
          <p className="mt-2 text-sm text-charcoal-soft">
            Right now: {num(b.now.noShelf)} with no shelf · {num(b.now.noPhotos)} need photos · {num(b.now.noProduct)} need a product match · {num(b.now.unlistedReady)} ready to list. A piece missing two things is counted once in the total.
          </p>
          <p className="mt-1 text-xs text-taupe-deep">
            {b.trackingSince ? `Tracking started on ${fmtDay(b.trackingSince)}. Earlier days were never measured, so they are left blank rather than guessed.` : "Tracking starts today."}
            {" "}Last 7 days: {num(b.flow.added)} added, {num(b.flow.sold)} sold.
          </p>
        </Card>
      </section>

      {/* Everything else: one tap away, never in the way */}
      <details className="group rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper/60">
        <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 px-4 font-medium">
          <span>See more{m ? ": cash, sell-through, best sellers, shelf space" : ": age ranges and shelf space"}</span>
          <span aria-hidden className="text-taupe-deep transition group-open:rotate-90">›</span>
        </summary>
        <div className="space-y-2 px-3 pb-4 sm:px-4">
          <section aria-label="All the numbers">
            <SectionTitle>All the numbers</SectionTitle>
            <p className="-mt-1 mb-2 text-sm text-charcoal-soft">Each one says how far it can be trusted: Verified (every record behind it is known), Estimated (some inputs are estimates) or Incomplete (something is missing, and what).</p>
            <Card><ul className="divide-y divide-taupe-soft/70">{data.metrics.map((x) => <MetricRow key={x.key} m={x} />)}</ul></Card>
          </section>

          {m && cash && (
            <section aria-label="Money this month">
              <SectionTitle action={<Link href="/money" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Money</Link>}>Money in more detail</SectionTitle>
              {m.tiles.provisional && (
                <div className="mb-3">
                  <Notice tone="amber" title="These profit numbers are provisional">
                    <ul className="list-disc pl-5">{m.tiles.provisionalReasons.map((r) => <li key={r}>{r}.</li>)}</ul>
                    <p className="mt-1">They&apos;ll firm up as costs and fees get filled in. <Link href="/purchases/costs" className="underline">Fill in costs</Link></p>
                  </Notice>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Stat label="Profit today" value={m.tiles.today.salesCount ? money(m.tiles.today.contributionCents, m.tiles.today.provisional) : <NotYet>No sales yet today</NotYet>} sub="after cost, fees, shipping" />
                <Stat label="Sales, last 7 days" value={m.tiles.week.salesCount ? fmtCents(m.tiles.week.revenueCents, { whole: true }) : <NotYet>None yet</NotYet>} sub={`${m.tiles.week.salesCount} sold`} href="/sales" />
                <Stat label="Marketplaces owe you" value={m.tiles.receivables.cents === null ? <NotYet>Nothing recorded yet</NotYet> : `about ${fmtCents(m.tiles.receivables.cents, { whole: true })}`}
                  sub={m.tiles.receivables.cents === null ? undefined : "sales not yet paid out (estimate)"} href="/money" />
                <Stat label="Bought vs sold this month"
                  value={<span className="text-lg">{m.tiles.monthPurchases.count === 0 ? "No purchases dated this month" : `${money(m.tiles.monthPurchases.cents, m.tiles.monthPurchases.unknown > 0)} bought`} · {m.tiles.month.salesCount ? `${fmtCents(m.tiles.month.revenueCents, { whole: true })} sold` : "no sales yet"}</span>}
                  sub={m.tiles.monthPurchases.unknown > 0 ? `${m.tiles.monthPurchases.unknown} of ${m.tiles.monthPurchases.count} purchase totals unknown, so the bought figure is low` : "what you spent on inventory next to what you sold"} href="/purchases" />
              </div>
              {m.tiles.cash.netCents !== null && <p className="mt-2 text-xs text-taupe-deep">Cash available = payouts received − purchases − expenses + money you put in − money you took out, from everything recorded so far. It is not your bank balance.{m.tiles.cash.undatedPurchases > 0 ? ` ${m.tiles.cash.undatedPurchases} purchase${m.tiles.cash.undatedPurchases === 1 ? " has" : "s have"} no date and aren't counted.` : ""}</p>}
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
                      points={m.trend.map((x) => ({ label: fmtDay(x.start), a: x.revenueCents, b: x.profitCents, note: x.unknownCostSales ? `${x.unknownCostSales} cost unknown` : undefined }))}
                      summary={(() => {
                        const rev = m.trend.reduce((s, x) => s + x.revenueCents, 0), pr = m.trend.reduce((s, x) => s + x.profitCents, 0), unk = m.trend.reduce((s, x) => s + x.unknownCostSales, 0);
                        const best = m.trend.reduce((a, x) => (x.revenueCents > a.revenueCents ? x : a), m.trend[0]);
                        return rev === 0 ? "No sales in the last 12 weeks yet." : `Last 12 weeks: ${fmtCents(rev, { whole: true })} in sales and ${unk ? "about " : ""}${fmtCents(pr, { whole: true })} profit before expenses. Best week started ${fmtDay(best.start)}.${unk ? ` ${unk} sales have no cost yet, so profit is overstated.` : ""}`;
                      })()} />
                  </div>
                </Card>
                <Card>
                  <CardTitle>Items added and sold by week</CardTitle>
                  <div className="mt-3">
                    <PairedBars aName="Added" bName="Sold" caption="Items added and items sold for each of the last 12 weeks" format={(n) => n.toLocaleString("en-US")}
                      points={m.trend.map((x) => ({ label: fmtDay(x.start), a: x.added, b: x.sold }))}
                      summary={`Last 12 weeks: ${num(m.trend.reduce((s, x) => s + x.added, 0))} items added and ${num(m.trend.reduce((s, x) => s + x.sold, 0))} sold.`} />
                  </div>
                </Card>
              </div>
            </section>
          )}

          {!data.brandNew && (
            <section aria-label="What needs to sell first">
              <SectionTitle action={<Link href="/aging" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Move It Along</Link>}>What needs to sell first?</SectionTitle>
              <Card>
                <p className="mb-3 text-sm text-charcoal-soft">How long what&apos;s here has been here: all {num(c.units)} pieces on hand. The longest-waiting are at the bottom; tap a row for ideas.</p>
                <ShareBars rows={data.aging.map((x) => ({ label: x.label, value: x.count, href: `/aging?bucket=${x.key}`,
                  sub: x.cost ? `${fmtCents(x.cost.knownCents, { whole: true })} cost${x.cost.unknownUnits ? `, ${x.cost.unknownUnits} unknown` : ""}` : undefined }))} />
              </Card>
            </section>
          )}

          {!data.brandNew && (
            <section aria-label="How much space is left">
              <SectionTitle action={<Link href="/locations" className="text-sm text-charcoal-soft underline-offset-2 hover:underline">Open Shelves & Bins</Link>}>How much space is left?</SectionTitle>
              <Card>
                {st.capacity === null
                  ? <p className="text-charcoal-soft">No shelf or bin has a capacity set yet, so there&apos;s no way to say how full things are. Add a capacity to a few bins in Shelves & Bins and this will fill in.</p>
                  : <>
                      <Progress value={st.used} max={st.capacity} tone={st.used * 10 > st.capacity * 9 ? "amber" : "sage"} label="Spots in use" />
                      <p className="mt-2 text-sm text-charcoal-soft">{st.used >= st.capacity ? "The shelves with a capacity set are full." : `Room for about ${num(st.capacity - st.used)} more.`}{st.overFull.length > 0 ? ` ${st.overFull.length} ${st.overFull.length === 1 ? "bin is" : "bins are"} over capacity: ${st.overFull.slice(0, 4).map((x) => x.code).join(", ")}${st.overFull.length > 4 ? ` and ${st.overFull.length - 4} more` : ""}.` : ""}</p>
                    </>}
                <div className="mt-3 flex flex-wrap gap-2 text-sm">
                  {st.shelvedElsewhere > 0 && <Badge>{num(st.shelvedElsewhere)} on shelves with no capacity set</Badge>}
                  {c.missing > 0 && <Link href={WHERE_LINKS.missing}><Badge tone="blush">{num(c.missing)} marked missing</Badge></Link>}
                </div>
              </Card>
            </section>
          )}

          {m && !data.brandNew && (
            <section aria-label="Where the profit comes from">
              <SectionTitle>Where the profit comes from</SectionTitle>
              <p className="-mt-1 mb-3 text-sm text-charcoal-soft">All {num(m.breakdowns.allSales)} sales so far, the top five of each grouping. Profit here is after cost, fees and shipping, before business expenses.</p>
              <div className="grid gap-3 lg:grid-cols-2">
                <Breakdown title="By where it sold" rows={m.breakdowns.channel} groups={m.breakdowns.groups.channel} empty="No sales recorded yet." />
                <Breakdown title="By supplier" rows={m.breakdowns.supplier} groups={m.breakdowns.groups.supplier} empty="No sales recorded yet." />
                <Breakdown title="By brand" rows={m.breakdowns.brand} groups={m.breakdowns.groups.brand} empty="No sales recorded yet." />
                <Breakdown title="By category" rows={m.breakdowns.category} groups={m.breakdowns.groups.category} empty="No sales recorded yet." />
                <Breakdown title="By live show" rows={m.breakdowns.show} groups={m.breakdowns.groups.show} empty="No live show sales recorded yet." />
              </div>
            </section>
          )}
        </div>
      </details>
    </div>
  );
}
