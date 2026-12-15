// Client for Whatnot's official Seller API (REST v2).
//
// IMPORTANT, read before trusting any of this:
// Every function here was written from Whatnot's published documentation and OpenAPI description
// (https://developers.whatnot.com/api-reference/openapi.json, version 2.0.0, read 2026-12-15).
// NONE of it has been run against Whatnot: there was no API token in the environment where it was built.
// Only the pure request builders and response mappers are unit tested, against the example payloads in Whatnot's docs.
//
// Rules this file keeps:
// - The token comes only from the server environment (WHATNOT_API_TOKEN). It is never stored in the database,
//   never returned from a function, and never sent to the browser.
// - Anything that changes data on Whatnot needs BOTH WHATNOT_LIVE_SYNC=enabled AND an explicit confirm from the owner per call.
// - Only endpoints that appear in the official documentation exist here.
import "server-only";
import { env } from "@/lib/env";
import type { Tx } from "@/lib/db";

export const WHATNOT_API_BASE = "https://api.whatnot.com/seller-api/rest/v2";
export const WHATNOT_DOCS = { home: "https://developers.whatnot.com/", reference: "https://developers.whatnot.com/api-reference", openapi: "https://developers.whatnot.com/api-reference/openapi.json", readOn: "2026-12-15", apiVersion: "2.0.0" };

// ---------- what the API covers, from the documentation ----------

export type SupportLevel = "supported" | "partly" | "not_supported" | "unknown";
export const API_SUPPORT: { area: string; level: SupportLevel; detail: string }[] = [
  { area: "Products", level: "supported", detail: "Create, read, update and delete products (POST/GET/PATCH/DELETE /products). Whatnot can refuse with \"seller not approved\" or \"product creation isn't enabled for this account\"." },
  { area: "Sizes and colors", level: "supported", detail: "A product has up to 3 options (such as Size, Color); Whatnot makes one variant per combination. Variants can be read and updated, not created one by one." },
  { area: "Item numbers (SKUs)", level: "supported", detail: "Each variant has a SKU and an external id that can be set (PATCH /products/{id}/variants). Orders report the SKU that sold." },
  { area: "Quantities", level: "supported", detail: "Set or adjust the available quantity of up to 10 variants per request (POST /inventory/set, /inventory/adjust)." },
  { area: "Buy It Now listings", level: "supported", detail: "Set a product's sale format to buy it now and publish it to the profile shop or hold it for live shows (POST /merchandising/products/{id})." },
  { area: "Auctions", level: "supported", detail: "Set a product's sale format to auction and add it to a show. The variant price is the starting bid. Auctions only sell inside shows." },
  { area: "Draft listings", level: "partly", detail: "There is no separate draft listing. A new product stays a draft until the first merchandising call publishes it." },
  { area: "Live shows", level: "partly", detail: "Read scheduled, live and past shows and their results, and add or remove products from a show. Shows cannot be created or scheduled through the API." },
  { area: "Orders", level: "supported", detail: "Read orders and their items; cancel an order that hasn't shipped. Buyer names need extra approval from Whatnot." },
  { area: "Shipments", level: "supported", detail: "Read shipments, request a shipping label, add a tracking code. Not built in Resale Studio yet." },
  { area: "Sales reporting", level: "supported", detail: "Request a Financial report or analytics report and download it as a spreadsheet (POST /reports); read one show's analytics." },
  { area: "Marketplace fees", level: "partly", detail: "Fees are not on orders. They appear only in the Financial report spreadsheet (commission and processing fee per order line)." },
  { area: "Payouts", level: "not_supported", detail: "Nothing about payouts or bank transfers is documented in the API." },
];

// ---------- results ----------

export type ApiFailure = {
  ok: false;
  reason: "not_connected" | "live_sync_off" | "not_confirmed" | "unauthorized" | "forbidden" | "not_found" | "invalid" | "rate_limited" | "server_error" | "network" | "unexpected";
  status?: number; type?: string; detail?: string; retryAfterSeconds?: number; requiredScopes?: string[];
};
export type ApiResult<T> = { ok: true; data: T } | ApiFailure;
export type Page<T> = { data: T[]; nextCursor: string | null };

// ---------- documented shapes (as Whatnot sends them) ----------

