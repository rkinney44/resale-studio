// Heads-up notices. Every notice has a dedupe key, so running a generator twice never repeats one.
// Restraint is built in: most notices are batched (one per day or week), and at most DAILY_CAP ordinary notices are created per day.
// These functions need to read purchases and bank lines, so they run either from the scheduled jobs (service access) or as the owner.
// Most notices are visible to the whole team, so none of them contains a money amount. Each notice also has an audience
// ("all", "finance", "admin") that the database enforces (0270_ops.sql): a floor account cannot read a finance notice at all.
// This file also holds the scheduled-job runner: a list of isolated steps, each recorded in job_runs.
import type { Tx } from "@/lib/db";
import { UserError } from "@/server/core";
import { cleanupOrphanUploads } from "@/lib/uploads";
import { agingSummary, businessDay, getSetting, ON_HAND, setSetting, weekKey } from "@/server/aging";
import { backupStatus } from "@/server/backup";
import { reconciliationOpen, storageUse } from "@/server/dashboard";
import { deliverPending, emailConnected, pushConnected } from "@/server/deliver";
import { recordHeartbeat } from "@/server/errors";
import { releaseExpiredHolds } from "@/server/orders";
import { takeSnapshot } from "@/server/snapshots";
import { attachDisplayCopy, photosNeedingDisplayCopy, serverDisplayCopy } from "@/server/photos";
import { getFile } from "@/lib/storage";
import { deactivateExpired, syncSignInBlocks } from "@/server/team";

export const DAILY_CAP = 6;
export const PREF_KEYS = ["shipping_deadlines", "sold_elsewhere", "missing_inventory", "unreconciled", "return_deadlines", "capacity", "aged", "low_supplies", "daily_summary", "weekly_summary"] as const;
export type PrefKey = (typeof PREF_KEYS)[number];
export type Prefs = Record<PrefKey, boolean>;
export const PREF_LABEL: Record<PrefKey, { label: string; hint: string }> = {
  shipping_deadlines: { label: "Shipping deadlines", hint: "Orders due today or past their ship-by date. Once a day." },
  sold_elsewhere: { label: "Sold but still listed elsewhere", hint: "So nothing sells twice. Once a day while any are open." },
  missing_inventory: { label: "Missing items", hint: "Once a week while anything is marked missing." },
  unreconciled: { label: "Bank lines to match", hint: "Once a week at most. Shown only to people who can see money." },
  return_deadlines: { label: "Return windows closing", hint: "7 days and 2 days before a purchase can no longer go back." },
  capacity: { label: "Shelf space", hint: "A bin over its capacity, or shelves more than 90% full. Once a week." },
  aged: { label: "Older inventory", hint: "One note per age range per week when items cross into it." },
  low_supplies: { label: "Shipping supplies running low", hint: "Once a week per supply." },
  daily_summary: { label: "Daily summary", hint: "A short morning note with the day's counts." },
  weekly_summary: { label: "Weekly summary", hint: "A Monday note with last week's counts." },
};

export async function getPrefs(tx: Tx): Promise<Prefs> {
  const saved = await getSetting<Record<string, unknown>>(tx, "notifications", {});
  return Object.fromEntries(PREF_KEYS.map((k) => [k, saved[k] !== false])) as Prefs;
}
export async function savePrefs(tx: Tx, p: Partial<Prefs>): Promise<void> {
  const cur = await getPrefs(tx);
  await setSetting(tx, "notifications", Object.fromEntries(PREF_KEYS.map((k) => [k, p[k] ?? cur[k]])));
}

export type Audience = "all" | "finance" | "admin";
export type Notice = {
  kind: string; title: string; body?: string | null; link?: string | null; dedupe_key: string; summary?: boolean;
  /** who may read it; enforced by row level security. Default "all". */
  audience?: Audience;
  /** time-critical (double-selling risk): stored as notifications.urgent for the delivery side */
  urgent?: boolean;
};
/** The audience each kind of notice is for. Anything not listed is for everyone. */
export const KIND_AUDIENCE: Record<string, Audience> = { unreconciled: "finance", finance_exceptions: "finance", backup_overdue: "admin", job_failed: "admin" };
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

