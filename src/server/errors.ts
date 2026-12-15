// Error monitoring without a required outside service.
// Server errors (src/instrumentation.ts) and screen errors (the error boundaries, through /api/health/client-error) are
// written to the error_log table over the privileged connection. The owner reads them under Settings, Problems.
// Optional extras, each only when its setting exists: forward to Sentry (SENTRY_DSN), email the maintainer (ALERT_EMAIL).
// No Next.js imports here, so tests call these functions directly.
import { createHash, randomUUID } from "crypto";
import type { Tx } from "@/lib/db";
import { asService } from "@/lib/db";
import { env } from "@/lib/env";

export type ErrorReport = {
  source: "server" | "client";
  message: string;
  digest?: string | null;
  stack?: string | null;
  route?: string | null;
  method?: string | null;
  userId?: string | null;
};
type Runner = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
type Fetch = typeof fetch;
export type RecordOptions = { run?: Runner; fetch?: Fetch; sentryDsn?: string; alertEmail?: string; resendKey?: string; emailFrom?: string; release?: string; environment?: string };

/** No more than this many different errors are stored per hour. Repeats of a stored error only raise its count. */
export const MAX_DISTINCT_PER_HOUR = 40;
/** No more than this many alert emails per hour, whatever happens. */
export const MAX_ALERTS_PER_HOUR = 5;
const MAX_WRITES_PER_MINUTE = 60; // per server instance: a crash loop must not hammer the database
const KEEP_DAYS = 90;

const g = globalThis as unknown as { __rsErrWindow?: { minute: number; n: number } };