export type WnMoney = { amount: string; currency: string };
export type WnUser = { id: string; username: string; display_name: string | null; seller_currency: string; country_code: string | null; can_go_live: boolean };
export type WnProduct = {
  id?: string | null; title: string; description?: string | null; external_id?: string | null; url?: string | null;
  category?: { id: string; name?: string | null } | null; options?: { id?: string | null; name: string; values: string[] }[];
  media?: { id?: string | null; url: string; alt?: string | null }[]; cost_per_item?: WnMoney | null; created_at?: string | null; updated_at?: string | null;
};
export type WnVariant = {
  id: string; product_id: string; sku: string | null; external_id: string | null; price: WnMoney | null;
  selected_options: { id: string; name: string; value_id: string; value: string }[]; inventory: { available_quantity: number };
};
export type WnOrder = {
  id: string; url: string | null; status: "pending" | "pending_fulfillment" | "completed" | "cancelled" | "failed"; failure_reason?: string | null;
  show_id: string | null; transaction_type: "buy_it_now" | "auction" | "giveaway" | "other" | null;
  buyer: { id: string; username: string; display_name: string | null } | null;
  amounts: { subtotal: WnMoney; shipping: WnMoney; tax: WnMoney; total: WnMoney; applied_discount?: unknown };
  created_at: string | null; updated_at: string | null; cancelled_at?: string | null;
};
export type WnOrderItem = {
  id: string; order_id: string; product_id: string | null; variant_id: string | null; product_external_id: string | null; variant_external_id: string | null;
  purchased_item: { title: string; description: string | null; sku: string | null } | null; quantity: number; unit_price: WnMoney; price_includes_tax: boolean | null; shipment_id: string | null;
};
export type WnShow = { id: string; title: string; url: string; description: string | null; status: "scheduled" | "live" | "stopped" | "ended" | "cancelled"; visibility: string; scheduled_start_at: string | null; ended_at: string | null };
export type WnReport = { id: string; report_type: string; status: "pending" | "in_progress" | "completed" | "failed" | "cancelled"; report_url: string | null; created_at: string; updated_at: string };
export type WnInventoryResult = { variant_id: string; idempotency_key: string; status: "applied" | "already_applied" | "variant_not_found" | "inventory_level_not_found" | "inventory_not_supported" | "not_editable"; previous_quantity: number | null; new_quantity: number | null; warnings: string[] };

// ---------- pure helpers (unit tested) ----------

/** "42", "42.5", "5.99" -> cents. Whatnot sends decimal strings in major units. Anything unreadable is null, never 0. */
export function moneyToCents(m: WnMoney | null | undefined): number | null {
  if (!m || typeof m.amount !== "string") return null;
  const mm = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(m.amount.trim());
  if (!mm) return null;
  const cents = Number(mm[2]) * 100 + Number(((mm[3] ?? "") + "00").slice(0, 2));
  return mm[1] ? -cents : cents;
}
export function centsToMoney(cents: number, currency = "USD"): WnMoney {
  const abs = Math.abs(cents);
  const frac = abs % 100;
  return { amount: `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}${frac ? `.${String(frac).padStart(2, "0").replace(/0$/, "")}` : ""}`, currency };
}