type Env = { now: Date; tz: string; day: string; week: string };
export async function envFor(tx: Tx, now: Date): Promise<Env> {
  const { tz, day } = await businessDay(tx, now);
  return { now, tz, day, week: weekKey(day) };
}

// ---------- generators: each returns the notices that should exist right now ----------

export async function genShipping(tx: Tx, e: Env): Promise<Notice[]> {
  const r = (await tx`
    select count(*) filter (where ship_by < ${e.now})::int as overdue,
           count(*) filter (where ship_by >= ${e.now} and ship_by < ((${e.day}::date + 1)::timestamp at time zone ${e.tz}))::int as today
    from orders where status in ('awaiting_fulfillment','picked','packed') and ship_by is not null`)[0];
  if (r.overdue + r.today === 0) return [];
  const parts = [r.today ? `${plural(r.today, "order")} to ship today` : "", r.overdue ? `${plural(r.overdue, "order")} past the ship-by date` : ""].filter(Boolean);
  return [{ kind: "shipping_deadlines", title: parts.join(", "), body: "Open Orders to pick, pack and ship them.", link: "/orders", dedupe_key: `ship:${e.day}` }];
}

export async function genSoldElsewhere(tx: Tx, e: Env): Promise<Notice[]> {
  const n = (await tx`select count(*)::int as n from tasks where kind = 'delist' and status = 'open'`)[0].n;
  if (!n) return [];
  return [{ kind: "sold_elsewhere", title: `${plural(n, "sold item")} still listed somewhere else`, body: "Take those listings down so nothing sells twice.", link: "/work", dedupe_key: `delist-open:${e.day}`, urgent: true }];
}

export async function genMissing(tx: Tx, e: Env): Promise<Notice[]> {
  const n = (await tx`select count(*)::int as n from items where status = 'missing'`)[0].n;
  if (!n) return [];
  return [{ kind: "missing_inventory", title: `${plural(n, "item")} marked missing`, body: "A quick look on the shelves usually finds them.", link: "/inventory?status=missing", dedupe_key: `missing:${e.week}` }];
}

/** Finance only: unmatched bank lines, and (when that queue exists) transactions waiting for a person to review. Counts, never amounts. */
export async function genUnreconciled(tx: Tx, e: Env): Promise<Notice[]> {
  const r = await reconciliationOpen(tx);
  const out: Notice[] = [];
  if (r.bankLines) out.push({ kind: "unreconciled", title: `${plural(r.bankLines, "bank line")} waiting to be matched`, body: "Matching them keeps the cash picture right.", link: "/money/bank", dedupe_key: `unrec:${e.week}`, audience: "finance" });
  if (r.exceptions) out.push({ kind: "finance_exceptions", title: `${plural(r.exceptions, "transaction")} waiting for you to review`, body: "The app couldn't classify them on its own, so nothing was guessed.", link: "/money/exceptions", dedupe_key: `finexc:${e.week}`, audience: "finance" });
  return out;
}

/** Two notices per returnable purchase at most: one inside 7 days, one inside 2 days. Only while items from it are still here. */
export async function genReturns(tx: Tx, e: Env): Promise<Notice[]> {
  const rows = await tx`
    select l.id, l.lot_code, (l.return_deadline - ${e.day}::date)::int as days_left, (select name from suppliers s where s.id = l.supplier_id) as supplier
    from purchase_lots l
    where l.return_eligible and l.return_deadline >= ${e.day}::date and l.return_deadline <= ${e.day}::date + 7
      and exists (select 1 from items i where i.lot_id = l.id and i.status in ${tx(ON_HAND)})
    order by l.return_deadline`;
  return rows.map((r) => {
    const stage = r.days_left <= 2 ? 2 : 7;
    return { kind: "return_deadlines", title: `Return window for ${r.lot_code}${r.supplier ? ` (${r.supplier})` : ""} closes ${r.days_left === 0 ? "today" : `in ${plural(r.days_left, "day")}`}`,
      body: "If anything from it should go back, now is the time.", link: `/purchases/${r.id}`, dedupe_key: `return:${r.id}:${stage}` };
  });
}

