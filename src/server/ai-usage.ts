// AI usage, limits and cost. Every request to the AI service is written down here (when, what for, which model, the token
// counts the service reported, an estimated cost, and whether it worked), and the owner's limits are checked before each request.
// Prices are never built into the app: the owner types the price per million tokens for the model she chose, and until she
// does, cost is shown as unknown (never as zero). No Next.js imports, so tests can call these directly.
import type { Tx } from "@/lib/db";
import { UserError } from "@/server/core";

export type AiKind = "identify" | "listing" | "receipt" | "document" | "test";
export const AI_KIND_NAMES: Record<AiKind, string> = { identify: "Reading item photos", listing: "Writing listings", receipt: "Reading receipts", document: "Reading files", test: "Connection tests" };

/** Used until the owner chooses her own numbers, so a mistake can never run up a large bill unnoticed. */
export const DEFAULT_LIMITS = { daily_requests: 200, monthly_requests: 3000 } as const;

export type AiSettings = {
  daily_requests: number; monthly_requests: number;
  /** null = no spending limit set */
  monthly_spend_cents: number | null;
  /** price per million tokens, in cents, typed in by the owner from the AI provider's price list. null = not entered */
  input_cents_per_mtok: number | null; output_cents_per_mtok: number | null;
  /** which model the prices were entered for, so a later model change can be flagged */
  prices_for_model: string | null;
  /** true when the request limits are the built-in defaults */
  using_defaults: boolean;
};

const int = (v: unknown, min: number, max: number): number | null => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null);

export async function getAiSettings(tx: Tx): Promise<AiSettings> {
  const v = ((await tx<{ value: Record<string, unknown> }[]>`select value from settings where key = 'ai'`)[0]?.value ?? {}) as Record<string, unknown>;
  const daily = int(v.daily_requests, 0, 100_000), monthly = int(v.monthly_requests, 0, 1_000_000);
  return {
    daily_requests: daily ?? DEFAULT_LIMITS.daily_requests, monthly_requests: monthly ?? DEFAULT_LIMITS.monthly_requests,
    monthly_spend_cents: int(v.monthly_spend_cents, 0, 100_000_00),
    input_cents_per_mtok: int(v.input_cents_per_mtok, 0, 1_000_000), output_cents_per_mtok: int(v.output_cents_per_mtok, 0, 1_000_000),
    prices_for_model: typeof v.prices_for_model === "string" ? v.prices_for_model : null,
    using_defaults: daily === null && monthly === null,
  };
}

export type AiSettingsInput = {
  daily_requests: number | null; monthly_requests: number | null; monthly_spend_cents: number | null;
  input_cents_per_mtok: number | null; output_cents_per_mtok: number | null; prices_for_model?: string | null;
};
/** Owner or partner only (row level security on `settings`). null clears a value: limits go back to the defaults, prices and the spending limit to "not set". */
export async function saveAiSettings(tx: Tx, a: AiSettingsInput): Promise<AiSettings> {
  const check = (v: number | null, name: string, max: number) => { if (v !== null && int(v, 0, max) === null) throw new UserError(`${name} needs to be a whole number, zero or more.`); };
  check(a.daily_requests, "The daily limit", 100_000); check(a.monthly_requests, "The monthly limit", 1_000_000);
  check(a.monthly_spend_cents, "The monthly spending limit", 100_000_00);
  check(a.input_cents_per_mtok, "The input price", 1_000_000); check(a.output_cents_per_mtok, "The output price", 1_000_000);
  if ((a.input_cents_per_mtok === null) !== (a.output_cents_per_mtok === null)) throw new UserError("Enter both prices (input and output), or leave both empty.");
  if (a.monthly_spend_cents !== null && a.input_cents_per_mtok === null) throw new UserError("A spending limit needs the two prices, so the app can estimate what each request costs. Enter them, or use the request limits alone.");
  const value: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) if (v !== null && v !== undefined && v !== "") value[k] = v;
  const r = await tx`
    insert into settings (key, value) values ('ai', ${tx.json(value as never)})
    on conflict (key) do update set value = excluded.value, updated_at = now() returning key`;
  if (!r.length) throw new UserError("Only the owner or a partner can change the AI limits.");
  return getAiSettings(tx);
}

/**
 * Estimated cost in millionths of a dollar: tokens x (cents per million tokens) / 100.
 * null when the service reported no token counts or the owner hasn't entered prices. Unknown is never zero.
 */
export function estimateCostMicros(s: Pick<AiSettings, "input_cents_per_mtok" | "output_cents_per_mtok">, inputTokens: number | null, outputTokens: number | null): number | null {
  if (s.input_cents_per_mtok === null || s.output_cents_per_mtok === null || inputTokens === null || outputTokens === null) return null;
  return Math.round((inputTokens * s.input_cents_per_mtok + outputTokens * s.output_cents_per_mtok) / 100);
}
/** Millionths of a dollar to whole cents for display (rounded up, so a spending limit is never understated). */
export function microsToCents(micros: number | null): number | null { return micros === null ? null : Math.ceil(micros / 10_000); }

