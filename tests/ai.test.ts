// AI client, tested against a real HTTP server started inside this file that stands in for the AI provider.
// Nothing inside the app is mocked: requests go over the network to 127.0.0.1, and usage and limits use real Postgres.
// This proves the app's own behaviour (request shape, retries, validation, limits, bookkeeping, clean failure).
// It proves NOTHING about the real provider: no real AI request has been made. That part stays "Built, not yet run".
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import { testDb } from "./helpers";

type Scripted = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string>; delayMs?: number };
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> };
let server: http.Server; let script: Scripted[] = []; let seen: Seen[] = [];
/** what the stand-in answers when the script runs out */
let fallback: Scripted = { status: 500, body: { type: "error", error: { type: "api_error", message: "unscripted" } } };

const reply = (obj: unknown, usage = { input_tokens: 1200, output_tokens: 300 }, extra: Record<string, unknown> = {}): Scripted => ({
  status: 200, body: { id: "msg_test", type: "message", role: "assistant", model: "ignored", content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj) }], stop_reason: "end_turn", usage, ...extra },
});
const err = (status: number, type: string, headers: Record<string, string> = {}): Scripted => ({ status, headers, body: { type: "error", error: { type, message: `${type} from the stand-in` }, request_id: "req_test" } });
const S = (value: unknown, confidence = "high") => ({ value, confidence });
const goodId = { brand: S("Madewell"), product_type: S("Jeans"), subcategory: S("High-rise skinny", "medium"), style: S(null, "low"), color: S("Indigo", "medium"), pattern: S(null, "low"), size: S("28"), material: S("99% cotton, 1% elastane"), condition: S("good", "medium"), defects: S("Small mark on left knee", "medium"), keywords: S(["denim", "high rise"], "medium"), possible_product: S(null, "low") };
const goodReceipt = { supplier: S("Goodwill"), purchase_date: S("2026-12-01"), total_cents: S(4329), merchandise_cents: S(3999), shipping_cents: S(null, "low"), tax_cents: S(330), discount_cents: S(null, "low"), payment_method: S("Visa"), lines: [{ description: "Dress", quantity: 1, unit_price_cents: 1999, confidence: "high" }] };
const goodDraft = { title: "Madewell High-Rise Skinny Jeans 28", description: "Good condition. Small mark on left knee.", keywords: ["madewell", "jeans"], unverified: [], confidence: { title: "high", description: "medium", keywords: "medium" } };
const img = { data: Buffer.from("fake image bytes"), mime: "image/jpeg" };

let t: Awaited<ReturnType<typeof testDb>>;
let ai: typeof import("@/server/ai"); let usage: typeof import("@/server/ai-usage");
let owner: string, photographer: string, fulfill: string;
const rows = () => t.asService((tx) => tx`select kind, model, ok, outcome, http_status, attempts, input_tokens, output_tokens, est_cost_micros, user_id, message from ai_usage order by created_at, id`);

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* keep empty */ }
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const s = script.shift() ?? fallback;
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(s.status ?? 200, { "content-type": "application/json", ...(s.headers ?? {}) });
        res.end(s.raw ?? JSON.stringify(s.body ?? {}));
      }, s.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t = await testDb("ai");
  process.env.AI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = "test-key-not-real"; process.env.AI_MODEL = "configured-model-name";
  process.env.AI_RETRY_BASE_MS = "5"; process.env.AI_TIMEOUT_MS = "400"; process.env.AI_TOTAL_BUDGET_MS = "5000"; delete process.env.AI_API_VERSION;
  ai = await import("@/server/ai"); usage = await import("@/server/ai-usage");
  owner = await t.makeUser("owner"); photographer = await t.makeUser("photographer"); fulfill = await t.makeUser("fulfillment_assistant");
});
afterAll(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });
beforeEach(async () => {
  script = []; seen = []; fallback = { status: 500, body: { type: "error", error: { type: "api_error", message: "unscripted" } } };
  process.env.ANTHROPIC_API_KEY = "test-key-not-real"; process.env.AI_MODEL = "configured-model-name";
  await t.asService(async (tx) => { await tx`delete from ai_usage`; await tx`delete from settings where key = 'ai'`; });
});

