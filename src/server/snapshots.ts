// One row per business day, so Home can answer "Is my backlog getting smaller?" with history instead of a guess.
// The measuring itself lives in the database (app.backlog_counts, app.take_snapshot, app.backfill_snapshots in 0270_ops.sql)
// so the scheduled job and a signed-in visit to Home count in exactly the same way. No money is read or returned here,
// except costUnknown, which is only fetched for people cleared for financials. No Next.js imports.
import type { Tx } from "@/lib/db";
import { UserError } from "@/server/core";
import { addDays, businessDay } from "@/server/aging";

export type BacklogCounts = {
  unitsOnHand: number; noShelf: number; noPhotos: number; noProduct: number; unlistedReady: number; listed: number;
  ordersOpen: number; openTasks: number;
  /** each piece counted once if it is not listed yet, or has no shelf, or has no product */
  backlogUnits: number;
};

/** The backlog as it stands this second, under the caller's own access. */
export async function backlogNow(tx: Tx): Promise<BacklogCounts> {
  const c = (await tx`select app.backlog_counts() as c`)[0].c as Record<string, number>;
  const n = (k: string) => Number(c[k] ?? 0);
  return { unitsOnHand: n("units_on_hand"), noShelf: n("no_shelf"), noPhotos: n("no_photos"), noProduct: n("no_product"), unlistedReady: n("unlisted_ready"),
    listed: n("listed"), ordersOpen: n("orders_open"), openTasks: n("open_tasks"), backlogUnits: n("backlog_units") };
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Write the snapshot for a business day (YYYY-MM-DD in the owner's time zone; default today). Safe to call any number of times.
 *  - today: every measure, as it stands now. The scheduled job refreshes the row; a signed-in person only creates it (once a day).
 *  - a past day: only "items added" and "items sold", which come exactly from each item's own timestamps. The state measures
 *    (no shelf, no photos and so on) are left as they are, because they cannot be known after the fact.
 * Returns true when a row was written.
 */
export async function takeSnapshot(tx: Tx, day?: string | null): Promise<boolean> {
  if (day != null && !DAY_RE.test(day)) throw new UserError("That isn't a calendar day.");
  return (await tx`select app.take_snapshot(${day ?? null}::date) as ok`)[0].ok as boolean;
}

/** From Home: take today's snapshot if nobody has yet. Never throws, never more than one write a day. */
export async function snapshotIfDue(tx: Tx): Promise<boolean> {
  const have = await tx`select 1 from daily_snapshots where day = app.today() and taken_at is not null`;
  if (have.length) return false;
  // inside a savepoint, so a failure here can never spoil the page's own transaction
  try { return (await tx.savepoint((sp) => takeSnapshot(sp as unknown as Tx))) as boolean; }
  catch (e) { console.error("snapshot skipped", e); return false; }
}

/** Rebuild "items added" and "items sold" for past days (exact, from timestamps). Returns how many day rows changed. */
export async function backfill(tx: Tx, days = 400): Promise<number> {
  return (await tx`select app.backfill_snapshots(${Math.floor(days)}::int) as n`)[0].n as number;
}

export type TrendPoint = { day: string; backlog: number };
export type Comparison = {
  /** the snapshot day actually used (the latest one on or before the target day) */
  day: string; daysAgo: number; backlog: number;
  /** today's backlog minus that day's: negative means the pile got smaller */
  change: number;
};
export type BacklogTrend = {
  today: string; now: BacklogCounts;
  /** first day a full snapshot exists; null when tracking has not started */
  trackingSince: string | null;
  week: Comparison | null; month: Comparison | null;
  /** measured days in the last 30, oldest first, ending with today's live count. Days with no snapshot are simply absent. */
  points: TrendPoint[];
  /** pieces added and sold in the last 7 full days plus today so far (exact, from timestamps) */
  flow: { added: number; sold: number };
  /** only for people cleared for financials */
  costUnknown?: { now: number | null; weekAgo: number | null };
  sentence: string;
};

const pieces = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "piece" : "pieces"}`;

/** The plain sentence under the trend. States the direction and the size; never judges it. */
export function backlogSentence(t: Pick<BacklogTrend, "now" | "week" | "month" | "trackingSince">, fmtDay: (day: string) => string): string {
  const c = t.week ?? t.month;
  if (!c) {
    return t.trackingSince
      ? `Tracking started on ${fmtDay(t.trackingSince)}. A comparison will show up once there is a week of history.`
      : "Tracking starts today. A comparison will show up once there is a week of history.";
  }
  const named = (c === t.week && c.daysAgo === 7) || (c === t.month && c.daysAgo === 30);
  const since = named ? (c === t.week ? "last week" : "a month ago") : fmtDay(c.day);
  if (c.change === 0) return `Your to-do pile is the same size as ${named ? since : `on ${since}`}: ${pieces(t.now.backlogUnits)}.`;
  return `Your to-do pile is ${c.change < 0 ? "down" : "up"} ${pieces(Math.abs(c.change))} since ${since}.`;
}

/**
 * Today's backlog next to 7 and 30 days ago. Only real snapshots are compared: when the day 7 (or 30) days back was never
 * measured, the latest earlier snapshot inside that window is used and named by its date; when there is none, the comparison is null
 * and the caller shows "tracking started on <date>".
 */
export async function backlogTrend(tx: Tx, a: { canFin: boolean; now?: Date; fmtDay?: (day: string) => string }): Promise<BacklogTrend> {
  const { day: today } = await businessDay(tx, a.now ?? new Date());
  const now = await backlogNow(tx);
  const from = addDays(today, -36);
  const rows = await tx<{ day: string; backlog_units: number | null; items_added: number | null; items_sold: number | null; measured: boolean }[]>`
    select day::text as day, backlog_units, items_added, items_sold, taken_at is not null as measured
    from daily_snapshots where day >= ${from}::date and day <= ${today}::date order by day`;
  const first = (await tx`select min(day)::text as day from daily_snapshots where taken_at is not null`)[0].day as string | null;
  const measured = rows.filter((r) => r.measured && r.backlog_units !== null && r.day < today);
  const diff = (d: string) => Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86400000);
  const pick = (target: number, oldest: number): Comparison | null => {
    const r = measured.filter((x) => diff(x.day) >= target && diff(x.day) <= oldest).pop(); // the latest one on or before the target day
    return r ? { day: r.day, daysAgo: diff(r.day), backlog: r.backlog_units as number, change: now.backlogUnits - (r.backlog_units as number) } : null;
  };
  const week = pick(7, 13), month = pick(30, 36);
  const flowFrom = addDays(today, -7);
  const todayRow = (await tx`
    select (select count(*)::int from items where status not in ('reserved_label','removed')
              and coalesce(received_at, created_at) >= (${today}::date::timestamp at time zone app.tz())) as added,
           (select count(*)::int from items where status in ('sold','shipped') and sold_at >= (${today}::date::timestamp at time zone app.tz())) as sold`)[0];
  const past = rows.filter((r) => r.day >= flowFrom && r.day < today);
  const out: BacklogTrend = {
    today, now, trackingSince: first, week, month,
    points: [...measured.filter((r) => diff(r.day) <= 30).map((r) => ({ day: r.day, backlog: r.backlog_units as number })), { day: today, backlog: now.backlogUnits }],
    flow: { added: past.reduce((s, r) => s + (r.items_added ?? 0), 0) + todayRow.added, sold: past.reduce((s, r) => s + (r.items_sold ?? 0), 0) + todayRow.sold },
    sentence: "",
  };
  if (a.canFin) {
    // its own table, readable only by people cleared for financials (row level security): a floor account would get no rows here
    const fin = await tx<{ day: string; cost_unknown_units: number }[]>`select day::text as day, cost_unknown_units from daily_snapshot_costs where day >= ${addDays(today, -13)}::date order by day`;
    const nowUnknown = (await tx`select count(*)::int as n from items i join item_costs c on c.item_id = i.id
                                 where i.status in ('in_stock','processing','listed','reserved','returned') and c.cost_status = 'unknown'`)[0].n as number;
    const w = fin.filter((r) => r.day <= addDays(today, -7)).pop();
    out.costUnknown = { now: nowUnknown, weekAgo: w ? w.cost_unknown_units : null };
  }
  out.sentence = backlogSentence(out, a.fmtDay ?? ((d) => d));
  return out;
}