export async function genCapacity(tx: Tx, e: Env): Promise<Notice[]> {
  const st = await storageUse(tx);
  const out: Notice[] = [];
  if (st.overFull.length) {
    const codes = st.overFull.slice(0, 5).map((b) => b.code).join(", ");
    out.push({ kind: "capacity", title: `${plural(st.overFull.length, "bin")} over capacity`, body: `${codes}${st.overFull.length > 5 ? " and more" : ""}. Moving a few pieces makes them easier to find.`, link: "/locations", dedupe_key: `cap-bins:${e.week}` });
  }
  if (st.capacity !== null && st.capacity > 0 && st.used * 10 > st.capacity * 9)
    out.push({ kind: "capacity", title: `Shelves are about ${Math.round((st.used * 100) / st.capacity)}% full`, body: `${st.used} of ${st.capacity} spots are in use.`, link: "/locations", dedupe_key: `cap-all:${e.week}` });
  return out;
}

/** One notice per age range per week, counting items that crossed into that range in the last 7 days. */
export async function genAged(tx: Tx, e: Env): Promise<Notice[]> {
  const buckets = (await agingSummary(tx, false)).slice(1);
  const out: Notice[] = [];
  for (const b of buckets) {
    const n = (await tx`select count(*)::int as n from v_items where status in ${tx(ON_HAND)} and age_days between ${b.from} and ${b.from + 6}`)[0].n;
    if (n) out.push({ kind: "aged", title: `${plural(n, "item")} just passed ${b.from - 1} days here`, body: "Have a look when you have a minute. There are ideas for each one.", link: `/aging?bucket=${b.key}`, dedupe_key: `aged:${b.key}:${e.week}` });
  }
  return out;
}

export async function genSupplies(tx: Tx, e: Env): Promise<Notice[]> {
  const rows = await tx`select id, name, on_hand, unit from supplies where on_hand <= low_at order by name`;
  return rows.map((s) => ({ kind: "low_supplies", title: `Running low: ${s.name}`, body: `${s.on_hand} ${s.unit} left.`, link: "/notifications/supplies", dedupe_key: `supply:${s.id}:${e.week}` }));
}

/** Counts only. No money, because every team member can read notices. */
export async function workCounts(tx: Tx) {
  return (await tx`
    select (select count(*) from orders where status in ('awaiting_fulfillment','picked','packed'))::int as orders,
           (select count(*) from items i where i.status in ('in_stock','processing','returned') and not exists (select 1 from photos ph where ph.item_id = i.id))::int as no_photos,
           (select count(*) from items where status in ${tx(ON_HAND)})::int as on_hand,
           (select count(*) from items where status = 'listed')::int as listed,
           (select count(*) from items where status in ${tx(ON_HAND)} and location_id is null)::int as no_shelf,
           (select count(*) from tasks where status = 'open')::int as todos`)[0] as { orders: number; no_photos: number; on_hand: number; listed: number; no_shelf: number; todos: number };
}

export async function genDailySummary(tx: Tx, e: Env): Promise<Notice[]> {
  const c = await workCounts(tx);
  const y = (await tx`select count(*)::int as n from items where status in ('sold','shipped')
                      and sold_at >= ((${e.day}::date - 1)::timestamp at time zone ${e.tz}) and sold_at < (${e.day}::date::timestamp at time zone ${e.tz})`)[0].n;
  const body = [`${plural(y, "item")} sold yesterday`, `${plural(c.orders, "order")} to ship`, `${plural(c.no_photos, "item")} waiting for photos`, `${plural(c.no_shelf, "item")} without a shelf`, `${plural(c.todos, "open to-do")}`].join(" · ");
  return [{ kind: "daily_summary", title: `Your day at a glance`, body, link: "/work", dedupe_key: `summary:daily:${e.day}`, summary: true }];
}

