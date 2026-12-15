// Barcode lookup online (src/server/barcode-lookup.ts, migration 0940). fetch is replaced inside this file because the
// build environment can't reach the internet; the database, the cache, the daily counter and row level security are real.
// This proves the app's own behaviour only. A real UPCitemdb request has never been made: that stays "Built, not yet run".
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { denied, testDb } from "./helpers";

// the add screen's action, with only the sign-in lookup replaced (a test has no cookie); can() is the real rule
const who = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/auth", () => ({
  requireUser: async () => who.ctx,
  can: (c: { profile: { role: string } }, area: string) => area === "inventory" && ["owner", "partner", "inventory_assistant"].includes(c.profile.role),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

let t: Awaited<ReturnType<typeof testDb>>;
let bl: typeof import("@/server/barcode-lookup");
let inv: typeof import("@/server/inventory");
let intake: typeof import("@/server/intake");
let owner: string, assistant: string, photographer: string, fulfill: string;
const asOwner = <T,>(fn: (tx: import("@/lib/db").Tx) => Promise<T>) => t.asUser(owner, fn);

type Call = { url: string; headers: Record<string, string> };
let calls: Call[] = [];
let answer: (url: string, signal?: AbortSignal | null) => Promise<Response>;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const ITEM = {
  ean: "0012345678905", title: "Levi's Levi's 501 Original Fit Jeans", description: "Classic straight leg jeans.", upc: "012345678905",
  brand: "Levi's", model: "00501-0114", color: "Rinse", size: "32x30", dimension: "", weight: "1 lb",
  category: "Apparel & Accessories > Clothing > Pants > Jeans", currency: "",
  lowest_recorded_price: 19.99, highest_recorded_price: 89.5,
  images: ["http://insecure.example/a.jpg", "https://img.example/levis-501.jpg"],
  offers: [{ merchant: "Store", price: 49.5, list_price: "", currency: "" }, { merchant: "Other", price: 45, list_price: 69.5, currency: "" }],
};
const OK = (items: unknown[]) => json({ code: "OK", total: items.length, offset: 0, items }, 200, { "X-RateLimit-Limit": "100", "X-RateLimit-Remaining": "98", "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + 3600) });

const CATS = ["Dress", "Top", "Jeans", "Pants", "Skirt", "Jacket", "Sweater", "Shoes", "Bag", "Accessory"];
const clear = () => t.asService(async (tx) => { await tx`delete from barcode_lookups`; await tx`delete from barcode_lookup_usage`; });
const cacheRow = (upc: string) => t.asService(async (tx) => (await tx`select provider, found, payload from barcode_lookups where upc = ${upc}`)[0] ?? null);

beforeAll(async () => {
  t = await testDb("barcode");
  bl = await import("@/server/barcode-lookup"); inv = await import("@/server/inventory"); intake = await import("@/server/intake");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  photographer = await t.makeUser("photographer"); fulfill = await t.makeUser("fulfillment_assistant");
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])) });
    return answer(url, init?.signal);
  }));
});
afterAll(() => { vi.unstubAllGlobals(); });
beforeEach(async () => {
  calls = []; answer = async () => OK([ITEM]);
  delete process.env.UPCITEMDB_KEY; delete process.env.BARCODE_LOOKUP;
  await clear();
});