describe("the request that is sent", () => {
  it("matches the documented Messages request: address, headers, model from the setting, images then text", async () => {
    script = [reply(goodId)];
    const r = await ai.identifyItem([img, { data: Buffer.from("png"), mime: "image/png" }], { userId: photographer });
    expect(r.ok).toBe(true);
    expect(seen.length).toBe(1);
    const q = seen[0];
    expect(q.method).toBe("POST"); expect(q.url).toBe("/v1/messages");
    expect(q.headers["content-type"]).toBe("application/json");
    expect(q.headers["authorization"]).toBe("Bearer test-key-not-real");
    expect(q.headers["anthropic-version"]).toBe("2026-10-21");
    expect(q.body.model).toBe("configured-model-name"); // from AI_MODEL, never a name written in the code
    expect(q.body.max_tokens).toBe(1500);
    expect(typeof q.body.system).toBe("string"); expect(q.body.system).toMatch(/Never guess a brand from style alone, never claim authenticity/);
    expect(Object.keys(q.body).sort()).toEqual(["max_tokens", "messages", "model", "system"]); // no sampling settings: the current API version rejects them
    const content = (q.body.messages as { role: string; content: Record<string, unknown>[] }[])[0];
    expect(content.role).toBe("user");
    expect(content.content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from("fake image bytes").toString("base64") } });
    expect(content.content[1]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });
    expect(content.content[2].type).toBe("text");
    expect(content.content[2].text).toMatch(/Read the labels first/); expect(content.content[2].text).toMatch(/subcategory/); expect(content.content[2].text).toMatch(/condition/);
    if (r.ok) expect(r.model).toBe("configured-model-name");
  });

  it("sends a PDF receipt as a document block, and at most 8 photos", async () => {
    script = [reply(goodReceipt), reply(goodId)];
    await ai.extractReceipt({ data: Buffer.from("%PDF-1.7"), mime: "application/pdf" });
    const c = (seen[0].body.messages as { content: Record<string, unknown>[] }[])[0].content;
    expect(c[0]).toEqual({ type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from("%PDF-1.7").toString("base64") } });
    expect(seen[0].body.max_tokens).toBe(3000);
    await ai.identifyItem(Array.from({ length: 11 }, () => img));
    expect((seen[1].body.messages as { content: unknown[] }[])[0].content.length).toBe(9); // 8 images + the question
  });

  it("the model can be changed in settings without touching code, and the status never shows the key", async () => {
    process.env.AI_MODEL = "another-model";
    script = [reply("ready", { input_tokens: 12, output_tokens: 3 })];
    const r = await ai.testAi({ userId: owner });
    expect(r).toMatchObject({ ok: true, model: "another-model", reply: "ready", inputTokens: 12, outputTokens: 3, attempts: 1 });
    expect(seen[0].body).toMatchObject({ model: "another-model", max_tokens: 20 }); expect(seen[0].body.system).toBeUndefined();
    expect(ai.aiStatus()).toEqual({ configured: true, hasKey: true, model: "another-model", apiVersion: "2026-10-21", customEndpoint: true });
    expect(JSON.stringify(ai.aiStatus())).not.toContain("test-key");
    expect((await rows())[0]).toMatchObject({ kind: "test", model: "another-model", ok: true, input_tokens: 12, output_tokens: 3, user_id: owner });
  });
});