export async function genWeeklySummary(tx: Tx, e: Env): Promise<Notice[]> {
  const w = (await tx`
    select (select count(*) from items where status not in ('reserved_label','removed') and coalesce(received_at, created_at) >= ((${e.week}::date - 7)::timestamp at time zone ${e.tz}) and coalesce(received_at, created_at) < (${e.week}::date::timestamp at time zone ${e.tz}))::int as added,
           (select count(*) from items where status in ('sold','shipped') and sold_at >= ((${e.week}::date - 7)::timestamp at time zone ${e.tz}) and sold_at < (${e.week}::date::timestamp at time zone ${e.tz}))::int as sold,
           (select count(*) from items where listed_at >= ((${e.week}::date - 7)::timestamp at time zone ${e.tz}) and listed_at < (${e.week}::date::timestamp at time zone ${e.tz}))::int as listed`)[0];
  const c = await workCounts(tx);
  const old = (await agingSummary(tx, false)).slice(3).reduce((s, b) => s + b.count, 0);
  const body = [`Last week: ${plural(w.added, "item")} added, ${w.listed} listed, ${w.sold} sold`, `Now: ${c.on_hand} on hand, ${c.listed} listed`, `${plural(old, "item")} here longer than 90 days`].join(" · ");
  return [{ kind: "weekly_summary", title: "Your week in review", body, link: "/", dedupe_key: `summary:weekly:${e.week}`, summary: true }];
}

// ---------- running them ----------

export type RunResult = { created: number; skippedByCap: number; candidates: number };

/** Insert what's new. Summaries don't count toward the daily cap; everything else stops at DAILY_CAP per business day. */
export async function deliver(tx: Tx, notices: Notice[], e: Env): Promise<RunResult> {
  let today = (await tx`select count(*)::int as n from notifications
                        where created_at >= (${e.day}::date::timestamp at time zone ${e.tz}) and kind not in ('daily_summary','weekly_summary')`)[0].n as number;
  let created = 0, skippedByCap = 0;
  for (const n of notices) {
    if (!n.summary) {
      if ((await tx`select 1 from notifications where dedupe_key = ${n.dedupe_key}`).length) continue;
      if (today >= DAILY_CAP) { skippedByCap++; continue; }
    }
    const r = await tx`insert into notifications (kind, title, body, link, dedupe_key, audience)
                       values (${n.kind}, ${n.title}, ${n.body ?? null}, ${n.link ?? null}, ${n.dedupe_key}, ${n.audience ?? KIND_AUDIENCE[n.kind] ?? "all"})
                       on conflict (dedupe_key) do nothing returning id`;
    if (r.length) {
      created++; if (!n.summary) today++;
      if (n.urgent) await tx`update notifications set urgent = true where id = ${r[0].id}`;
    }
  }
  return { created, skippedByCap, candidates: notices.length };
}

/** The daily job: time-sensitive notices first, so they win when the cap is close. */
export async function runDaily(tx: Tx, now = new Date()): Promise<RunResult> {
  const e = await envFor(tx, now), p = await getPrefs(tx);
  const list: Notice[] = [];
  if (p.shipping_deadlines) list.push(...(await genShipping(tx, e)));
  if (p.sold_elsewhere) list.push(...(await genSoldElsewhere(tx, e)));
  if (p.return_deadlines) list.push(...(await genReturns(tx, e)));
  if (p.capacity) list.push(...(await genCapacity(tx, e)));
  if (p.low_supplies) list.push(...(await genSupplies(tx, e)));
  if (p.missing_inventory) list.push(...(await genMissing(tx, e)));
  if (p.aged) list.push(...(await genAged(tx, e)));
  if (p.daily_summary) list.push(...(await genDailySummary(tx, e)));
  return deliver(tx, list, e);
}

export async function runWeekly(tx: Tx, now = new Date()): Promise<RunResult> {
  const e = await envFor(tx, now), p = await getPrefs(tx);
  const list: Notice[] = [];
  if (p.unreconciled) list.push(...(await genUnreconciled(tx, e)));
  if (p.weekly_summary) list.push(...(await genWeeklySummary(tx, e)));
  return deliver(tx, list, e);
}