export type BuiltRequest = { url: string; init: { method: string; headers: Record<string, string>; body?: string } };
/** Build one request exactly as the docs describe: Bearer token, JSON body, query string for paging. */
export function buildRequest(token: string, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, o: { query?: Record<string, string | number | boolean | null | undefined>; body?: unknown } = {}): BuiltRequest {
  const qs = Object.entries(o.query ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const init: BuiltRequest["init"] = { method, headers };
  if (o.body !== undefined) { headers["Content-Type"] = "application/json"; init.body = JSON.stringify(o.body); }
  return { url: `${WHATNOT_API_BASE}${path}${qs ? `?${qs}` : ""}`, init };
}
/** Paging as documented: limit 1 to 50 (default 10), cursor from the previous page, reverse true = newest first. */
export function pageQuery(p: { limit?: number; cursor?: string | null; reverse?: boolean } = {}) {
  return { limit: p.limit === undefined ? undefined : Math.min(50, Math.max(1, Math.trunc(p.limit))), cursor: p.cursor ?? undefined, reverse: p.reverse };
}
/** Turn a non-2xx answer into a failure. Bodies follow RFC 9457 ({type,title,status,detail}) except 422 validation errors ({detail:[{loc,msg,type}]}). */
export function mapFailure(status: number, body: unknown, retryAfter?: string | null): ApiFailure {
  const b = (body && typeof body === "object" ? body : {}) as { type?: unknown; detail?: unknown; title?: unknown };
  const detail = typeof b.detail === "string" ? b.detail
    : Array.isArray(b.detail) ? b.detail.map((d: { loc?: unknown[]; msg?: string }) => `${(d.loc ?? []).join(".")}: ${d.msg ?? ""}`).join("; ")
    : typeof b.title === "string" ? b.title : undefined;
  const type = typeof b.type === "string" ? b.type : undefined;
  const reason: ApiFailure["reason"] = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 404 ? "not_found" : status === 422 || status === 409 || status === 400 ? "invalid"
    : status === 429 ? "rate_limited" : status >= 500 ? "server_error" : "unexpected";
  const f: ApiFailure = { ok: false, reason, status, type, detail };
  const rs = (b as { required_scopes?: unknown }).required_scopes;
  if (Array.isArray(rs)) f.requiredScopes = rs.filter((x): x is string => typeof x === "string");
  if (status === 429 && retryAfter && /^\d+$/.test(retryAfter)) f.retryAfterSeconds = Number(retryAfter);
  return f;
}
export function mapPage<T>(body: unknown): Page<T> {
  const b = (body ?? {}) as { data?: T[]; next_cursor?: string | null };
  return { data: Array.isArray(b.data) ? b.data : [], nextCursor: b.next_cursor ?? null };
}

/** An order and its items in the shape the rest of this app uses. Money is integer cents; unknown stays null. */
export type MappedOrder = {
  externalOrderId: string; status: WnOrder["status"]; showExternalId: string | null; saleType: WnOrder["transaction_type"]; buyer: string | null; orderedAt: string | null;
  subtotalCents: number | null; shippingChargedCents: number | null; taxCents: number | null; totalCents: number | null; url: string | null;
};
export function mapOrder(o: WnOrder): MappedOrder {
  return {
    externalOrderId: o.id, status: o.status, showExternalId: o.show_id, saleType: o.transaction_type, buyer: o.buyer?.username ?? null, orderedAt: o.created_at,
    subtotalCents: moneyToCents(o.amounts?.subtotal), shippingChargedCents: moneyToCents(o.amounts?.shipping), taxCents: moneyToCents(o.amounts?.tax), totalCents: moneyToCents(o.amounts?.total), url: o.url,
  };
}
export type MappedOrderItem = { externalItemId: string; externalOrderId: string; sku: string | null; title: string | null; quantity: number; unitPriceCents: number | null; productExternalId: string | null; variantExternalId: string | null };
export function mapOrderItem(i: WnOrderItem): MappedOrderItem {
  return { externalItemId: i.id, externalOrderId: i.order_id, sku: i.purchased_item?.sku ?? null, title: i.purchased_item?.title ?? null, quantity: i.quantity, unitPriceCents: moneyToCents(i.unit_price), productExternalId: i.product_external_id, variantExternalId: i.variant_external_id };
}

// request bodies for the write calls
export function buildCreateProduct(a: { title: string; description?: string | null; externalId?: string | null; categoryId: string; options?: { name: string; values: string[] }[]; dimensionProfileId: string }) {
  if (a.title.length > 850) throw new Error("Whatnot allows at most 850 characters in a title.");
  if ((a.options?.length ?? 0) > 3) throw new Error("Whatnot allows at most 3 options per product.");
  return { title: a.title, description: a.description ?? null, external_id: a.externalId ?? null, category: { id: a.categoryId }, options: a.options ?? [], dimension_profile: { id: a.dimensionProfileId } };
}
export function buildVariantPatch(variants: { id: string; sku?: string | null; externalId?: string | null; priceCents?: number | null; currency?: string }[]) {
  if (variants.length < 1 || variants.length > 10) throw new Error("Whatnot accepts 1 to 10 variants per request.");
  return {
    variants: variants.map((v) => ({ id: v.id, ...(v.sku !== undefined ? { sku: v.sku } : {}), ...(v.externalId !== undefined ? { external_id: v.externalId } : {}),
      ...(v.priceCents !== undefined && v.priceCents !== null ? { price: centsToMoney(v.priceCents, v.currency ?? "USD") } : {}) })),
    allow_partial_updates: false,
  };
}
export function buildSetInventory(items: { variantId: string; quantity: number; idempotencyKey: string }[]) {
  if (items.length < 1 || items.length > 10) throw new Error("Whatnot accepts 1 to 10 variants per request.");
  for (const i of items) if (!Number.isInteger(i.quantity) || i.quantity < 0) throw new Error("Quantity must be a whole number, zero or more.");
  return { items: items.map((i) => ({ variant_id: i.variantId, quantity: i.quantity, idempotency_key: i.idempotencyKey })) };
}
export function buildMerchandise(a: { saleType?: "buy_it_now" | "auction"; reserveForLive?: boolean; shows?: { strategy: "ADD" | "REMOVE" | "REPLACE"; showIds: string[] } }) {
  if (a.saleType === "auction" && a.reserveForLive === false) throw new Error("Auctions are always held for live shows.");
  return { ...(a.saleType ? { transaction_type: a.saleType } : {}), ...(a.reserveForLive !== undefined ? { reserve_for_live: a.reserveForLive } : {}), ...(a.shows ? { shows: { strategy: a.shows.strategy, show_ids: a.shows.showIds } } : {}) };
}
export function buildFinancialReport(a: { start?: Date | null; end?: Date | null }) {
  return { report_parameters: { report_type: "seller_financial_report", ...(a.start ? { start_date: a.start.toISOString() } : {}), ...(a.end ? { end_date: a.end.toISOString() } : {}) } };
}

// ---------- transport (written from documentation, not yet run against Whatnot) ----------
//
// Throttling and retries follow developers.whatnot.com/getting-started/rate-limits (read 2026-12-15): 10 requests per
// second per seller per app; respect Retry-After on 429; slow down when RateLimit-Remaining nears zero; when 429s keep
// coming, back off exponentially with jitter (1s, 2s, 4s, 8s). Paging: limit 1 to 50, cursor, next_cursor.
// The unit tests run this against a local fake server built from the documentation. That proves only that the client
// matches the documentation, not that Whatnot behaves this way.

export type Transport = {
  token: string; baseUrl?: string;
  fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number; random?: () => number;
  /** time between request starts; 100 ms = the documented 10 per second */ minIntervalMs?: number;
  maxRetries?: number; timeoutMs?: number;
};
type Query = Record<string, string | number | boolean | null | undefined>;
export const RATE_LIMIT_PER_SECOND = 10;
/** The documented backoff: 1s, 2s, 4s, 8s (capped), each with jitter between 50% and 100%. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(8000, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.5 + random() * 0.5));
}

export function createClient(t: Transport) {
  const base = (t.baseUrl ?? WHATNOT_API_BASE).replace(/\/$/, "");
  const doFetch = t.fetch ?? fetch;
  const sleep = t.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = t.now ?? (() => Date.now());
  const random = t.random ?? Math.random;
  const gap = t.minIntervalMs ?? Math.ceil(1000 / RATE_LIMIT_PER_SECOND);
  const maxRetries = t.maxRetries ?? 4;
  let nextAt = 0;
  const log: { method: string; url: string; status: number | null; waitedMs: number }[] = [];

  async function call<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, o: { query?: Query; body?: unknown } = {}): Promise<ApiResult<T>> {
    if (!t.token) return { ok: false, reason: "not_connected" };
    const req = buildRequest(t.token, method, path, o);
    const url = req.url.replace(WHATNOT_API_BASE, base);
    for (let attempt = 0; ; attempt++) {
      const wait = Math.max(0, nextAt - now());
      if (wait) await sleep(wait);
      nextAt = Math.max(now(), nextAt) + gap;
      let res: Response;
      try { res = await doFetch(url, { ...req.init, cache: "no-store", signal: AbortSignal.timeout(t.timeoutMs ?? 20000) }); }
      catch (e) {
        log.push({ method, url, status: null, waitedMs: wait });
        if (method === "GET" && attempt < maxRetries) { await sleep(backoffMs(attempt, random)); continue; }
        return { ok: false, reason: "network", detail: e instanceof Error ? e.message : "Couldn't reach Whatnot." };
      }
      log.push({ method, url, status: res.status, waitedMs: wait });
      // slow down before being refused: the remaining count is only a hint, so stop at zero and wait for the reset
      const remaining = res.headers.get("ratelimit-remaining"), reset = res.headers.get("ratelimit-reset");
      if (remaining !== null && /^\d+$/.test(remaining.trim()) && Number(remaining) <= 0 && reset && /^\d+$/.test(reset.trim())) nextAt = Math.max(nextAt, now() + Number(reset) * 1000);
      let body: unknown = null;
      try { const text = await res.text(); body = text ? JSON.parse(text) : null; } catch { body = null; }
      if (res.ok) return { ok: true, data: body as T };
      const f = mapFailure(res.status, body, res.headers.get("retry-after"));
      const retryable = res.status === 429 || (method === "GET" && (res.status === 503 || res.status === 502 || res.status === 504));
      if (retryable && attempt < maxRetries) {
        await sleep(Math.max((f.retryAfterSeconds ?? 0) * 1000, backoffMs(attempt, random)));
        continue;
      }
      return f;
    }
  }
  const page = async <T,>(r: Promise<ApiResult<unknown>>): Promise<ApiResult<Page<T>>> => { const x = await r; return x.ok ? { ok: true, data: mapPage<T>(x.data) } : x; };
  /** Every page of a list, oldest first, following next_cursor. Stops at maxPages and says so (truncated). */
  async function listAll<T>(path: string, o: { query?: Query; maxPages?: number; limit?: number; reverse?: boolean } = {}): Promise<ApiResult<{ items: T[]; truncated: boolean; pages: number }>> {
    const items: T[] = [];
    let cursor: string | null = null, pages = 0;
    const max = o.maxPages ?? 20;
    for (;;) {
      const r: ApiResult<Page<T>> = await page<T>(call("GET", path, { query: { ...(o.query ?? {}), ...pageQuery({ limit: o.limit ?? 50, cursor, reverse: o.reverse }) } }));
      if (!r.ok) return r;
      items.push(...r.data.data); pages++;
      cursor = r.data.nextCursor;
      if (!cursor) return { ok: true, data: { items, truncated: false, pages } };
      if (pages >= max) return { ok: true, data: { items, truncated: true, pages } };
    }
  }
  return { call, page, listAll, log };
}
export type Client = ReturnType<typeof createClient>;