/** Secrets must never land in the log: connection strings, API keys and tokens are blanked before anything is stored or sent. */
export function redact(text: string): string {
  return text
    .replace(/\b(postgres(?:ql)?|https?):\/\/[^\s/@:]+:[^\s/@]+@/gi, "$1://[hidden]@")
    .replace(/\bsb_(secret|publishable)_[A-Za-z0-9_-]+/g, "sb_$1_[hidden]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[hidden token]")
    .replace(/\b(re|sk|pk|whsec)_[A-Za-z0-9_-]{12,}/g, "$1_[hidden]")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [hidden]")
    .replace(/((?:password|secret|token|apikey|api_key|authorization)["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}/gi, "$1[hidden]");
}

/** Path only. Query strings can carry search text or ids that do not belong in a log. */
export function cleanRoute(route: string | null | undefined): string | null {
  if (!route) return null;
  const p = route.split(/[?#]/)[0].trim();
  return p ? p.slice(0, 200) : null;
}

export function trimStack(stack: string | null | undefined): string | null {
  if (!stack) return null;
  return redact(stack.split("\n").slice(0, 25).join("\n")).slice(0, 4000);
}

export function digestFor(r: Pick<ErrorReport, "source" | "message" | "digest" | "route">): string {
  const d = (r.digest ?? "").trim();
  if (d && /^[A-Za-z0-9_:-]{4,80}$/.test(d)) return d;
  return createHash("sha256").update(`${r.source}|${cleanRoute(r.route) ?? ""}|${redact(r.message).split("\n")[0].slice(0, 300)}`).digest("hex").slice(0, 32);
}

function allowWrite(): boolean {
  const minute = Math.floor(Date.now() / 60000);
  const w = g.__rsErrWindow && g.__rsErrWindow.minute === minute ? g.__rsErrWindow : (g.__rsErrWindow = { minute, n: 0 });
  w.n++;
  return w.n <= MAX_WRITES_PER_MINUTE;
}

export type Recorded = { stored: boolean; id?: number; count?: number; isNew?: boolean; forwarded?: boolean; alerted?: boolean; reason?: string };

/**
 * Store one error. Never throws: monitoring must not make a failure worse.
 * The same error (same digest) within the same clock hour is one row with a count. Outside services are contacted only
 * the first time a distinct error is seen in an hour.
 */
export async function recordError(r: ErrorReport, o: RecordOptions = {}): Promise<Recorded> {
  try {
    // redirect(), notFound() and friends travel as thrown values whose digest starts NEXT_; they are not errors
    if (/^NEXT_/.test(String(r.digest ?? "")) || /^NEXT_(REDIRECT|NOT_FOUND|HTTP_ERROR_FALLBACK)/.test(String(r.message ?? ""))) return { stored: false, reason: "framework control flow, not an error" };
    const digest = digestFor(r);
    if (!allowWrite()) return { stored: false, reason: "rate limited on this server" };
    const run = o.run ?? asService;
    const message = redact(String(r.message || "Unknown error")).slice(0, 500);
    const stack = trimStack(r.stack), route = cleanRoute(r.route), method = r.method ? String(r.method).slice(0, 10).toUpperCase() : null;
    const release = (o.release ?? env.release) || null;
    const userId = r.userId && /^[0-9a-f-]{36}$/i.test(r.userId) ? r.userId : null;
    const row = await run(async (tx) => {
      const rows = await tx<{ id: number; count: number; is_new: boolean }[]>`
        insert into error_log (source, route, method, message, digest, stack, user_id, release)
        select ${r.source}::text, ${route}::text, ${method}::text, ${message}::text, ${digest}::text, ${stack}::text, ${userId}::uuid, ${release}::text
        where (select count(*) from error_log where hour_bucket = date_trunc('hour', now())) < ${MAX_DISTINCT_PER_HOUR}
           or exists (select 1 from error_log where digest = ${digest} and hour_bucket = date_trunc('hour', now()))
        on conflict (digest, hour_bucket) do update set count = error_log.count + 1, last_at = now(), user_id = coalesce(excluded.user_id, error_log.user_id)
        returning id, count, (xmax = 0) as is_new`;
      if (rows[0]?.is_new && Math.random() < 0.05) await tx`delete from error_log where last_at < now() - make_interval(days => ${KEEP_DAYS})`;
      return rows[0] ?? null;
    });
    if (!row) return { stored: false, reason: "too many different errors this hour" };
    const out: Recorded = { stored: true, id: Number(row.id), count: row.count, isNew: row.is_new };
    if (!row.is_new) return out;

    const dsn = o.sentryDsn ?? env.sentryDsn;
    if (dsn) {
      out.forwarded = await sendToSentry(dsn, { message, digest, stack, route, method, source: r.source, release, environment: o.environment ?? process.env.VERCEL_ENV ?? "development" }, o.fetch ?? fetch).catch(() => false);
      if (out.forwarded) await run((tx) => tx`update error_log set forwarded_at = now() where id = ${row.id}`).catch(() => undefined);
    }
    const to = o.alertEmail ?? env.alertEmail, key = o.resendKey ?? env.resendKey, from = o.emailFrom ?? env.emailFrom;
    if (to && key && from) {
      // claim the alert first, so two servers seeing the same new error cannot both send, and the hourly cap holds
      const claimed = await run((tx) => tx`
        update error_log set alerted_at = now()
        where id = ${row.id} and alerted_at is null
          and (select count(*) from error_log where alerted_at > now() - interval '1 hour') < ${MAX_ALERTS_PER_HOUR}
        returning id`);
      if (claimed.length) {
        out.alerted = await sendAlertEmail({ to, key, from }, { message, digest, route, source: r.source, release }, o.fetch ?? fetch).catch(() => false);
      }
    }
    return out;
  } catch (e) {
    console.error("could not record an error:", e instanceof Error ? e.message : e);
    return { stored: false, reason: "the error log itself failed" };
  }
}

// ---------- optional: Sentry, with plain fetch (no SDK) ----------

/** https://<public_key>@<host>/<project_id>  ->  https://<host>/api/<project_id>/envelope/ */
export function sentryEndpoint(dsn: string): string | null {
  try {
    const u = new URL(dsn);
    const parts = u.pathname.split("/").filter(Boolean);
    const project = parts.pop();
    if (!u.username || !project || !/^[0-9A-Za-z_-]+$/.test(project)) return null;
    const prefix = parts.length ? `/${parts.join("/")}` : "";
    return `${u.protocol}//${u.host}${prefix}/api/${project}/envelope/`;
  } catch { return null; }
}

/**
 * Sentry's envelope format (https://develop.sentry.dev/sdk/data-model/envelopes/, read 2026-12-15): newline-separated
 * JSON. Line 1 is the envelope header (event_id and "dsn", which also authenticates the request), line 2 the item
 * header ({"type":"event","length":<bytes>}), line 3 the event payload. Event fields used are the ones listed on
 * https://develop.sentry.dev/sdk/data-model/event-payloads/ (read 2026-12-15): event_id (32 lowercase hex characters),
 * timestamp, platform, level, release, environment, transaction, tags, extra, plus "message" as shown in the envelope
 * page's own example. Built, not yet run: no Sentry project has received one of these.
 */
export function sentryEnvelope(dsn: string, e: { message: string; digest: string; stack: string | null; route: string | null; method: string | null; source: string; release: string | null; environment: string }, now = new Date()): string {
  const event_id = randomUUID().replace(/-/g, "");
  const payload = JSON.stringify({
    event_id, timestamp: now.toISOString(), platform: e.source === "client" ? "javascript" : "node", level: "error",
    message: e.message, ...(e.release ? { release: e.release } : {}), environment: e.environment,
    ...(e.route ? { transaction: e.route } : {}),
    tags: { source: e.source, digest: e.digest.slice(0, 190), ...(e.method ? { method: e.method } : {}) },
    extra: { ...(e.stack ? { stack: e.stack } : {}) },
  });
  return `${JSON.stringify({ event_id, dsn })}\n${JSON.stringify({ type: "event", length: Buffer.byteLength(payload), content_type: "application/json" })}\n${payload}\n`;
}

async function sendToSentry(dsn: string, e: Parameters<typeof sentryEnvelope>[1], f: Fetch): Promise<boolean> {
  const url = sentryEndpoint(dsn);
  if (!url) return false;
  const res = await f(url, { method: "POST", headers: { "Content-Type": "application/x-sentry-envelope" }, body: sentryEnvelope(dsn, e), signal: AbortSignal.timeout(4000) });
  return res.ok;
}

// ---------- optional: email the maintainer ----------

async function sendAlertEmail(c: { to: string; key: string; from: string }, e: { message: string; digest: string; route: string | null; source: string; release: string | null }, f: Fetch): Promise<boolean> {
  const where = e.route ? ` on ${e.route}` : "";
  const text = [`Resale Studio recorded a new ${e.source === "client" ? "screen" : "server"} error${where}.`, "", e.message, "", `Reference: ${e.digest}`, e.release ? `Build: ${e.release.slice(0, 7)}` : "", "",
    "Details are under Settings, Problems (owner only). At most one email is sent per distinct error per hour."].filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n");
  // Resend's send-email request: see src/server/deliver.ts for the cited shape
  const res = await f("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${c.key}`, "Content-Type": "application/json", "Idempotency-Key": `rs-error-${e.digest.slice(0, 60)}-${new Date().toISOString().slice(0, 13)}` },
    body: JSON.stringify({ from: c.from, to: [c.to], subject: `Resale Studio problem: ${e.message.slice(0, 80)}`, text }),
    signal: AbortSignal.timeout(6000),
  });
  return res.ok;
}

// ---------- reading it back (owner only; row level security enforces that) ----------

export type Problem = { digest: string; source: "server" | "client"; route: string | null; message: string; times: number; first_at: Date; last_at: Date; people: number; release: string | null; title: string; advice: string };

const AREAS: [RegExp, string][] = [
  [/^\/api\/cron/, "a scheduled background job"], [/^\/api\/health/, "the health check"], [/^\/api\/data\/export/, "a download from Import & Export"],
  [/^\/api\/labels/, "making a label file"], [/^\/api\//, "a background request"],
  [/^\/inventory/, "Inventory"], [/^\/purchases/, "Purchases"], [/^\/sales/, "Sales"], [/^\/orders/, "Orders"], [/^\/money/, "Money"], [/^\/listings/, "Listings"],
  [/^\/live/, "Live shows"], [/^\/whatnot/, "Whatnot"], [/^\/photo/, "Photos"], [/^\/labels/, "Labels"], [/^\/locations/, "Shelves and bins"], [/^\/scan/, "Scan"],
  [/^\/add/, "Add items"], [/^\/data/, "Import & Export"], [/^\/team/, "Team"], [/^\/settings/, "Settings"], [/^\/work/, "To-dos"], [/^\/notifications/, "Heads Up"],
  [/^\/recovery/, "Getting organized"], [/^\/planning/, "Before I Buy"], [/^\/aging/, "Move It Along"], [/^\/channels/, "Where I Sell"], [/^\/products/, "Products"], [/^\/$/, "Home"],
];
/** Where it happened, in the words used on screen. */
export function areaFor(route: string | null): string {
  if (!route) return "the app";
  for (const [re, name] of AREAS) if (re.test(route)) return name;
  return "the app";
}
/** One plain sentence for the owner, and what (if anything) to do. The technical message stays available underneath. */
export function inPlainWords(p: { source: string; route: string | null; message: string }): { title: string; advice: string } {
  const area = areaFor(p.route), m = p.message.toLowerCase();
  const title = p.source === "client" ? `A screen in ${area} stopped working` : `Something failed in ${area}`;
  let advice = "If it keeps happening, tell whoever looks after the site and mention the reference below.";
  if (/timeout|timed out|econnreset|connect|too many clients|connection/.test(m)) advice = "This looks like a brief connection problem. Trying again usually works. If it keeps happening, tell whoever looks after the site.";
  else if (/permission denied|row-level security|not allowed|42501/.test(m)) advice = "Someone tried something their account isn't allowed to do. Nothing was changed.";
  else if (/storage|bucket|upload|download failed/.test(m)) advice = "A photo or file couldn't be saved or opened. Run the system check in Settings to test file storage.";
  return { title, advice };
}

export async function listProblems(tx: Tx, a: { days?: number; limit?: number } = {}): Promise<Problem[]> {
  const rows = await tx<Omit<Problem, "title" | "advice">[]>`
    select digest, (array_agg(source order by last_at desc))[1] as source, (array_agg(route order by last_at desc))[1] as route,
           (array_agg(message order by last_at desc))[1] as message, sum(count)::int as times, min(first_at) as first_at, max(last_at) as last_at,
           count(distinct user_id)::int as people, (array_agg(release order by last_at desc))[1] as release
    from error_log where last_at > now() - make_interval(days => ${a.days ?? 14})
    group by digest order by max(last_at) desc limit ${a.limit ?? 50}`;
  return rows.map((r) => ({ ...r, ...inPlainWords(r) }));
}
export async function clearProblems(tx: Tx): Promise<number> {
  return (await tx`delete from error_log`).count;
}
/** Total error events in the last 24 hours (repeats included). */
export async function errorCount24h(tx: Tx): Promise<number> {
  return (await tx`select coalesce(sum(count), 0)::int as n from error_log where last_at > now() - interval '24 hours'`)[0].n as number;
}

// ---------- heartbeats: "the daily job really ran" ----------

/**
 * Call at the end of a scheduled job that succeeded: `await recordHeartbeat(tx, "daily")`.
 * Stored in settings under key "heartbeat" as { daily: "<time>", weekly: "<time>" }. The deep health check reads it.
 */
export async function recordHeartbeat(tx: Tx, name: string): Promise<void> {
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(name)) throw new Error("bad heartbeat name");
  await tx`insert into settings (key, value) values ('heartbeat', jsonb_build_object(${name}::text, now()))
           on conflict (key) do update set value = settings.value || excluded.value, updated_at = now()`;
}
export async function getHeartbeats(tx: Tx): Promise<Record<string, string>> {
  const r = await tx`select value from settings where key = 'heartbeat'`;
  return (r[0]?.value ?? {}) as Record<string, string>;
}