/**
 * So notices still appear when no scheduled job is set up: when the owner opens Home, run everything at most once an hour.
 * Returns null when it ran too recently. Every key is per day or per week, so this can't flood.
 */
export async function runIfDue(tx: Tx, now = new Date()): Promise<RunResult | null> {
  const last = await getSetting<{ at?: string }>(tx, "notify_last_run", {});
  if (last.at && now.getTime() - new Date(last.at).getTime() < 3600000) return null;
  await setSetting(tx, "notify_last_run", { at: now.toISOString() });
  const d = await runDaily(tx, now), w = await runWeekly(tx, now);
  return { created: d.created + w.created, skippedByCap: d.skippedByCap + w.skippedByCap, candidates: d.candidates + w.candidates };
}

// ---------- scheduled jobs: isolated steps, each one recorded ----------

export type Service = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
export type StepResult = { step: string; ok: boolean; ms: number; skipped?: boolean; error?: string; detail?: unknown };
/** A step returns anything JSON-friendly as its detail, or skip("why") when there was nothing to run. Throwing marks only that step as failed. */
export type JobStep = { name: string; run: (service: Service, now: Date, soFar: StepResult[]) => Promise<unknown> };
const SKIPPED = "__skipped__";
export const skip = (why: string) => ({ [SKIPPED]: why });
const isSkip = (x: unknown): x is { [SKIPPED]: string } => !!x && typeof x === "object" && SKIPPED in (x as object);
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);
const jsonSafe = (x: unknown): unknown => { try { return x === undefined ? null : JSON.parse(JSON.stringify(x)); } catch { return null; } };

/** Settings key "maintenance": { orphan_cleanup_live: true } lets the daily cleanup really delete files. Until then it only looks and reports. */
export async function orphanCleanupLive(tx: Tx): Promise<boolean> {
  return (await getSetting<{ orphan_cleanup_live?: unknown }>(tx, "maintenance", {})).orphan_cleanup_live === true;
}

/**
 * The daily and weekly step lists. Order matters only where noted. Every step runs in its own transaction, so one failing
 * step cannot undo or stop another. Every outside function is an ordinary import and is called exactly once per run.
 */
