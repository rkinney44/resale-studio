// Look up a store barcode in an outside product database, when it isn't in her own catalog yet.
// Server only: the provider is never called from a browser. Everything found is a prefill she checks before saving;
// nothing is created here. Any failure (no answer in 5 seconds, limit reached, odd answer) comes back as "not found"
// so the normal form keeps working exactly as before.
//
// Provider: UPCitemdb. Facts used (from its public API docs, as given in the build brief, 2026-12-15):
//   free plan, no key:  GET https://api.upcitemdb.com/prod/trial/lookup?upc=<code>   (100 requests a day)
//   paid plans:         GET https://api.upcitemdb.com/prod/v1/lookup?upc=<code>  with headers user_key: <key>, key_type: 3scale
//   answers carry X-RateLimit-Limit / -Remaining / -Reset; over the limit: HTTP 429 with Retry-After
//   JSON: code ("OK"), total, items[] { ean, title, description, upc, brand, model, color, size, dimension, weight,
//         category, currency, lowest_recorded_price, highest_recorded_price, images[], offers[] }
// STATUS: Built, not yet run for a real "found" answer. On 2026-12-15 the build machine reached the free address twice:
// one real "not found" (cached) with rate headers, then a real 429 {"code":"EXCEED_LIMIT"} with Retry-After "81090.265"
// and X-RateLimit-Reset as epoch seconds. The free 100 a day is per IP address, shared by everyone behind it.
//
// Cache (table barcode_lookups, migration 0940): found barcodes are reused for good, "not found" for 30 days.
// Daily use (table barcode_lookup_usage): calls stop once the day's allowance is used up.
import { z } from "zod";
import { asService, type Tx } from "@/lib/db";
import { parseCents } from "@/lib/money";
import { findProductByUpc } from "@/server/inventory";

/** What an outside database said about a barcode, in this app's own shape. Every field may be missing. */
export type OnlineProduct = {
  title: string | null; brand: string | null; model: string | null; description: string | null; category: string | null;
  color: string | null; size: string | null; currency: string | null;
  /** a clearly labeled list price (an offer's list_price). Not a marketplace price. */
  listPriceCents: number | null;
  /** lowest and highest prices the database has seen at marketplaces. Never used as a retail price. */
  lowestCents: number | null; highestCents: number | null;
  /** the first https picture address, for a small reference thumbnail only */
  image: string | null;
};

export type RateInfo = { limit: number | null; remaining: number | null; resetAt: Date | null };
export type ProviderResult =
  | { status: "found"; product: OnlineProduct; rate: RateInfo }
  | { status: "not_found"; rate: RateInfo }                         // the database answered: it doesn't know this barcode
  | { status: "limited"; retryAt: Date | null; rate: RateInfo }     // 429
  | { status: "failed"; message: string; rate: RateInfo };          // no answer, timeout, odd answer: never cached

/** The swap point for another provider later. */
export interface BarcodeProvider {
  name: string;
  /** calls allowed per day when the provider doesn't say (free plan), or null to rely on its headers */
  dailyLimit: number | null;
  lookup(upc: string, signal: AbortSignal): Promise<ProviderResult>;
}

export const FREE_DAILY_LIMIT = 100;
export const MISS_DAYS = 30;
const TIMEOUT_MS = 5_000;
const FREE_URL = "https://api.upcitemdb.com/prod/trial/lookup";
const PAID_URL = "https://api.upcitemdb.com/prod/v1/lookup";

export const lookupsOff = () => (process.env.BARCODE_LOOKUP ?? "").trim().toLowerCase() === "off";

// ---------- UPCitemdb ----------