describe("mapping", () => {
  it("a hit maps name, brand, model, description, category, size, color and the first https picture", async () => {
    const r = await bl.lookupOnline(asOwner, "012345678905");
    expect(r.state).toBe("found");
    if (r.state !== "found") return;
    expect(r.cached).toBe(false);
    const p = bl.toPrefill(r.product, CATS);
    expect(p).toMatchObject({
      name: "501 Original Fit Jeans", brand: "Levi's", model: "00501-0114", description: "Classic straight leg jeans.",
      category: "Jeans", categoryHint: null, size: "32x30", color: "Rinse", image: "https://img.example/levis-501.jpg",
      retailCents: 6950, seenLowCents: 1999, seenHighCents: 8950,
    });
    // the free endpoint, with no key headers
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.upcitemdb.com/prod/trial/lookup?upc=012345678905");
    expect(calls[0].headers.user_key).toBeUndefined();
    expect(calls[0].headers.key_type).toBeUndefined();
    const row = await cacheRow("012345678905");
    expect(row).toMatchObject({ provider: "upcitemdb", found: true });
    expect(row.payload.title).toBe(ITEM.title);
  });

  it("brand is taken off the front of the name only when it is repeated there", () => {
    expect(bl.stripBrand("Madewell Madewell The Perfect Vintage Jean", "Madewell")).toBe("The Perfect Vintage Jean");
    expect(bl.stripBrand("NIKE - Air Max 90", "Nike")).toBe("Air Max 90");
    expect(bl.stripBrand("Coach: Tabby Bag", "coach")).toBe("Tabby Bag");
    expect(bl.stripBrand("Gapfit Leggings", "Gap")).toBe("Gapfit Leggings");          // not a whole word: left alone
    expect(bl.stripBrand("Free People", "Free People")).toBe("Free People");          // nothing left: keep the title
    expect(bl.stripBrand("Wrap Dress by Reformation", "Reformation")).toBe("Wrap Dress by Reformation");
    expect(bl.stripBrand("Some Shirt", null)).toBe("Some Shirt");
  });

  it("category goes in only when it matches one of her categories; otherwise it stays a hint", () => {
    expect(bl.matchCategory("Apparel & Accessories > Clothing > Dresses", CATS)).toBe("Dress");
    expect(bl.matchCategory("Apparel & Accessories > Shoes", CATS)).toBe("Shoes");
    expect(bl.matchCategory("Clothing > Tops & Tees", CATS)).toBeNull();
    expect(bl.matchCategory("Home & Garden > Kitchen > Mugs", CATS)).toBeNull();
    expect(bl.matchCategory("jackets", ["Jacket"])).toBe("Jacket");
    expect(bl.matchCategory(null, CATS)).toBeNull();
    const p = bl.toPrefill({ ...bl.normalizeUpcItem({ title: "Mug", category: "Home & Garden > Kitchen > Mugs" })! }, CATS);
    expect(p.category).toBeNull();
    expect(p.categoryHint).toBe("Home & Garden > Kitchen > Mugs");
  });

  it("recorded marketplace prices are never used as the retail price", () => {
    const n = bl.normalizeUpcItem({ title: "Tee", lowest_recorded_price: 3.5, highest_recorded_price: 40, offers: [{ price: 12, list_price: "" }, { price: 9 }] })!;
    const p = bl.toPrefill(n, CATS);
    expect(p.retailCents).toBeNull();
    expect(p.seenLowCents).toBe(350);
    expect(p.seenHighCents).toBe(4000);
    // a list price in another currency isn't used either
    expect(bl.normalizeUpcItem({ title: "Tee", currency: "CAD", offers: [{ list_price: 30 }] })!.listPriceCents).toBeNull();
    // odd shapes fail soft
    expect(bl.normalizeUpcItem({ title: 42 })).toBeNull();
    expect(bl.normalizeUpcItem("nope")).toBeNull();
    expect(bl.normalizeUpcItem({ title: "Tee", images: "not a list", offers: { a: 1 } })).toMatchObject({ title: "Tee", image: null, listPriceCents: null });
  });

  it("size and color stay empty when the database doesn't have them", () => {
    const p = bl.toPrefill(bl.normalizeUpcItem({ title: "Plain Tee", brand: "Gap" })!, CATS);
    expect(p.size).toBeNull();
    expect(p.color).toBeNull();
  });
});