export function defaultSteps(kind: "daily" | "weekly"): JobStep[] {
  const notices: JobStep = { name: "notices", run: (svc, now) => svc((tx) => (kind === "daily" ? runDaily(tx, now) : runWeekly(tx, now))) };
  // after the notices exist, hand them to email/push delivery. It does nothing when no provider is connected.
  const deliverStep: JobStep = { name: "deliver", run: (svc) => deliverPending(svc) };
  // "the job really ran, start to finish". Only recorded when every step before it finished.
  const heartbeat: JobStep = { name: "heartbeat", run: async (svc, _now, soFar) => {
    const failed = soFar.filter((r) => !r.ok).map((r) => r.step);
    if (failed.length) return skip(`not recorded, because these steps didn't finish: ${failed.join(", ")}`);
    await svc((tx) => recordHeartbeat(tx, kind));
    return { recorded: kind };
  } };
  if (kind === "weekly") return [notices, deliverStep, heartbeat];
  return [
    notices,
    { name: "expire-helpers", run: async (svc) => ({ turnedOff: (await svc((tx) => deactivateExpired(tx))).length }) },
    // after helpers whose end date has passed are turned off, block their sign-ins too (and unblock anyone turned back on)
    { name: "block-signins", run: async () => { const r = await syncSignInBlocks(); return { blocked: r.blocked.length, unblocked: r.unblocked.length, failed: r.failed.length }; } },
    { name: "release-holds", run: async (svc) => ({ released: await svc((tx) => releaseExpiredHolds(tx)) }) },
    { name: "snapshot", run: (svc) => svc(async (tx) => ({ written: await takeSnapshot(tx), day: (await tx`select app.today()::text as d`)[0].d })) },
    { name: "cleanup-uploads", run: async (svc, now) => {
        // Looks only (dryRun) until settings.maintenance.orphan_cleanup_live is true. Settings > System check says which.
        const live = await svc((tx) => orphanCleanupLive(tx));
        const r = await cleanupOrphanUploads(svc, { now, dryRun: !live });
        let noticed = 0;
        if (r.halted || r.errors.length) {
          // for whoever looks after the app (admin audience), never a floor account
          noticed = await svc(async (tx) => {
            const e = await envFor(tx, now);
            return (await deliver(tx, [{ kind: "admin_cleanup", title: "File cleanup needs a look", body: r.halted ? "The nightly cleanup stopped itself: many stored files have no record. Nothing was deleted." : "The nightly cleanup could not finish. Nothing important was lost.", link: "/notifications/settings", dedupe_key: `cleanup:${e.week}`, audience: "admin" }], e)).created;
          });
        }
        return { live, dryRun: !live, tmpRemoved: r.tmpRemoved, unreferenced: r.unreferenced.length, unreferencedRemoved: r.unreferencedRemoved, halted: r.halted, scanned: r.scanned, errors: r.errors.length, noticed };
      } },
    { name: "heic-copies", run: async (svc) => {
        // HEIC photos saved without a viewable copy (before the server could make one, or when it couldn't): up to 25 a night
        const waiting = await svc((tx) => photosNeedingDisplayCopy(tx, 25));
        let made = 0, failed = 0;
        for (const p of waiting) {
          let jpeg: Buffer | null = null;
          try { jpeg = await serverDisplayCopy(await getFile(p.storage_path), p.mime ?? "image/heic"); } catch { jpeg = null; }
          if (!jpeg) { failed++; continue; }
          try { await svc((tx) => attachDisplayCopy(tx, p.id, jpeg!)); made++; } catch { failed++; }
        }
        return waiting.length ? { waiting: waiting.length, made, failed } : skip("no photos waiting for a viewable copy");
      } },
    { name: "backup-check", run: (svc, now) => svc(async (tx) => {
        const st = await backupStatus(tx, now);
        let noticed = 0;
        if (st.nudge) {
          const e = await envFor(tx, now);
          const title = st.lastCompleteAt ? "No full backup in the last 7 days" : "No full backup yet";
          noticed = (await deliver(tx, [{ kind: "backup_overdue", title, body: "A fresh one takes a few minutes from Import & Export, whenever suits you.", link: "/data", dedupe_key: `backup:${e.week}`, audience: "admin" }], e)).created;
        }
        return { daysAgo: st.daysAgo ?? null, nudge: !!st.nudge, noticed };
      }) },
    deliverStep,
    { name: "prune-job-log", run: (svc) => svc(async (tx) => ({ removed: (await tx`delete from job_runs where ran_at < now() - interval '90 days'`).count })) },
    heartbeat,
  ];
}

/** Run every step, whatever happens to the others, and write one job_runs row per step. Never throws. */
export async function runJob(job: string, steps: JobStep[], service: Service, now = new Date()): Promise<StepResult[]> {
  const runId = crypto.randomUUID();
  const results: StepResult[] = [];
  for (const s of steps) {
    const t0 = Date.now();
    let r: StepResult;
    try {
      const out = await s.run(service, now, [...results]);
      r = isSkip(out) ? { step: s.name, ok: true, skipped: true, ms: Date.now() - t0, detail: out[SKIPPED] } : { step: s.name, ok: true, ms: Date.now() - t0, detail: jsonSafe(out) };
    } catch (err) {
      console.error(`job ${job}: step ${s.name} failed`, err);
      r = { step: s.name, ok: false, ms: Date.now() - t0, error: short(err) };
    }
    results.push(r);
    try {
      await service((tx) => tx`insert into job_runs (run_id, job, step, ok, ms, error, detail)
        values (${runId}, ${job}, ${r.step}, ${r.ok}, ${r.ms}, ${r.error ?? null}, ${tx.json((r.skipped ? { skipped: r.detail } : r.detail ?? null) as never)})`);
    } catch (err) { console.error(`job ${job}: could not record step ${s.name}`, err); }
  }
  return results;
}