// "today" and "this month" follow the business time zone, like every other date in the app
const dayStart = (tx: Tx) => tx`(app.today()::timestamp at time zone app.tz())`;
const monthStart = (tx: Tx) => tx`(date_trunc('month', app.today())::timestamp at time zone app.tz())`;

export type KindTotals = { kind: AiKind; requests: number; worked: number; failed: number; input_tokens: number; output_tokens: number; cost_micros: number | null; unknown_cost: number };
export type UsageTotals = {
  today_requests: number;
  month: { requests: number; worked: number; failed: number; input_tokens: number; output_tokens: number;
    /** sum over requests whose cost could be estimated; null when none could */
    cost_micros: number | null;
    /** requests this month with no cost estimate (prices weren't entered, or the service reported no token counts) */
    unknown_cost: number };
  by_kind: KindTotals[];
};
export async function usageTotals(tx: Tx): Promise<UsageTotals> {
  const today = (await tx<{ n: number }[]>`select count(*)::int as n from ai_usage where created_at >= ${dayStart(tx)}`)[0].n;
  const rows = await tx<KindTotals[]>`
    select kind, count(*)::int as requests, count(*) filter (where ok)::int as worked, count(*) filter (where not ok)::int as failed,
           coalesce(sum(input_tokens), 0)::int as input_tokens, coalesce(sum(output_tokens), 0)::int as output_tokens,
           sum(est_cost_micros)::bigint as cost_micros, count(*) filter (where est_cost_micros is null)::int as unknown_cost
    from ai_usage where created_at >= ${monthStart(tx)} group by kind order by kind`;
  const sum = (f: (r: KindTotals) => number) => rows.reduce((n, r) => n + f(r), 0);
  const priced = rows.filter((r) => r.cost_micros !== null);
  return {
    today_requests: today,
    month: { requests: sum((r) => r.requests), worked: sum((r) => r.worked), failed: sum((r) => r.failed), input_tokens: sum((r) => r.input_tokens), output_tokens: sum((r) => r.output_tokens),
      cost_micros: priced.length ? priced.reduce((n, r) => n + Number(r.cost_micros), 0) : null, unknown_cost: sum((r) => r.unknown_cost) },
    by_kind: rows.map((r) => ({ ...r, cost_micros: r.cost_micros === null ? null : Number(r.cost_micros) })),
  };
}

export const LIMIT_MESSAGES = {
  day: "AI limit reached for today, manual entry still works.",
  month: "AI limit reached for this month, manual entry still works.",
  spend: "AI spending limit reached for this month, manual entry still works.",
} as const;
export type LimitCheck = { allowed: true } | { allowed: false; scope: keyof typeof LIMIT_MESSAGES; message: string };

/** Checked before every request. Every request that reached the AI service counts, whether or not it worked. */
export async function checkAiLimits(tx: Tx): Promise<LimitCheck> {
  const s = await getAiSettings(tx);
  const t = await usageTotals(tx);
  if (t.today_requests >= s.daily_requests) return { allowed: false, scope: "day", message: LIMIT_MESSAGES.day };
  if (t.month.requests >= s.monthly_requests) return { allowed: false, scope: "month", message: LIMIT_MESSAGES.month };
  if (s.monthly_spend_cents !== null && t.month.cost_micros !== null && t.month.cost_micros >= s.monthly_spend_cents * 10_000) return { allowed: false, scope: "spend", message: LIMIT_MESSAGES.spend };
  return { allowed: true };
}

export type UsageRow = {
  kind: AiKind; model: string | null; ok: boolean; outcome: string; httpStatus?: number | null; attempts: number; durationMs?: number | null;
  inputTokens: number | null; outputTokens: number | null; message?: string | null; userId?: string | null;
};
export async function recordAiUsage(tx: Tx, r: UsageRow): Promise<void> {
  const cost = estimateCostMicros(await getAiSettings(tx), r.inputTokens, r.outputTokens);
  await tx`
    insert into ai_usage (user_id, kind, model, ok, outcome, http_status, attempts, duration_ms, input_tokens, output_tokens, est_cost_micros, message)
    values (${r.userId ?? null}, ${r.kind}, ${r.model}, ${r.ok}, ${r.outcome}, ${r.httpStatus ?? null}, ${r.attempts}, ${r.durationMs ?? null},
            ${r.inputTokens}, ${r.outputTokens}, ${cost}, ${r.message ? r.message.slice(0, 500) : null})`;
}

export type RecentUsage = { id: string; created_at: Date; kind: AiKind; model: string | null; ok: boolean; outcome: string; http_status: number | null; attempts: number; input_tokens: number | null; output_tokens: number | null; est_cost_micros: number | null; message: string | null };
export function recentUsage(tx: Tx, limit = 20) {
  return tx<RecentUsage[]>`select id, created_at, kind, model, ok, outcome, http_status, attempts, input_tokens, output_tokens, est_cost_micros, message from ai_usage order by created_at desc limit ${limit}`;
}