describe("retries", () => {
  it("retries 429, overloaded (529) and 5xx with backoff, then succeeds, as one recorded request", async () => {
    script = [err(429, "rate_limit_error", { "retry-after": "0" }), err(529, "overloaded_error"), reply(goodId)];
    const r = await ai.identifyItem([img]);
    expect(r.ok).toBe(true); expect(seen.length).toBe(3);
    expect(await rows()).toMatchObject([{ kind: "identify", ok: true, outcome: "ok", attempts: 3, http_status: 200, input_tokens: 1200, output_tokens: 300 }]);
  });

  it("waits as long as retry-after says", async () => {
    script = [err(429, "rate_limit_error", { "retry-after": "1" }), reply(goodId)];
    const started = Date.now();
    expect((await ai.identifyItem([img])).ok).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
  });

  it("gives up after three tries and reports it plainly", async () => {
    script = [err(500, "api_error"), err(503, "api_error"), err(529, "overloaded_error"), reply(goodId)];
    const r = await ai.identifyItem([img]);
    expect(r).toMatchObject({ ok: false, reason: "failed" });
    if (!r.ok) expect(r.message).toMatch(/answered 529 \(overloaded_error\)/);
    expect(seen.length).toBe(3);
    expect(await rows()).toMatchObject([{ ok: false, outcome: "http_error", http_status: 529, attempts: 3, input_tokens: null, output_tokens: null, est_cost_micros: null }]);
  });

  it("does not retry a request the service says is wrong or not allowed", async () => {
    for (const [status, type] of [[400, "invalid_request_error"], [401, "authentication_error"], [403, "permission_error"], [404, "not_found_error"], [413, "request_too_large"]] as const) {
      seen = []; script = [err(status, type), reply(goodId)];
      const r = await ai.identifyItem([img]);
      expect(r.ok).toBe(false); expect(seen.length).toBe(1);
      if (!r.ok) expect(r.message).toContain(String(status));
      script = [];
    }
    // and it follows the service's own "don't retry" hint even on a 5xx
    seen = []; script = [err(500, "api_error", { "x-should-retry": "false" }), reply(goodId)];
    expect((await ai.identifyItem([img])).ok).toBe(false); expect(seen.length).toBe(1);
  });

  it("times out a slow answer, tries again, and comes back clean if it never answers", async () => {
    script = [{ ...reply(goodId), delayMs: 900 }, reply(goodId)];
    const r = await ai.identifyItem([img]);
    expect(r.ok).toBe(true); expect(seen.length).toBe(2);
    expect((await rows())[0]).toMatchObject({ ok: true, attempts: 2 });
    await t.asService((tx) => tx`delete from ai_usage`);
    script = [{ ...reply(goodId), delayMs: 900 }, { ...reply(goodId), delayMs: 900 }, { ...reply(goodId), delayMs: 900 }];
    const never = await ai.extractReceipt(img);
    expect(never).toMatchObject({ ok: false, reason: "failed" });
    if (!never.ok) expect(never.message).toMatch(/took too long/);
    expect(await rows()).toMatchObject([{ kind: "receipt", ok: false, outcome: "timeout", attempts: 3, http_status: null }]);
  }, 20000);
});