/** The most recent run of a job, one row per step, for the owner's settings page. */
export async function lastJobRun(tx: Tx, job: string): Promise<{ ranAt: Date; steps: { step: string; ok: boolean; ms: number; error: string | null; skipped: string | null }[] } | null> {
  const rows = await tx<{ step: string; ok: boolean; ms: number; error: string | null; skipped: string | null; ran_at: Date }[]>`
    select step, ok, ms, error, case when jsonb_typeof(detail) = 'object' then detail ->> 'skipped' end as skipped, ran_at from job_runs
    where run_id = (select run_id from job_runs where job = ${job} order by ran_at desc, id desc limit 1) order by id`;
  return rows.length ? { ranAt: rows[0].ran_at, steps: rows.map((r) => ({ step: r.step, ok: r.ok, ms: r.ms, error: r.error, skipped: r.skipped })) } : null;
}

/**
 * The scheduled-job entry point, kept free of framework code so it can be tested directly.
 * Rejects when no secret is configured (so an unset secret can never mean "open") and when the bearer token is wrong.
 * Once authorized, every step runs; the response lists each one. `ok` is false (and the status 500) only when the
 * notices step itself failed; other failed steps are named in `failed` and raise a quiet note for the owner.
 */
export async function handleCron(req: Request, kind: "daily" | "weekly", secret: string, runAsService: Service, now = new Date(), steps: JobStep[] = defaultSteps(kind)): Promise<Response> {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (!secret) return json(503, { ok: false, error: "Scheduled jobs are not set up: CRON_SECRET is missing." });
  const got = req.headers.get("authorization") ?? "";
  const want = `Bearer ${secret}`;
  let diff = got.length ^ want.length;
  for (let i = 0; i < want.length; i++) diff |= (got.charCodeAt(i % Math.max(1, got.length)) || 0) ^ want.charCodeAt(i);
  if (diff !== 0) return json(401, { ok: false, error: "Not authorized." });

  const results = await runJob(`cron-${kind}`, steps, runAsService, now);
  const failed = results.filter((r) => !r.ok).map((r) => r.step);
  const main = results.find((r) => r.step === "notices");
  if (failed.length) {
    // a quiet note for the owner and partners; never thrown, never repeated within a day
    try {
      await runAsService(async (tx) => {
        const e = await envFor(tx, now);
        await deliver(tx, [{ kind: "job_failed", title: `A background step didn't finish: ${failed.join(", ")}`, body: "Nothing was lost. It will try again on its next run. If this keeps appearing, let whoever looks after the app know.", link: "/notifications/settings", dedupe_key: `job-failed:${kind}:${e.day}`, audience: "admin", summary: true }], e);
      });
    } catch (err) { console.error("could not raise the job notice", err); }
  }
  const body = { kind, ...(main?.ok && main.detail && typeof main.detail === "object" ? (main.detail as object) : {}), failed, steps: results };
  if (main && !main.ok) return json(500, { ok: false, error: "The job failed. Nothing was sent.", ...body });
  return json(200, { ok: true, ...body });
}

/**
 * The true state of email and phone alerts, for the wording on the Heads Up pages: "not_connected" when no email or push
 * service has been set up, "connected" when at least one has. Connected means configured; it does not prove a message has ever arrived.
 */
export async function deliveryState(): Promise<"not_connected" | "connected"> {
  return emailConnected() || pushConnected() ? "connected" : "not_connected";
}

// ---------- inbox ----------

export type Inbox = { id: string; kind: string; title: string; body: string | null; link: string | null; read_at: Date | null; created_at: Date };
export const INBOX_PAGE = 30;
/**
 * One page of notices, newest first, with the totals for the whole inbox.
 * Who sees what is decided by the database (notifications.audience and its row level security policy), not by this query:
 * a floor account never receives a finance or admin notice, whatever is asked for here. `canFin` is kept for older callers and is not used.
 * `before` is the cursor returned as `next` by the previous page.
 */