describe("failures fall back to not found", () => {
  it("429 stops lookups for the day and caches nothing", async () => {
    answer = async () => json({ code: "TOO_FAST" }, 429, { "Retry-After": "3600" });
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("used_up");
    expect(await cacheRow("012345678905")).toBeNull();
    const u = await t.asService(async (tx) => (await tx`select calls, blocked_until > now() + interval '50 minutes' as blocked from barcode_lookup_usage`)[0]);
    expect(u).toMatchObject({ calls: 1, blocked: true });
    calls = []; answer = async () => OK([ITEM]);
    expect((await bl.lookupOnline(asOwner, "099999999999")).state).toBe("used_up");
    expect(calls).toHaveLength(0);
  });

  it("the real 429 seen from UPCitemdb on 2026-12-15 (fractional Retry-After, epoch reset) blocks until that time", async () => {
    const reset = Math.floor(Date.now() / 1000) + 81090;
    answer = async () => json({ code: "EXCEED_LIMIT", message: "Rate limit exceeded" }, 429, { "X-RateLimit-Limit": "100", "X-RateLimit-Reset": String(reset), "X-RateLimit-Remaining": "0", "Retry-After": "81090.265" });
    expect((await bl.lookupOnline(asOwner, "885909950805")).state).toBe("used_up");
    const u = await t.asService(async (tx) => (await tx`select rate_limit, rate_remaining, extract(epoch from blocked_until)::int as until from barcode_lookup_usage`)[0]);
    expect(u.rate_limit).toBe(100);
    expect(u.rate_remaining).toBe(0);
    expect(Math.abs(u.until - reset)).toBeLessThan(5);
  });

  it("no answer within the time limit is 'failed', not cached, and the next scan tries again", async () => {
    answer = (_url, signal) => new Promise((_res, rej) => { signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))); });
    const started = Date.now();
    expect(await bl.lookupOnline(asOwner, "012345678905", { timeoutMs: 80 })).toEqual({ state: "failed" });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await cacheRow("012345678905")).toBeNull();
    answer = async () => OK([ITEM]);
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("found");
    expect(calls).toHaveLength(2);
  });

  it("an answer in an unexpected shape, a server error or a network failure is 'failed' and not cached", async () => {
    answer = async () => json({ something: "else" });
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("failed");
    answer = async () => new Response("<html>oops</html>", { status: 200 });
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("failed");
    answer = async () => json({ code: "SERVER_ERR" }, 500);
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("failed");
    answer = async () => { throw new TypeError("fetch failed"); };
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("failed");
    expect(await cacheRow("012345678905")).toBeNull();
  });

  it("an empty result is a miss, and is cached", async () => {
    answer = async () => OK([]);
    expect(await bl.lookupOnline(asOwner, "012345678905")).toEqual({ state: "not_found", cached: false });
    expect(await cacheRow("012345678905")).toMatchObject({ found: false, payload: null });
    answer = async () => json({ code: "INVALID_UPC", message: "Not a valid UPC" }, 400);
    expect((await bl.lookupOnline(asOwner, "099999999999")).state).toBe("not_found");
    expect(await cacheRow("099999999999")).toMatchObject({ found: false });
  });
});