const Str = z.unknown().transform((v) => (typeof v === "string" && v.trim() ? v.trim() : null));
const Price = z.unknown().transform((v) => {
  if (typeof v !== "number" && typeof v !== "string") return null;
  const c = parseCents(typeof v === "number" ? v.toFixed(2) : v);
  return c !== null && c > 0 ? c : null;
});
const Offer = z.object({ list_price: Price.optional(), currency: Str.optional() });
const Item = z.object({
  title: Str.optional(), description: Str.optional(), brand: Str.optional(), model: Str.optional(), color: Str.optional(),
  size: Str.optional(), category: Str.optional(), currency: Str.optional(),
  lowest_recorded_price: Price.optional(), highest_recorded_price: Price.optional(),
  images: z.array(z.unknown()).optional().catch(undefined),
  offers: z.array(z.unknown()).optional().catch(undefined),
});
const Answer = z.object({ code: z.string(), total: z.number().optional(), items: z.array(z.unknown()).optional() });

function num(h: string | null): number | null { if (h == null || h.trim() === "") return null; const n = Number(h); return Number.isFinite(n) && n >= 0 ? n : null; }
/** Reset and Retry-After: epoch seconds, epoch milliseconds, seconds from now, or an HTTP date. */
function when(h: string | null, now = Date.now()): Date | null {
  if (h == null || h.trim() === "") return null;
  const n = Number(h);
  if (Number.isFinite(n) && n >= 0) return new Date(n > 1e12 ? n : n > 1e9 ? n * 1000 : now + n * 1000);
  const d = Date.parse(h);
  return Number.isFinite(d) ? new Date(d) : null;
}
const rateOf = (res: Response): RateInfo => ({ limit: num(res.headers.get("x-ratelimit-limit")), remaining: num(res.headers.get("x-ratelimit-remaining")), resetAt: when(res.headers.get("x-ratelimit-reset")) });
const NO_RATE: RateInfo = { limit: null, remaining: null, resetAt: null };