export async function inbox(tx: Tx, a: { canFin?: boolean; limit?: number; before?: string | null; unreadOnly?: boolean }): Promise<{ rows: Inbox[]; unread: number; total: number; next: string | null }> {
  const lim = Math.min(Math.max(a.limit ?? INBOX_PAGE, 1), 200);
  const m = /^(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)\|([0-9a-f-]{36})$/i.exec(a.before ?? "");
  const cur = m ? tx`and (created_at, id) < (${m[1]}::timestamptz, ${m[2]}::uuid)` : tx``;
  const only = a.unreadOnly ? tx`and read_at is null` : tx``;
  const page = await tx<(Inbox & { cur: string })[]>`
    select id, kind, title, body, link, read_at, created_at, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cur
    from notifications where true ${only} ${cur} order by created_at desc, id desc limit ${lim + 1}`;
  const rows = page.slice(0, lim), last = rows[rows.length - 1];
  const c = (await tx`select count(*)::int as total, count(*) filter (where read_at is null)::int as unread from notifications`)[0];
  return { rows: rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, link: r.link, read_at: r.read_at, created_at: r.created_at })), unread: c.unread as number, total: (a.unreadOnly ? c.unread : c.total) as number, next: page.length > lim && last ? `${last.cur}|${last.id}` : null };
}
/** The second argument is no longer used (the database decides who sees what); it stays so older callers keep compiling. */
export async function unreadCount(tx: Tx, canFin?: boolean): Promise<number> {
  void canFin;
  return (await tx`select count(*)::int as n from notifications where read_at is null`)[0].n as number;
}
export async function markRead(tx: Tx, id: string): Promise<void> { await tx`update notifications set read_at = now() where id = ${id} and read_at is null`; }
export async function markAllRead(tx: Tx): Promise<number> { return (await tx`update notifications set read_at = now() where read_at is null`).count; }

// ---------- supplies ----------

export type Supply = { id: string; name: string; on_hand: number; low_at: number; unit: string };
export const SUPPLY_CAP = 300;
export async function listSupplies(tx: Tx): Promise<Supply[]> { return tx<Supply[]>`select id, name, on_hand, low_at, unit from supplies order by name, id limit ${SUPPLY_CAP}`; }
export async function suppliesTotal(tx: Tx): Promise<number> { return (await tx`select count(*)::int as n from supplies`)[0].n as number; }
export async function saveSupply(tx: Tx, s: { id?: string | null; name: string; onHand: number; lowAt: number; unit?: string | null }): Promise<string> {
  const name = s.name.trim();
  if (!name) throw new UserError("Give the supply a name, like \"Poly mailers 10x13\".");
  if (!Number.isInteger(s.onHand) || s.onHand < 0) throw new UserError("Enter how many you have as a whole number.");
  if (!Number.isInteger(s.lowAt) || s.lowAt < 0) throw new UserError("Enter the \"running low\" number as a whole number.");
  const unit = s.unit?.trim() || "each";
  const r = s.id
    ? await tx`update supplies set name = ${name}, on_hand = ${s.onHand}, low_at = ${s.lowAt}, unit = ${unit} where id = ${s.id} returning id`
    : await tx`insert into supplies (name, on_hand, low_at, unit) values (${name}, ${s.onHand}, ${s.lowAt}, ${unit}) returning id`;
  if (!r.length) throw new UserError("That supply couldn't be saved. Your account may not be allowed to change supplies.");
  return r[0].id as string;
}
export async function adjustSupply(tx: Tx, id: string, delta: number): Promise<void> {
  const r = await tx`update supplies set on_hand = greatest(0, on_hand + ${delta}) where id = ${id} returning id`;
  if (!r.length) throw new UserError("That supply couldn't be changed.");
}
export async function removeSupply(tx: Tx, id: string): Promise<void> {
  const r = await tx`delete from supplies where id = ${id} returning id`;
  if (!r.length) throw new UserError("Only the owner can remove a supply.");
}