export function connectionState(): "not_connected" | "token_present" { return env.whatnotToken ? "token_present" : "not_connected"; }
export function liveSyncEnabled(): boolean { return !!env.whatnotToken && env.whatnotLive; }
let shared: Client | null = null, sharedToken = "";
/** The client for this server, from WHATNOT_API_TOKEN. The token never leaves the server. */
export function defaultClient(): Client {
  if (!shared || sharedToken !== env.whatnotToken) { shared = createClient({ token: env.whatnotToken }); sharedToken = env.whatnotToken; }
  return shared;
}
const call = <T,>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, o: { query?: Query; body?: unknown } = {}) => defaultClient().call<T>(method, path, o);
const page = <T,>(r: Promise<ApiResult<unknown>>) => defaultClient().page<T>(r);

/** Guard for anything that changes data on Whatnot. */
function writeBlocked(confirm: boolean): ApiFailure | null {
  if (!env.whatnotToken) return { ok: false, reason: "not_connected" };
  if (!env.whatnotLive) return { ok: false, reason: "live_sync_off", detail: "Sending changes to Whatnot is turned off (WHATNOT_LIVE_SYNC is not \"enabled\")." };
  if (confirm !== true) return { ok: false, reason: "not_confirmed", detail: "This change needs the owner's approval." };
  return null;
}