describe("cache and daily allowance", () => {
  it("a cached hit makes no network call", async () => {
    await bl.lookupOnline(asOwner, "012345678905");
    calls = [];
    const r = await bl.lookupOnline(asOwner, "012345678905");
    expect(r).toMatchObject({ state: "found", cached: true });
    expect(calls).toHaveLength(0);
    // hits are kept for good, even a year later
    await t.asService((tx) => tx`update barcode_lookups set fetched_at = now() - interval '400 days'`);
    expect(await bl.lookupOnline(asOwner, "012345678905")).toMatchObject({ state: "found", cached: true });
    expect(calls).toHaveLength(0);
  });

  it("a cached miss is reused for 30 days, then looked up again", async () => {
    answer = async () => OK([]);
    await bl.lookupOnline(asOwner, "012345678905");
    calls = [];
    await t.asService((tx) => tx`update barcode_lookups set fetched_at = now() - interval '29 days'`);
    expect(await bl.lookupOnline(asOwner, "012345678905")).toEqual({ state: "not_found", cached: true });
    expect(calls).toHaveLength(0);
    await t.asService((tx) => tx`update barcode_lookups set fetched_at = now() - interval '31 days'`);
    answer = async () => OK([ITEM]);
    expect(await bl.lookupOnline(asOwner, "012345678905")).toMatchObject({ state: "found", cached: false });
    expect(calls).toHaveLength(1);
    expect(await cacheRow("012345678905")).toMatchObject({ found: true });
  });

  it("the free plan stops at 100 live calls a day", async () => {
    await t.asService((tx) => tx`insert into barcode_lookup_usage (day, provider, calls) values ((now() at time zone 'utc')::date, 'upcitemdb', 99)`);
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("found");
    calls = [];
    expect((await bl.lookupOnline(asOwner, "099999999999")).state).toBe("used_up");
    expect(calls).toHaveLength(0);
    // what is already cached still fills in
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("found");
    const u = await t.asService(async (tx) => (await tx`select calls, rate_limit, rate_remaining from barcode_lookup_usage`)[0]);
    expect(u).toEqual({ calls: 100, rate_limit: 100, rate_remaining: 98 });
  });

  it("'0 remaining' in the provider's headers stops calls until its reset time", async () => {
    answer = async () => json({ code: "OK", total: 0, items: [] }, 200, { "X-RateLimit-Limit": "100", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + 7200) });
    await bl.lookupOnline(asOwner, "012345678905");
    calls = [];
    expect((await bl.lookupOnline(asOwner, "099999999999")).state).toBe("used_up");
    expect(calls).toHaveLength(0);
  });

  it("a paid key uses the paid address with the key headers, and isn't held to the free 100", async () => {
    process.env.UPCITEMDB_KEY = "test-key-not-real";
    await t.asService((tx) => tx`insert into barcode_lookup_usage (day, provider, calls) values ((now() at time zone 'utc')::date, 'upcitemdb', 150)`);
    expect((await bl.lookupOnline(asOwner, "012345678905")).state).toBe("found");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.upcitemdb.com/prod/v1/lookup?upc=012345678905");
    expect(calls[0].headers).toMatchObject({ user_key: "test-key-not-real", key_type: "3scale" });
  });
});

describe("when it does not call out at all", () => {
  it("her own catalog always wins", async () => {
    const p = await asOwner((tx) => inv.createProduct(tx, { name: "My own jeans", upc: "012345678905" }));
    const r = await bl.lookupOnline(asOwner, "012345678905");
    expect(r).toEqual({ state: "own", productId: p.id });
    expect(calls).toHaveLength(0);
    await t.asService((tx) => tx`update products set archived = true where id = ${p.id}`);
  });

  it("BARCODE_LOOKUP=off makes no calls", async () => {
    process.env.BARCODE_LOOKUP = "off";
    expect(await bl.lookupOnline(asOwner, "012345678905")).toEqual({ state: "off" });
    expect(calls).toHaveLength(0);
    expect(await t.asService((tx) => tx`select count(*)::int as n from barcode_lookup_usage`)).toEqual([{ n: 0 }]);
  });

  it("something that isn't a barcode number is never sent", async () => {
    expect((await bl.lookupOnline(asOwner, "12'; drop table")).state).toBe("not_found");
    expect(calls).toHaveLength(0);
  });
});