/** Turn one UPCitemdb item into this app's shape, or null when it has nothing usable. */
export function normalizeUpcItem(raw: unknown): OnlineProduct | null {
  const p = Item.safeParse(raw);
  if (!p.success) return null;
  const it = p.data;
  const offers = (it.offers ?? []).map((o) => Offer.safeParse(o)).filter((o) => o.success).map((o) => o.data);
  const usd = (c: string | null | undefined) => !c || c.toUpperCase() === "USD";
  const listed = offers.find((o) => o.list_price != null && usd(o.currency ?? it.currency));
  const image = (it.images ?? []).find((u): u is string => typeof u === "string" && /^https:\/\/[^\s"'<>]+$/i.test(u.trim()))?.trim() ?? null;
  const out: OnlineProduct = {
    title: it.title ?? null, brand: it.brand ?? null, model: it.model ?? null, description: it.description ?? null, category: it.category ?? null,
    color: it.color ?? null, size: it.size ?? null, currency: it.currency ?? null,
    listPriceCents: listed?.list_price ?? null,
    lowestCents: usd(it.currency) ? it.lowest_recorded_price ?? null : null, highestCents: usd(it.currency) ? it.highest_recorded_price ?? null : null,
    image,
  };
  return out.title ? out : null;
}

export function upcItemDb(): BarcodeProvider {
  const key = (process.env.UPCITEMDB_KEY ?? "").trim();
  return {
    name: "upcitemdb",
    dailyLimit: key ? null : FREE_DAILY_LIMIT,
    async lookup(upc, signal) {
      let res: Response;
      try {
        res = await fetch(`${key ? PAID_URL : FREE_URL}?upc=${encodeURIComponent(upc)}`, {
          method: "GET", signal, cache: "no-store",
          headers: { accept: "application/json", ...(key ? { user_key: key, key_type: "3scale" } : {}) },
        });
      } catch (e) {
        return { status: "failed", message: (e as Error)?.name === "AbortError" ? "timeout" : "network", rate: NO_RATE };
      }
      const rate = rateOf(res);
      if (res.status === 429) return { status: "limited", retryAt: when(res.headers.get("retry-after")) ?? rate.resetAt, rate };
      // an invalid or unknown barcode: the database answered, and asking again won't change it
      if (res.status === 400 || res.status === 404) return { status: "not_found", rate };
      if (!res.ok) return { status: "failed", message: `http ${res.status}`, rate };
      let body: unknown;
      try { body = await res.json(); } catch { return { status: "failed", message: "not json", rate }; }
      const a = Answer.safeParse(body);
      if (!a.success || a.data.code !== "OK") return { status: "failed", message: "unexpected answer", rate };
      const product = (a.data.items ?? []).map(normalizeUpcItem).find((x): x is OnlineProduct => !!x);
      return product ? { status: "found", product, rate } : { status: "not_found", rate };
    },
  };
}

// ---------- the lookup ----------

export type OnlineLookup =
  | { state: "own"; productId: string }                     // already in her catalog: nothing was looked up
  | { state: "found"; product: OnlineProduct; cached: boolean }
  | { state: "not_found"; cached: boolean }                 // the database doesn't know it
  | { state: "failed" }                                     // couldn't check just now (timeout, odd answer, no connection)
  | { state: "used_up" }                                    // today's allowance is gone
  | { state: "off" };                                       // BARCODE_LOOKUP=off

type AsMe = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
export type LookupOptions = { provider?: BarcodeProvider; timeoutMs?: number };

/**
 * Her own catalog first, then the cache, then (if today's allowance allows) one live call.
 * `asMe` runs a short query as the signed-in person (row level security applies). No user transaction is held
 * open while the outside service is being asked. Never throws.
 */
export async function lookupOnline(asMe: AsMe, rawUpc: string, opts: LookupOptions = {}): Promise<OnlineLookup> {
  const upc = String(rawUpc ?? "").replace(/\s+/g, "");
  if (!/^\d{6,14}$/.test(upc)) return { state: "not_found", cached: false };
  const provider = opts.provider ?? upcItemDb();
  let local: { own: string | null; cached: { found: boolean; payload: OnlineProduct | null; fresh: boolean } | null };
  try {
    local = await asMe(async (tx) => {
      const own = await findProductByUpc(tx, upc);
      if (own) return { own: own.id, cached: null };
      const c = (await tx<{ found: boolean; payload: OnlineProduct | null; fresh: boolean }[]>`
        select found, payload, fetched_at > now() - make_interval(days => ${MISS_DAYS}) as fresh from barcode_lookups where upc = ${upc}`)[0];
      return { own: null, cached: c ?? null };
    });
  } catch { return { state: "failed" }; }
  if (local.own) return { state: "own", productId: local.own };
  if (lookupsOff()) return { state: "off" };
  const c = local.cached;
  if (c?.found && c.payload) return { state: "found", product: c.payload, cached: true };
  if (c && !c.found && c.fresh) return { state: "not_found", cached: true };

  try {
    // reserve one call for today, atomically, unless the allowance is gone or the provider asked us to wait
    const reserved = await asService((tx) => tx`
      insert into barcode_lookup_usage as u (day, provider, calls) values ((now() at time zone 'utc')::date, ${provider.name}, 1)
      on conflict (day, provider) do update set calls = u.calls + 1, updated_at = now()
        where (u.blocked_until is null or u.blocked_until <= now())
          and u.calls < coalesce(${provider.dailyLimit}::int, 2147483647)
      returning calls`);
    if (!reserved.length) return { state: "used_up" };
  } catch { return { state: "failed" }; }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? TIMEOUT_MS);
  let r: ProviderResult;
  try { r = await provider.lookup(upc, ctl.signal); }
  catch { r = { status: "failed", message: "provider threw", rate: NO_RATE }; }
  finally { clearTimeout(timer); }

  try {
    await asService(async (tx) => {
      const { limit, remaining, resetAt } = r.rate;
      const nextMidnight = tx`date_trunc('day', now() at time zone 'utc') at time zone 'utc' + interval '1 day'`;
      const blockAt = r.status === "limited" ? (r.retryAt ?? resetAt) : remaining === 0 ? resetAt : null;
      const block = r.status === "limited" || remaining === 0;
      await tx`update barcode_lookup_usage set
          rate_limit = coalesce(${limit}::int, rate_limit), rate_remaining = coalesce(${remaining}::int, rate_remaining),
          blocked_until = ${block ? (blockAt ? tx`greatest(${blockAt}::timestamptz, now() + interval '1 minute')` : nextMidnight) : tx`blocked_until`},
          updated_at = now()
        where day = (now() at time zone 'utc')::date and provider = ${provider.name}`;
      if (r.status === "found" || r.status === "not_found") {
        const payload = r.status === "found" ? r.product : null;
        await tx`insert into barcode_lookups (upc, provider, found, payload, fetched_at)
          values (${upc}, ${provider.name}, ${r.status === "found"}, ${payload ? tx.json(payload) : null}, now())
          on conflict (upc) do update set provider = excluded.provider, found = excluded.found, payload = excluded.payload, fetched_at = now()`;
      }
    });
  } catch { /* bookkeeping only; the answer still goes back to her */ }

  if (r.status === "found") return { state: "found", product: r.product, cached: false };
  if (r.status === "not_found") return { state: "not_found", cached: false };
  if (r.status === "limited") return { state: "used_up" };
  return { state: "failed" };
}

// ---------- turning it into a prefill ----------

export type OnlinePrefill = {
  name: string | null; brand: string | null; model: string | null; description: string | null;
  /** only when it matches one of her categories, spelled her way */
  category: string | null;
  /** the database's own category text, shown as a hint when it didn't match */
  categoryHint: string | null;
  /** from a clearly labeled list price only */
  retailCents: number | null;
  /** marketplace prices seen, shown as a hint at most */
  seenLowCents: number | null; seenHighCents: number | null;
  size: string | null; color: string | null;
  image: string | null;
};

const clip = (s: string | null, n: number) => (s ? s.slice(0, n).trim() || null : null);
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const singular = (s: string) => { const w = words(s); return w.replace(/(ses|xes|ches|shes)$/, (m) => m.slice(0, -2)).replace(/([^s])s$/, "$1"); };

/** "Levi's Levi's 501 Jeans" with brand "Levi's" becomes "501 Jeans". Keeps the title when that would leave nothing. */
export function stripBrand(title: string, brand: string | null): string {
  const t = title.trim();
  if (!brand) return t;
  const b = brand.trim();
  let out = t;
  for (let i = 0; i < 3; i++) {
    if (out.toLowerCase().startsWith(b.toLowerCase())) {
      const rest = out.slice(b.length);
      if (rest === "" || /^[\s\-–—:,|/]/.test(rest)) { out = rest.replace(/^[\s\-–—:,|/]+/, ""); continue; }
    }
    break;
  }
  return out || t;
}

/** The most specific part of "Apparel & Accessories > Clothing > Dresses" that is one of her categories, or null. */
export function matchCategory(raw: string | null, categories: string[]): string | null {
  if (!raw) return null;
  const parts = raw.split(/>|\//).map((s) => s.trim()).filter(Boolean).reverse();
  for (const part of [...parts, raw]) {
    const hit = categories.find((c) => words(c) === words(part) || singular(c) === singular(part));
    if (hit) return hit;
  }
  return null;
}

export function toPrefill(p: OnlineProduct, categories: string[]): OnlinePrefill {
  const category = matchCategory(p.category, categories);
  return {
    name: clip(p.title ? stripBrand(p.title, p.brand) : null, 200), brand: clip(p.brand, 120), model: clip(p.model, 120),
    description: clip(p.description, 4000), category, categoryHint: category ? null : clip(p.category, 200),
    retailCents: p.listPriceCents ?? null, seenLowCents: p.lowestCents ?? null, seenHighCents: p.highestCents ?? null,
    size: clip(p.size, 40), color: clip(p.color, 60), image: p.image ?? null,
  };
}