// reads. All: written from documentation, not yet run against Whatnot.
export const getMe = () => call<WnUser>("GET", "/users/me");
export const listProducts = (p?: { limit?: number; cursor?: string | null; reverse?: boolean }) => page<WnProduct>(call("GET", "/products", { query: pageQuery(p) }));
export const getProduct = (productId: string) => call<WnProduct>("GET", `/products/${encodeURIComponent(productId)}`);
export const listVariants = (productId: string, p?: { limit?: number; cursor?: string | null }) => page<WnVariant>(call("GET", `/products/${encodeURIComponent(productId)}/variants`, { query: pageQuery(p) }));
export const listOrders = (p?: { limit?: number; cursor?: string | null; reverse?: boolean }) => page<WnOrder>(call("GET", "/orders", { query: pageQuery(p) }));
export const getOrder = (orderId: string) => call<WnOrder>("GET", `/orders/${encodeURIComponent(orderId)}`);
export const listOrderItems = (orderId: string, p?: { limit?: number; cursor?: string | null }) => page<WnOrderItem>(call("GET", `/orders/${encodeURIComponent(orderId)}/items`, { query: pageQuery(p) }));
export const listShows = (p?: { status?: WnShow["status"]; limit?: number; cursor?: string | null; reverse?: boolean }) => page<WnShow>(call("GET", "/shows", { query: { status: p?.status, ...pageQuery(p) } }));
export const getShow = (showId: string) => call<WnShow>("GET", `/shows/${encodeURIComponent(showId)}`);
export const getShowAnalytics = (showId: string) => call<Record<string, unknown>>("GET", `/analytics/shows/${encodeURIComponent(showId)}`);
export const listReports = (p?: { limit?: number; cursor?: string | null }) => page<WnReport>(call("GET", "/reports", { query: pageQuery(p) }));
export const getReport = (reportId: string) => call<WnReport>("GET", `/reports/${encodeURIComponent(reportId)}`);

// writes. All: written from documentation, not yet run against Whatnot. Each needs live sync on AND confirm === true.
export async function createProduct(a: Parameters<typeof buildCreateProduct>[0], confirm: boolean) { return writeBlocked(confirm) ?? call<WnProduct>("POST", "/products", { body: buildCreateProduct(a) }); }
export async function updateVariants(productId: string, v: Parameters<typeof buildVariantPatch>[0], confirm: boolean) { return writeBlocked(confirm) ?? call<{ variants: WnVariant[] }>("PATCH", `/products/${encodeURIComponent(productId)}/variants`, { body: buildVariantPatch(v) }); }
export async function setInventory(items: Parameters<typeof buildSetInventory>[0], confirm: boolean) { return writeBlocked(confirm) ?? call<{ results: WnInventoryResult[] }>("POST", "/inventory/set", { body: buildSetInventory(items) }); }
export async function merchandiseProduct(productId: string, a: Parameters<typeof buildMerchandise>[0], confirm: boolean) { return writeBlocked(confirm) ?? call<Record<string, unknown>>("POST", `/merchandising/products/${encodeURIComponent(productId)}`, { body: buildMerchandise(a) }); }
/** Asks Whatnot to prepare a Financial report spreadsheet. It creates a report run on Whatnot's side, so it is treated as a change. */
export async function requestFinancialReport(a: { start?: Date | null; end?: Date | null }, confirm: boolean) { return writeBlocked(confirm) ?? call<WnReport>("POST", "/reports", { body: buildFinancialReport(a) }); }

/**
 * The harmless check behind the "Test connection" button: who is this token for, and can it read the first page of products.
 * Reads only. Written from documentation, not yet run against Whatnot.
 */
export async function testConnection(): Promise<ApiResult<{ username: string; canGoLive: boolean; productsOnFirstPage: number | null; productsNote: string | null }>> {
  const me = await getMe();
  if (!me.ok) return me;
  const products = await listProducts({ limit: 1 });
  return { ok: true, data: { username: me.data.username, canGoLive: !!me.data.can_go_live, productsOnFirstPage: products.ok ? products.data.data.length : null,
    productsNote: products.ok ? null : `Couldn't read products: ${explainFailure(products)}` } };
}