describe("security", () => {
  it("people who can add inventory may read the cache; others can't; nobody writes through their own account", async () => {
    await bl.lookupOnline(asOwner, "012345678905");
    for (const u of [owner, assistant]) {
      expect(await t.asUser(u, (tx) => tx`select upc from barcode_lookups`)).toHaveLength(1);
      expect(await t.asUser(u, (tx) => tx`select day from barcode_lookup_usage`)).toHaveLength(1);
    }
    for (const u of [photographer, fulfill]) {
      expect(await t.asUser(u, (tx) => tx`select upc from barcode_lookups`)).toHaveLength(0);
      expect(await t.asUser(u, (tx) => tx`select day from barcode_lookup_usage`)).toHaveLength(0);
    }
    for (const u of [owner, assistant, photographer]) {
      expect(await denied(t.asUser(u, (tx) => tx`insert into barcode_lookups (upc, provider, found) values ('099999999999', 'x', false)`))).toBe(true);
      expect(await denied(t.asUser(u, (tx) => tx`update barcode_lookups set found = false`))).toBe(true);
      expect(await denied(t.asUser(u, (tx) => tx`delete from barcode_lookups`))).toBe(true);
      expect(await denied(t.asUser(u, (tx) => tx`update barcode_lookup_usage set calls = 0, blocked_until = null`))).toBe(true);
    }
    expect(await cacheRow("012345678905")).toMatchObject({ found: true });
  });

  it("without inventory access the cache is invisible (the add screen refuses such accounts before any lookup)", async () => {
    await bl.lookupOnline(asOwner, "012345678905");
    calls = [];
    const r = await bl.lookupOnline((fn) => t.asUser(photographer, fn), "012345678905");
    // no read access to the cache: it would go live, which is why the action checks can(ctx, "inventory") first
    expect(r.state).toBe("found");
    expect(calls).toHaveLength(1);
  });
});

describe("saving what was found", () => {
  it("a new product made from the prefilled form keeps the description and retail price she confirmed", async () => {
    const r = await bl.lookupOnline(asOwner, "012345678906");
    expect(r.state).toBe("found");
    if (r.state !== "found") return;
    const p = bl.toPrefill(r.product, CATS);
    const saved = await asOwner((tx) => intake.floorSave(tx, {
      userId: owner, condition: "new_with_tags",
      newProduct: { name: p.name!, brand: p.brand, category: p.category, model: p.model, description: p.description, retailCents: p.retailCents, upc: "012345678906" },
      size: p.size, color: p.color,
    }));
    const prod = await t.asService(async (tx) => (await tx`select name, brand, category, model, description, retail_cents, upc from products where id = ${saved.productId}`)[0]);
    expect(prod).toEqual({ name: "501 Original Fit Jeans", brand: "Levi's", category: "Jeans", model: "00501-0114", description: "Classic straight leg jeans.", retail_cents: 6950, upc: "012345678906" });
    // next time, her own catalog answers and nothing goes out
    calls = [];
    expect((await bl.lookupOnline(asOwner, "012345678906")).state).toBe("own");
    expect(calls).toHaveLength(0);
  });
});

describe("the add screen's action", () => {
  const ctxFor = (userId: string, role: string) => ({ userId, profile: { role, display_name: role }, canFin: false, isAdmin: false, db: <T,>(fn: (tx: import("@/lib/db").Tx) => Promise<T>) => t.asUser(userId, fn) });
  it("gives an inventory helper a prefill, and refuses a photographer without calling out", async () => {
    const { lookupBarcodeAction } = await import("@/app/(app)/add/actions");
    who.ctx = ctxFor(assistant, "inventory_assistant");
    const r = await lookupBarcodeAction("012345678907");
    expect(r).toMatchObject({ ok: true, data: { state: "found", prefill: { name: "501 Original Fit Jeans", category: "Jeans", retailCents: 6950 } } });
    calls = [];
    who.ctx = ctxFor(photographer, "photographer");
    const no = await lookupBarcodeAction("012345678908");
    expect(no.ok).toBe(false);
    expect(calls).toHaveLength(0);
    // a barcode she already has answers with her own product
    const own = await asOwner((tx) => inv.createProduct(tx, { name: "Mine", upc: "012345678909" }));
    who.ctx = ctxFor(owner, "owner");
    expect(await lookupBarcodeAction("012345678909")).toMatchObject({ ok: true, data: { state: "own", product: { id: own.id, name: "Mine" } } });
    expect(calls).toHaveLength(0);
  });
});