describe("strict validation: a malformed answer is reported, never used", () => {
  const cases: [string, Scripted][] = [
    ["text that isn't JSON", reply("Sure! This looks like a nice pair of jeans.")],
    ["broken JSON", reply('{"brand": {"value": "Madewell", "confidence": "high"')],
    ["an unknown confidence word", reply({ ...goodId, brand: S("Madewell", "very sure") })],
    ["a condition that isn't on the list", reply({ ...goodId, condition: S("mint") })],
    ["a number where text belongs", reply({ ...goodId, size: S(28) })],
    ["keywords that aren't a list", reply({ ...goodId, keywords: S("denim, high rise") })],
    ["a field that isn't {value, confidence}", reply({ ...goodId, brand: "Madewell" })],
    ["an answer body with no token counts", { status: 200, body: { content: [{ type: "text", text: JSON.stringify(goodId) }], stop_reason: "end_turn" } }],
    ["an answer body that isn't JSON at all", { status: 200, raw: "<html>gateway</html>" }],
  ];
  for (const [name, scripted] of cases) {
    it(`rejects ${name}`, async () => {
      script = [scripted, reply(goodId)];
      const r = await ai.identifyItem([img]);
      expect(r.ok).toBe(false);
      if (!r.ok) { expect(r.reason).toBe("failed"); expect(r.message).toMatch(/wasn't (readable|in the expected form)/); }
      expect(seen.length).toBe(1); // a bad answer is not paid for twice
      expect((await rows())[0]).toMatchObject({ ok: false, outcome: "invalid_answer" });
    });
  }

  it("still records the tokens a rejected answer cost", async () => {
    script = [reply({ ...goodId, condition: S("mint") }, { input_tokens: 900, output_tokens: 80 })];
    await ai.identifyItem([img]);
    expect((await rows())[0]).toMatchObject({ ok: false, outcome: "invalid_answer", input_tokens: 900, output_tokens: 80 });
    expect((await rows())[0].message).toMatch(/condition/);
  });

  it("treats a cut-off answer and a refusal as failures", async () => {
    script = [reply(goodId, undefined, { stop_reason: "max_tokens" }), reply(goodId, undefined, { stop_reason: "refusal" })];
    const cut = await ai.identifyItem([img]), refused = await ai.identifyItem([img]);
    expect(cut.ok).toBe(false); expect(refused.ok).toBe(false);
    if (!cut.ok) expect(cut.message).toMatch(/cut off/);
    if (!refused.ok) expect(refused.message).toMatch(/declined/);
    expect((await rows()).map((r) => r.outcome)).toEqual(["cut_short", "refused"]);
  });

  it("accepts a well-formed answer: left-out fields mean 'couldn't tell', JSON may sit inside a code fence", async () => {
    script = [reply("Here you go:\n```json\n" + JSON.stringify({ brand: S("Madewell"), size: null, condition: S("for_parts", "low"), keywords: S(["denim"], "medium") }) + "\n```")];
    const r = await ai.identifyItem([img]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.brand).toEqual({ value: "Madewell", confidence: "high" });
      expect(r.data.size).toEqual({ value: null, confidence: "low" }); expect(r.data.material).toEqual({ value: null, confidence: "low" });
      expect(r.data.subcategory).toEqual({ value: null, confidence: "low" });
      expect(r.data.condition).toEqual({ value: "for_parts", confidence: "low" }); expect(r.data.keywords.value).toEqual(["denim"]);
    }
  });

  it("receipts: whole cents and real dates only", async () => {
    script = [reply(goodReceipt), reply({ ...goodReceipt, total_cents: S(43.29) }), reply({ ...goodReceipt, purchase_date: S("12/01/2026") }), reply({ ...goodReceipt, tax_cents: S(-5) }), reply({ ...goodReceipt, lines: [{ description: "Dress", quantity: 1, unit_price_cents: "19.99", confidence: "high" }] })];
    const ok = await ai.extractReceipt(img);
    expect(ok.ok).toBe(true);
    if (ok.ok) { expect(ok.data.total_cents).toEqual({ value: 4329, confidence: "high" }); expect(ok.data.shipping_cents.value).toBeNull(); expect(ok.data.lines[0]).toMatchObject({ unit_price_cents: 1999 }); }
    for (let i = 0; i < 4; i++) expect((await ai.extractReceipt(img)).ok).toBe(false);
  });

  it("listing drafts carry a confidence for each part; a draft without one is treated as low", async () => {
    script = [reply(goodDraft), reply({ title: "Jeans", description: "Good." }), reply({ ...goodDraft, title: "" }), reply({ ...goodDraft, confidence: { title: "certain" } })];
    const a = await ai.draftListing({ brand: "Madewell", name: "Jeans", defects: "Small mark" }, "Whatnot", { userId: owner });
    expect(a.ok).toBe(true);
    if (a.ok) expect(a.data.confidence).toEqual({ title: "high", description: "medium", keywords: "medium" });
    expect((seen[0].body.messages as { content: { text: string }[] }[])[0].content[0].text).toMatch(/for Whatnot/);
    expect(String(seen[0].body.system)).toMatch(/No authenticity claims unless the facts include authenticity documentation/);
    const b = await ai.draftListing({ name: "Jeans" });
    if (b.ok) { expect(b.data.confidence).toEqual({ title: "low", description: "low", keywords: "low" }); expect(b.data.keywords).toEqual([]); expect(b.data.unverified).toEqual([]); } else throw new Error("expected ok");
    expect((await ai.draftListing({ name: "Jeans" })).ok).toBe(false);
    expect((await ai.draftListing({ name: "Jeans" })).ok).toBe(false);
  });
});

describe("usage, cost and limits", () => {
  it("records every request with the tokens the service reported; cost is unknown until prices are entered, never zero", async () => {
    script = [reply(goodId, { input_tokens: 2000, output_tokens: 500 })];
    await ai.identifyItem([img], { userId: photographer });
    expect((await rows())[0]).toMatchObject({ kind: "identify", model: "configured-model-name", ok: true, input_tokens: 2000, output_tokens: 500, est_cost_micros: null, user_id: photographer });
    let totals = await t.asUser(owner, (tx) => usage.usageTotals(tx));
    expect(totals.month).toMatchObject({ requests: 1, worked: 1, failed: 0, input_tokens: 2000, output_tokens: 500, cost_micros: null, unknown_cost: 1 });
    expect(usage.microsToCents(totals.month.cost_micros)).toBeNull();

    // the owner enters prices: $3.00 per million in, $15.00 per million out
    await t.asUser(owner, (tx) => usage.saveAiSettings(tx, { daily_requests: null, monthly_requests: null, monthly_spend_cents: null, input_cents_per_mtok: 300, output_cents_per_mtok: 1500, prices_for_model: "configured-model-name" }));
    script = [reply(goodReceipt, { input_tokens: 2000, output_tokens: 500 }), err(401, "authentication_error")];
    await ai.extractReceipt(img, { userId: owner });
    await ai.draftListing({ name: "x" });
    // 2000 x $3/M = $0.006000, 500 x $15/M = $0.007500, together 13,500 millionths of a dollar
    expect((await rows()).map((r) => r.est_cost_micros)).toEqual([null, 13500, null]);
    expect(usage.estimateCostMicros({ input_cents_per_mtok: 300, output_cents_per_mtok: 1500 }, 1_000_000, 1_000_000)).toBe(18_000_000); // $3 + $15
    expect(usage.estimateCostMicros({ input_cents_per_mtok: 300, output_cents_per_mtok: 1500 }, null, 5)).toBeNull();
    expect(usage.estimateCostMicros({ input_cents_per_mtok: null, output_cents_per_mtok: null }, 10, 5)).toBeNull();
    totals = await t.asUser(owner, (tx) => usage.usageTotals(tx));
    expect(totals.today_requests).toBe(3);
    expect(totals.month).toMatchObject({ requests: 3, worked: 2, failed: 1, input_tokens: 4000, output_tokens: 1000, cost_micros: 13500, unknown_cost: 2 });
    expect(usage.microsToCents(13500)).toBe(2); // shown rounded up to the cent
    expect(totals.by_kind).toEqual([
      { kind: "identify", requests: 1, worked: 1, failed: 0, input_tokens: 2000, output_tokens: 500, cost_micros: null, unknown_cost: 1 },
      { kind: "listing", requests: 1, worked: 0, failed: 1, input_tokens: 0, output_tokens: 0, cost_micros: null, unknown_cost: 1 },
      { kind: "receipt", requests: 1, worked: 1, failed: 0, input_tokens: 2000, output_tokens: 500, cost_micros: 13500, unknown_cost: 0 },
    ]);
  });

  it("usage is for the owner and partners to read, and nobody signed in can write or change it", async () => {
    script = [reply(goodId)]; await ai.identifyItem([img]);
    expect((await t.asUser(owner, (tx) => usage.recentUsage(tx))).length).toBe(1);
    expect((await t.asUser(photographer, (tx) => usage.recentUsage(tx))).length).toBe(0);
    await expect(t.asUser(owner, (tx) => tx`insert into ai_usage (kind, ok, outcome) values ('test', true, 'ok')`)).rejects.toThrow();
    await expect(t.asUser(owner, (tx) => tx`delete from ai_usage`)).rejects.toThrow();
    await expect(t.asUser(photographer, (tx) => usage.saveAiSettings(tx, { daily_requests: 1, monthly_requests: null, monthly_spend_cents: null, input_cents_per_mtok: null, output_cents_per_mtok: null }))).rejects.toThrow();
  });

  it("stops at the daily limit before sending anything, with a clear message", async () => {
    await t.asUser(owner, (tx) => usage.saveAiSettings(tx, { daily_requests: 2, monthly_requests: null, monthly_spend_cents: null, input_cents_per_mtok: null, output_cents_per_mtok: null }));
    script = [reply(goodId), err(500, "api_error", { "x-should-retry": "false" }), reply(goodId)];
    expect((await ai.identifyItem([img])).ok).toBe(true);
    expect((await ai.identifyItem([img])).ok).toBe(false); // a failed request still counts: it reached the service
    seen = [];
    const blocked = await ai.identifyItem([img]);
    expect(blocked).toEqual({ ok: false, reason: "failed", limited: true, message: "AI limit reached for today, manual entry still works." });
    expect(seen.length).toBe(0); // nothing was sent
    expect((await rows()).length).toBe(2); // and nothing was recorded for it
    expect(await ai.extractReceipt(img)).toMatchObject({ ok: false, limited: true });
    expect(await ai.draftListing({ name: "x" })).toMatchObject({ ok: false, limited: true });
    expect(await ai.testAi()).toMatchObject({ ok: false, limited: true, message: "AI limit reached for today, manual entry still works." });
    expect(await t.asUser(owner, (tx) => usage.checkAiLimits(tx))).toEqual({ allowed: false, scope: "day", message: "AI limit reached for today, manual entry still works." });

    // yesterday's requests don't count against today
    await t.asService((tx) => tx`update ai_usage set created_at = (app.today()::timestamp at time zone app.tz()) - interval '1 minute'`);
    script = [reply(goodId)];
    expect((await ai.identifyItem([img])).ok).toBe(true);
    // zero switches AI off without removing the key
    await t.asUser(owner, (tx) => usage.saveAiSettings(tx, { daily_requests: 0, monthly_requests: null, monthly_spend_cents: null, input_cents_per_mtok: null, output_cents_per_mtok: null }));
    expect(await ai.identifyItem([img])).toMatchObject({ ok: false, limited: true });
  });

  it("stops at the monthly request limit and at the monthly spending limit", async () => {
    await t.asUser(owner, (tx) => usage.saveAiSettings(tx, { daily_requests: 50, monthly_requests: 3, monthly_spend_cents: null, input_cents_per_mtok: null, output_cents_per_mtok: null }));
    // three requests earlier this month (or today, on the 1st)
    await t.asService((tx) => tx`insert into ai_usage (kind, ok, outcome, created_at) select 'identify', true, 'ok', greatest(date_trunc('month', app.today())::timestamp at time zone app.tz(), now() - interval '2 days') from generate_series(1, 3)`);
    expect(await ai.identifyItem([img])).toEqual({ ok: false, reason: "failed", limited: true, message: "AI limit reached for this month, manual entry still works." });
    // last month's requests don't count
    await t.asService((tx) => tx`update ai_usage set created_at = (date_trunc('month', app.today())::timestamp at time zone app.tz()) - interval '1 hour'`);
    script = [reply(goodId, { input_tokens: 1_000_000, output_tokens: 100_000 })];
    // spending limit $4.00 with prices $3 / $15 per million: this one request is estimated at $3.00 + $1.50 = $4.50
    await t.asUser(owner, (tx) => usage.saveAiSettings(tx, { daily_requests: 50, monthly_requests: 100, monthly_spend_cents: 400, input_cents_per_mtok: 300, output_cents_per_mtok: 1500 }));
    expect((await ai.identifyItem([img])).ok).toBe(true);
    expect((await rows()).at(-1)!.est_cost_micros).toBe(4_500_000);
    seen = [];
    expect(await ai.identifyItem([img])).toEqual({ ok: false, reason: "failed", limited: true, message: "AI spending limit reached for this month, manual entry still works." });
    expect(seen.length).toBe(0);
  });

  it("uses safe built-in limits until the owner sets her own, and checks what she types", async () => {
    const s = await t.asUser(photographer, (tx) => usage.getAiSettings(tx));
    expect(s).toMatchObject({ daily_requests: 200, monthly_requests: 3000, monthly_spend_cents: null, input_cents_per_mtok: null, output_cents_per_mtok: null, using_defaults: true });
    const none = { daily_requests: null, monthly_requests: null, monthly_spend_cents: null, input_cents_per_mtok: null, output_cents_per_mtok: null };
    await expect(t.asUser(owner, (tx) => usage.saveAiSettings(tx, { ...none, daily_requests: -1 }))).rejects.toThrow(/whole number/);
    await expect(t.asUser(owner, (tx) => usage.saveAiSettings(tx, { ...none, daily_requests: 2.5 }))).rejects.toThrow(/whole number/);
    await expect(t.asUser(owner, (tx) => usage.saveAiSettings(tx, { ...none, input_cents_per_mtok: 300 }))).rejects.toThrow(/both prices/);
    await expect(t.asUser(owner, (tx) => usage.saveAiSettings(tx, { ...none, monthly_spend_cents: 500 }))).rejects.toThrow(/needs the two prices/);
    const saved = await t.asUser(owner, (tx) => usage.saveAiSettings(tx, { ...none, daily_requests: 25, input_cents_per_mtok: 300, output_cents_per_mtok: 1500, prices_for_model: "configured-model-name" }));
    expect(saved).toMatchObject({ daily_requests: 25, monthly_requests: 3000, input_cents_per_mtok: 300, output_cents_per_mtok: 1500, prices_for_model: "configured-model-name", using_defaults: false });
  });
});

describe("when AI is unavailable, the work carries on", () => {
  it("not set up: a calm answer, nothing sent, nothing recorded", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(ai.aiConfigured()).toBe(false);
    for (const r of [await ai.identifyItem([img]), await ai.draftListing({ name: "x" }), await ai.extractReceipt(img), await ai.testAi()]) {
      expect(r).toMatchObject({ ok: false, reason: "not_configured" }); if (!r.ok) expect(r.message).toMatch(/isn't set up/);
    }
    process.env.ANTHROPIC_API_KEY = "k"; delete process.env.AI_MODEL; // a key with no model chosen is also "not set up": the app never picks a model itself
    expect(ai.aiConfigured()).toBe(false); expect(await ai.identifyItem([img])).toMatchObject({ ok: false, reason: "not_configured" });
    expect(seen.length).toBe(0); expect((await rows()).length).toBe(0);
  });

  it("provider down in four different ways: every AI function returns a clean result and never throws", async () => {
    const calls = [() => ai.identifyItem([img]), () => ai.draftListing({ name: "Jeans" }), () => ai.extractReceipt(img), () => ai.testAi()];
    // 1. nothing is listening at the address
    const real = process.env.AI_BASE_URL!;
    process.env.AI_BASE_URL = "http://127.0.0.1:9";
    for (const c of calls) { const r = await c(); expect(r).toMatchObject({ ok: false, reason: "failed" }); if (!r.ok) expect(r.message).toMatch(/couldn't be reached/); }
    process.env.AI_BASE_URL = real;
    expect((await rows()).every((r) => r.outcome === "network" && r.ok === false && r.attempts === 3)).toBe(true);
    // 2. it answers 503 to everything
    fallback = err(503, "api_error");
    for (const c of calls) expect(await c()).toMatchObject({ ok: false, reason: "failed" });
    // 3. it is overloaded
    fallback = err(529, "overloaded_error");
    for (const c of calls) expect(await c()).toMatchObject({ ok: false, reason: "failed" });
    // 4. it answers with rubbish
    fallback = { status: 200, raw: "<html>Bad gateway</html>" };
    for (const c of calls) expect(await c()).toMatchObject({ ok: false, reason: "failed" });
  }, 30000);

  it("intake, receipts, a sale and packing all complete while the AI service is down", async () => {
    fallback = err(529, "overloaded_error");
    const core = await import("@/server/core"); const photos = await import("@/server/photos");
    const purchases = await import("@/server/purchases"); const orders = await import("@/server/orders");

    // intake: add the item, shelve it, photograph it. The AI step fails; the item and photo are saved regardless.
    const [item] = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "Denim jacket", userId: owner }));
    const photo = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), mime: "image/jpeg", shotType: "Front", userId: photographer, idempotencyKey: "ai-down-photo-1" }));
    const { images } = await photos.loadAiImages([photo]);
    const idea = await ai.identifyItem(images, { userId: photographer });
    expect(idea).toMatchObject({ ok: false, reason: "failed" });
    expect((await t.asUser(owner, (tx) => photos.latestSuggestion(tx, item.id)))).toBeNull(); // nothing half-stored
    // details by hand instead
    await t.asUser(owner, (tx) => tx`update items set condition = 'good', defects = 'None found' where id = ${item.id}`);
    expect((await t.asUser(owner, (tx) => tx`select status, condition, photo_count from v_items where id = ${item.id}`))[0]).toMatchObject({ status: "in_stock", condition: "good", photo_count: 1 });

    // receipt: stored and waiting for a person, marked as not read rather than lost
    const doc = await t.asUser(owner, (tx) => purchases.registerDocument(tx, { storagePath: "documents/2026/ai-down.pdf", filename: "receipt.pdf", mime: "application/pdf", sha256: "a".repeat(64), aiConfigured: true, userId: owner }));
    if (doc.status === "duplicate") throw new Error("unexpected duplicate");
    const read = await ai.extractReceipt({ data: Buffer.from("%PDF"), mime: "application/pdf" }, { userId: owner });
    expect(await t.asUser(owner, (tx) => purchases.saveExtraction(tx, doc.id, read))).toBe("failed");
    expect((await t.asUser(owner, (tx) => tx`select extract_status, extracted from documents where id = ${doc.id}`))[0]).toEqual({ extract_status: "failed", extracted: null });

    // listing help fails; the sale is recorded anyway
    expect(await ai.draftListing({ name: "Denim jacket", condition: "good" }, null, { userId: owner })).toMatchObject({ ok: false, reason: "failed" });
    const channel = (await t.asUser(owner, (tx) => tx`select id from channels order by sort limit 1`))[0].id as string;
    const sale = await t.asUser(owner, (tx) => core.recordSale(tx, { itemId: item.id, channelId: channel, grossCents: 4500, order: { externalOrderId: "AI-DOWN-1", buyer: "sam" } }));
    expect(sale.orderId).toBeTruthy();

    // fulfillment: pick, pack and mark packed
    expect((await t.asUser(fulfill, (tx) => orders.scanPick(tx, item.item_code))).result).toBe("ok");
    expect((await t.asUser(fulfill, (tx) => orders.scanPack(tx, sale.orderId!, item.item_code))).result).toBe("ok");
    await t.asUser(fulfill, (tx) => orders.markPacked(tx, sale.orderId!));
    expect((await t.asUser(owner, (tx) => tx`select status from orders where id = ${sale.orderId}`))[0].status).toBe("packed");
    // every failed attempt is on the usage record, so the owner can see AI was down
    expect((await rows()).map((r) => [r.kind, r.ok])).toEqual([["identify", false], ["receipt", false], ["listing", false]]);
  }, 30000);
});