/** Read-only pull of the newest orders with their items, for review on screen. Nothing is saved. Written from documentation, not yet run against Whatnot. */
export async function pullRecentOrders(limit = 10): Promise<ApiResult<{ order: MappedOrder; items: MappedOrderItem[] }[]>> {
  const orders = await listOrders({ limit });
  if (!orders.ok) return orders;
  const out: { order: MappedOrder; items: MappedOrderItem[] }[] = [];
  for (const o of orders.data.data) {
    const items = await listOrderItems(o.id, { limit: 50 });
    if (!items.ok) return items;
    out.push({ order: mapOrder(o), items: items.data.data.map(mapOrderItem) });
  }
  return { ok: true, data: out };
}

// ---------- pulling for the reconciliation pipeline (whatnot.ingestApiOrders / ingestApiShipments) ----------

/** Orders and their items, every page (up to maxPages), in the shape whatnot.ingestApiOrders takes. */
export async function pullOrders(client: Client, o: { maxPages?: number } = {}): Promise<ApiResult<{ orders: { order: MappedOrder; items: MappedOrderItem[] }[]; truncated: boolean }>> {
  const list = await client.listAll<WnOrder>("/orders", { maxPages: o.maxPages ?? 10, reverse: true });
  if (!list.ok) return list;
  const out: { order: MappedOrder; items: MappedOrderItem[] }[] = [];
  for (const ord of list.data.items) {
    const items = await client.listAll<WnOrderItem>(`/orders/${encodeURIComponent(ord.id)}/items`, { maxPages: 5 });
    if (!items.ok) return items;
    out.push({ order: mapOrder(ord), items: items.data.items.map(mapOrderItem) });
  }
  return { ok: true, data: { orders: out, truncated: list.data.truncated } };
}
export type WnShipment = { id: string; status: string; tracking?: { carrier?: string | null; tracking_code?: string | null } | null; seller_paid_shipping_cost?: WnMoney | null };
export type WnShipmentItem = { id: string; shipment_id: string; order_id: string | null; order_item_id: string | null };
/** Shipments with the orders they carry, in the shape whatnot.ingestApiShipments takes. */
export async function pullShipments(client: Client, o: { maxPages?: number } = {}): Promise<ApiResult<{ shipments: { id: string; status: string; carrier: string | null; trackingCode: string | null; sellerPaidCents: number | null; orderIds: string[] }[]; truncated: boolean }>> {
  const list = await client.listAll<WnShipment>("/shipments", { maxPages: o.maxPages ?? 10, reverse: true });
  if (!list.ok) return list;
  const out = [];
  for (const s of list.data.items) {
    const items = await client.listAll<WnShipmentItem>(`/shipments/${encodeURIComponent(s.id)}/items`, { maxPages: 5 });
    if (!items.ok) return items;
    out.push({ id: s.id, status: s.status, carrier: s.tracking?.carrier ?? null, trackingCode: s.tracking?.tracking_code ?? null, sellerPaidCents: moneyToCents(s.seller_paid_shipping_cost ?? null),
      orderIds: items.data.items.map((i) => i.order_id).filter((x): x is string => !!x) });
  }
  return { ok: true, data: { shipments: out, truncated: list.data.truncated } };
}

// ---------- pushing prepared listings (behind WHATNOT_LIVE_SYNC and an owner confirmation per batch) ----------

export type PushStep =
  | { kind: "set_quantity"; label: string; whatnotProductId: string; whatnotVariantId: string; remote: number | null; local: number }
  | { kind: "set_sku_price"; label: string; whatnotProductId: string; whatnotVariantId: string; sku: string; priceCents: number | null; remoteSku: string | null; remotePriceCents: number | null }
  | { kind: "create"; label: string; productId: string | null; itemId: string | null; title: string; sku: string; priceCents: number | null; quantity: number }
  | { kind: "blocked"; label: string; reason: string };
export type PushPlan = { steps: PushStep[]; hash: string; createdAt: string };

/** A short fingerprint of a plan: the owner confirms exactly this plan, and a changed plan needs a new confirmation. */
export function planHash(steps: PushStep[]): string {
  const s = JSON.stringify(steps);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h.toString(36);
}
/**
 * The dry run: for each prepared Whatnot listing, what would change on Whatnot. Linked variants are read from Whatnot
 * and compared with what is available here; listings that aren't on Whatnot yet would be created only with a Whatnot
 * category id and dimension profile id (the API has no way to look up categories, so that is her choice).
 */
export async function planPush(tx: Tx, client: Client, o: { categoryId?: string | null; dimensionProfileId?: string | null } = {}): Promise<ApiResult<PushPlan>> {
  const links = await tx<{ whatnot_product_id: string; whatnot_variant_id: string | null; product_id: string | null; variant_id: string | null; item_id: string | null; label: string; available: number; sku: string; price: number | null }[]>`
    select w.whatnot_product_id, w.whatnot_variant_id, w.product_id, w.variant_id, w.item_id,
           coalesce(i.display_name, a.display_name, 'Listing') as label,
           case when w.item_id is not null then (case when i.status in ('in_stock','listed','processing') then 1 else 0 end) else greatest(coalesce(a.available, 0), 0) end as available,
           coalesce(i.item_code, p.product_code) as sku, l.price_cents::int as price
    from whatnot_links w
    left join v_items i on i.id = w.item_id
    left join v_availability a on a.product_id = w.product_id and a.variant_id is not distinct from w.variant_id
    left join products p on p.id = w.product_id
    left join lateral (select price_cents from listings l join channels c on c.id = l.channel_id and c.key = 'whatnot' where (l.item_id = w.item_id or (l.product_id = w.product_id and l.variant_id is not distinct from w.variant_id)) and l.status in ('ready','active') order by l.updated_at desc limit 1) l on true`;
  const steps: PushStep[] = [];
  const remote = new Map<string, WnVariant[]>();
  for (const l of links) {
    if (!l.whatnot_variant_id) { steps.push({ kind: "blocked", label: l.label, reason: "Linked to a Whatnot product but not to one of its sizes or colors." }); continue; }
    if (!remote.has(l.whatnot_product_id)) {
      const v = await client.listAll<WnVariant>(`/products/${encodeURIComponent(l.whatnot_product_id)}/variants`, { maxPages: 5 });
      if (!v.ok) return v;
      remote.set(l.whatnot_product_id, v.data.items);
    }
    const rv = remote.get(l.whatnot_product_id)!.find((x) => x.id === l.whatnot_variant_id);
    if (!rv) { steps.push({ kind: "blocked", label: l.label, reason: "Whatnot no longer has this size or color." }); continue; }
    const rq = rv.inventory?.available_quantity ?? null;
    if (rq !== l.available) steps.push({ kind: "set_quantity", label: l.label, whatnotProductId: l.whatnot_product_id, whatnotVariantId: rv.id, remote: rq, local: l.available });
    const rp = moneyToCents(rv.price);
    if (rv.sku !== l.sku || (l.price !== null && rp !== l.price)) steps.push({ kind: "set_sku_price", label: l.label, whatnotProductId: l.whatnot_product_id, whatnotVariantId: rv.id, sku: l.sku, priceCents: l.price, remoteSku: rv.sku, remotePriceCents: rp });
  }
  // prepared Whatnot listings with nothing on Whatnot yet
  const fresh = await tx<{ product_id: string | null; item_id: string | null; title: string | null; sku: string; price: number | null; quantity: number }[]>`
    select l.product_id, l.item_id, l.title, coalesce(i.item_code, p.product_code, 'no-number') as sku, l.price_cents::int as price, greatest(l.quantity, 1) as quantity
    from listings l join channels c on c.id = l.channel_id and c.key = 'whatnot' left join items i on i.id = l.item_id left join products p on p.id = l.product_id
    where l.status = 'ready' and not exists (select 1 from whatnot_links w where w.item_id is not distinct from l.item_id and w.product_id is not distinct from l.product_id)`;
  for (const f of fresh) {
    const label = f.title ?? f.sku;
    if (!o.categoryId || !o.dimensionProfileId) { steps.push({ kind: "blocked", label, reason: "Needs your choice: the Whatnot category id and shipping dimension profile to create it with." }); continue; }
    steps.push({ kind: "create", label, productId: f.product_id, itemId: f.item_id, title: label, sku: f.sku, priceCents: f.price, quantity: f.quantity });
  }
  return { ok: true, data: { steps, hash: planHash(steps), createdAt: new Date().toISOString() } };
}

/** Send a confirmed plan. Refused unless WHATNOT_LIVE_SYNC is "enabled" and confirmHash is this plan's hash. */
export async function executePush(tx: Tx, client: Client, plan: PushPlan, o: { confirmHash: string | null; categoryId?: string | null; dimensionProfileId?: string | null; liveSync?: boolean }): Promise<ApiResult<{ applied: number; results: string[] }>> {
  if (!(o.liveSync ?? liveSyncEnabled())) return { ok: false, reason: "live_sync_off", detail: "Sending changes to Whatnot is turned off (WHATNOT_LIVE_SYNC is not \"enabled\")." };
  if (!o.confirmHash || o.confirmHash !== plan.hash || planHash(plan.steps) !== plan.hash) return { ok: false, reason: "not_confirmed", detail: "Approve this exact list of changes first." };
  const results: string[] = [];
  let applied = 0;
  const qty = plan.steps.filter((s): s is Extract<PushStep, { kind: "set_quantity" }> => s.kind === "set_quantity");
  for (let i = 0; i < qty.length; i += 10) {
    const chunk = qty.slice(i, i + 10);
    const r = await client.call<{ results: WnInventoryResult[] }>("POST", "/inventory/set", { body: buildSetInventory(chunk.map((s) => ({ variantId: s.whatnotVariantId, quantity: s.local, idempotencyKey: `rs-${plan.hash}-${s.whatnotVariantId}` }))) });
    if (!r.ok) return r;
    for (const x of r.data.results ?? []) { results.push(`${x.variant_id}: ${x.status}`); if (x.status === "applied" || x.status === "already_applied") applied++; }
  }
  const byProduct = new Map<string, Extract<PushStep, { kind: "set_sku_price" }>[]>();
  for (const s of plan.steps) if (s.kind === "set_sku_price") (byProduct.get(s.whatnotProductId) ?? byProduct.set(s.whatnotProductId, []).get(s.whatnotProductId)!).push(s);
  for (const [pid, list] of byProduct) {
    for (let i = 0; i < list.length; i += 10) {
      const r = await client.call<{ variants: WnVariant[] }>("PATCH", `/products/${encodeURIComponent(pid)}/variants`, { body: buildVariantPatch(list.slice(i, i + 10).map((s) => ({ id: s.whatnotVariantId, sku: s.sku, priceCents: s.priceCents }))) });
      if (!r.ok) return r;
      applied += list.slice(i, i + 10).length;
    }
  }
  for (const s of plan.steps) {
    if (s.kind !== "create") continue;
    const made = await client.call<WnProduct>("POST", "/products", { body: buildCreateProduct({ title: s.title, externalId: s.sku, categoryId: o.categoryId!, dimensionProfileId: o.dimensionProfileId! }) });
    if (!made.ok) return made;
    const v = await client.listAll<WnVariant>(`/products/${encodeURIComponent(made.data.id!)}/variants`, { maxPages: 1 });
    const variant = v.ok ? v.data.items[0] ?? null : null;
    await tx`insert into whatnot_links (product_id, item_id, whatnot_product_id, whatnot_variant_id) values (${s.productId}, ${s.itemId}, ${made.data.id!}, ${variant?.id ?? null})`;
    if (variant) {
      const p = await client.call("PATCH", `/products/${encodeURIComponent(made.data.id!)}/variants`, { body: buildVariantPatch([{ id: variant.id, sku: s.sku, externalId: s.sku, priceCents: s.priceCents }]) });
      if (!p.ok) return p;
      const q = await client.call("POST", "/inventory/set", { body: buildSetInventory([{ variantId: variant.id, quantity: s.quantity, idempotencyKey: `rs-${plan.hash}-new-${variant.id}` }]) });
      if (!q.ok) return q;
    }
    results.push(`Created ${s.label} on Whatnot (still a draft until it is published there).`); applied++;
  }
  return { ok: true, data: { applied, results } };
}

/** Plain-language explanation of a failure for the page. Covers the documented problem types (developers.whatnot.com/errors). */
export function explainFailure(f: ApiFailure): string {
  const scopes = f.requiredScopes;
  switch (f.type) {
    case "seller-not-approved": return "Whatnot says this seller account isn't approved to create, change or list products through the connection. Listing files still work.";
    case "product-creation-disabled": return "Whatnot has product creation turned off for this account. Use the listing file instead.";
    case "product-update-disabled": return "Whatnot has product changes turned off for this account. Change them on Whatnot.";
    case "inventory-writes-disabled": return "Whatnot has quantity changes turned off for this account. Change quantities on Whatnot.";
    case "missing-scope": return `This token doesn't have the permission for that${scopes?.length ? ` (needs ${scopes.join(", ")})` : ""}. Make a new token with that permission in your Whatnot developer dashboard.`;
    case "unauthenticated": return "Whatnot didn't accept the token. It may have expired or been deleted. Make a new one in your Whatnot developer dashboard.";
    case "seller-verification-required": return "Whatnot needs your seller verification finished before it can make labels.";
    case "unsupported-api-version": return "Whatnot says this app needs a newer version of its connection. Resale Studio needs an update.";
    case "service-unavailable": return "Whatnot is temporarily unavailable. Try again in a few minutes.";
  }
  switch (f.reason) {
    case "not_connected": return "Not connected yet. No Whatnot token is set up.";
    case "live_sync_off": return "Connected, but sending changes to Whatnot is off. It reads only.";
    case "not_confirmed": return "This change needs your approval first.";
    case "unauthorized": return "Whatnot didn't accept the token. It may have expired or been deleted. Make a new one in your Whatnot developer dashboard.";
    case "forbidden": return `Whatnot said this token isn't allowed to do that${f.detail ? ` (${f.detail})` : ""}. Check the token's permissions.`;
    case "rate_limited": return `Whatnot asked us to slow down and we kept getting refused. Try again in ${f.retryAfterSeconds ?? "a few"} seconds.`;
    case "network": return "Couldn't reach Whatnot. Check the internet connection and try again.";
    case "server_error": return "Whatnot is having trouble right now. Try again later.";
    default: return `Whatnot answered with an error${f.status ? ` (${f.status})` : ""}${f.detail ? `: ${f.detail}` : "."}`;
  }
}
