import { beforeAll, describe, expect, it } from "vitest";
process.env.CRON_SECRET = "test-cron-secret";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let planning: typeof import("@/server/planning");
let notify: typeof import("@/server/notify");
let owner: string, partner: string, assistant: string;
const DAY = 86400000;
const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * DAY);
let productY: string, supplier: string, lotY: string, yIds: string[] = [];

beforeAll(async () => {
  t = await testDb("planning");
  core = await import("@/server/core"); planning = await import("@/server/planning"); notify = await import("@/server/notify");
  owner = await t.makeUser("owner"); partner = await t.makeUser("partner", { fin: true }); assistant = await t.makeUser("inventory_assistant");
  await t.asUser(owner, async (tx) => {
    supplier = (await tx`insert into suppliers(name) values ('Via Trading') returning id`)[0].id;
    productY = (await tx`insert into products(name, brand, category) values ('Thermal Top','Free People','Tops') returning id`)[0].id;
    // an older purchase, so it doesn't count toward this month's buying
    lotY = (await tx`insert into purchase_lots(supplier_id, purchase_date, merchandise_cents, qty_purchased, qty_received, status) values (${supplier}, current_date - 100, 20000, 20, 20, 'processed') returning id`)[0].id;
    const items = await core.createItems(tx, { count: 20, productId: productY, lotId: lotY, userId: owner });
    yIds = items.map((i) => i.id);
    await tx`update items set received_at = ${ago(100)} where id in ${tx(yIds)}`;
    await core.allocateLotCosts(tx, lotY, owner); // 1000 each
    // 13 sold inside the last 90 days: 3000 each, 300 in fees
    for (let i = 0; i < 13; i++) await core.recordSale(tx, { itemId: yIds[i], grossCents: 3000, marketplaceFeeCents: 300, processingFeeCents: 0, soldAt: ago(80 - i * 5), noOrder: true });
    await tx`insert into locations(code, kind, capacity) values ('B-01', 'bin', 20)`;
  });
});

const base = { qty: 5, totalCostCents: 5000, expectedPriceCents: 3000 };
const keys = (e: { warnings: { key: string }[] }) => e.warnings.map((w) => w.key).sort();

describe("before I buy", () => {
  it("says not enough history, without warnings, for something never sold before", async () => {
    const e = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { ...base, brand: "Nobody", category: "Hats" }, now));
    expect(e.matchedBy).toBe("brand_category");
    expect(e.similar.onHand).toBe(0);
    expect(e.velocityPerWeek).toBeNull(); expect(e.velocityNote).toMatch(/^Not enough history/);
    expect(e.recovery).toMatchObject({ weeks: null, note: "Not enough history" });
    expect(e.history).toMatchObject({ unitsBought: 0, unitsSold: 0, sellThroughBp: null, avgProfitCents: null, avgDaysToSell: null });
    expect(e.warnings).toEqual([]);
    const none = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, base, now));
    expect(none.matchedBy).toBe("none"); expect(none.recovery.note).toBe("Not enough history");
  });
  it("shows similar stock, history, supplier results and velocity for a known product", async () => {
    const e = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { ...base, productId: productY, supplierId: supplier }, now));
    expect(e.matchedBy).toBe("product");
    expect(e.similar).toMatchObject({ onHand: 7, avgAgeDays: 100, oldestDays: 100, unknownCostUnits: 0, knownCostCents: 7000 });
    expect(e.history).toMatchObject({ unitsBought: 20, unitsSold: 13, sellThroughBp: 6500, avgProfitCents: 3000 - 300 - 1000, profitSales: 13 });
    expect(e.history.avgDaysToSell).toBe(50); // sold 20, 25 ... 80 days after arriving: the average is 50
    expect(e.supplier).toMatchObject({ name: "Via Trading", unitsBought: 20, unitsSold: 13, sellThroughBp: 6500, avgProfitCents: 1700 });
    expect(e.velocityPerWeek).toBe(1); // 13 sold in 90 days = 1.01 a week
    expect(e.investment).toMatchObject({ costKnownCents: 7000, unitsCostUnknown: 0, units: 7 });
    expect(e.storage).toMatchObject({ capacity: 20, used: 0, free: 20, afterFree: 15 });
    expect(e.costEachCents).toBe(1000);
    expect(e.marginBp).toBe(6667);
    expect(e.warnings).toEqual([]);
  });
  it("estimates the capital recovery period from velocity and what similar sales actually kept", async () => {
    // 1.0 a week x 3000 x 90% kept after fees = 2700 a week
    const a = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { productId: productY, qty: 10, totalCostCents: 27000, expectedPriceCents: 3000 }, now));
    expect(a.recovery).toEqual({ weeks: 10, note: null, weeklyNetCents: 2700, netRateBp: 9000 });
    const b = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { productId: productY, qty: 10, totalCostCents: 27001, expectedPriceCents: 3000 }, now));
    expect(b.recovery.weeks).toBe(11);
  });
  it("warns about weak velocity only past the threshold", async () => {
    // 7 on hand, 1.0 a week. 19 more = 26 weeks: fine. 20 more = 27 weeks: weak.
    const fine = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { productId: productY, qty: 19, totalCostCents: 19000, expectedPriceCents: 3000 }, now));
    expect(keys(fine)).toEqual([]);
    const weak = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { productId: productY, qty: 20, totalCostCents: 20000, expectedPriceCents: 3000 }, now));
    expect(keys(weak)).toEqual(["velocity"]);
    expect(weak.warnings[0].text).toMatch(/about 27 weeks/);
  });
  it("warns about storage only when the purchase doesn't fit", async () => {
    const fits = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { ...base, brand: "Nobody", qty: 20, totalCostCents: 20000 }, now));
    expect(keys(fits)).toEqual([]);
    const over = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { ...base, brand: "Nobody", qty: 21, totalCostCents: 21000 }, now));
    expect(keys(over)).toEqual(["storage"]);
    expect(over.storage.afterFree).toBe(-1);
  });
  it("warns about margin only below the owner's target, and only the owner sets it", async () => {
    await expect(t.asUser(partner, (tx) => planning.savePurchasing(tx, { monthly_budget_cents: 1, target_margin_bp: 1, hard_limit: true }))).rejects.toThrow(/Only the owner/);
    await expect(t.asUser(assistant, (tx) => planning.savePurchasing(tx, { monthly_budget_cents: 1, target_margin_bp: 1, hard_limit: true }))).rejects.toThrow(/Only the owner/);
    const noTarget = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { brand: "Nobody", qty: 10, totalCostCents: 19000, expectedPriceCents: 2000 }, now));
    expect(keys(noTarget)).toEqual([]);
    await t.asUser(owner, (tx) => planning.savePurchasing(tx, { monthly_budget_cents: 50000, target_margin_bp: 5000, hard_limit: false }));
    const at = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { brand: "Nobody", qty: 10, totalCostCents: 10000, expectedPriceCents: 2000 }, now));
    expect(at.marginBp).toBe(5000); expect(keys(at)).toEqual([]);
    const under = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { brand: "Nobody", qty: 10, totalCostCents: 10010, expectedPriceCents: 2000 }, now));
    expect(under.marginBp).toBe(4995); expect(keys(under)).toEqual(["margin"]);
  });
  it("compares with the monthly budget without blocking anything; a hard limit is only a stronger notice", async () => {
    await t.asUser(owner, (tx) => tx`insert into purchase_lots(purchase_date, merchandise_cents, qty_purchased) values (current_date, 30000, 10)`);
    let e = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { brand: "Nobody", qty: 5, totalCostCents: 20000, expectedPriceCents: 9000 }, now));
    expect(e.budget).toEqual({ monthlyCents: 50000, spentCents: 30000, spentUnknown: 0, afterCents: 50000, overByCents: 0, hardLimit: false });
    await t.asUser(owner, (tx) => planning.savePurchasing(tx, { monthly_budget_cents: 50000, target_margin_bp: 5000, hard_limit: true }));
    e = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { brand: "Nobody", qty: 5, totalCostCents: 25000, expectedPriceCents: 20000 }, now));
    expect(e.budget).toMatchObject({ afterCents: 55000, overByCents: 5000, hardLimit: true });
    expect(e.warnings).toEqual([]); // still an evaluation, never a refusal
  });
  it("warns that inventory is already substantial at 10 similar pieces when there's no sales pace to go on", async () => {
    const jeans = await t.asUser(owner, async (tx) => {
      const p = (await tx`insert into products(name, brand, category) values ('Wide Leg','Madewell','Jeans') returning id`)[0].id as string;
      const made = await core.createItems(tx, { count: 9, productId: p, userId: owner });
      for (const m of made) await core.setItemCost(tx, m.id, 900, "verified", owner);
      return p;
    });
    const nine = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { ...base, brand: "madewell", category: "JEANS" }, now));
    expect(nine.similar.onHand).toBe(9); expect(keys(nine)).toEqual([]);
    await t.asUser(owner, async (tx) => { const m = await core.createItems(tx, { count: 1, productId: jeans, userId: owner }); await core.setItemCost(tx, m[0].id, 900, "verified", owner); });
    const ten = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { ...base, brand: "Madewell", category: "Jeans" }, now));
    expect(keys(ten)).toEqual(["substantial"]);
  });
  it("warns that inventory is substantial past 12 weeks of stock when the pace is known", async () => {
    // product Y: 1.0 a week. 12 on hand is 12 weeks (fine); 13 is past it.
    await t.asUser(owner, async (tx) => { const m = await core.createItems(tx, { count: 5, productId: productY, userId: owner }); for (const x of m) await core.setItemCost(tx, x.id, 1000, "verified", owner); });
    const twelve = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { productId: productY, qty: 1, totalCostCents: 1000, expectedPriceCents: 3000 }, now));
    expect(twelve.similar.onHand).toBe(12); expect(keys(twelve)).toEqual([]);
    await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, productId: productY, userId: owner }));
    const thirteen = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { productId: productY, qty: 1, totalCostCents: 1000, expectedPriceCents: 3000 }, now));
    expect(keys(thirteen)).toEqual(["substantial", "unknown_costs"]); // the newest one has no cost yet
    expect(thirteen.similar.unknownCostUnits).toBe(1);
  });
  it("rejects nonsense input kindly", async () => {
    await expect(t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { qty: 0, totalCostCents: 1, expectedPriceCents: 1 }, now))).rejects.toThrow(/how many/);
  });
});

describe("notifications", () => {
  const count = () => t.asService(async (tx) => (await tx`select count(*)::int as n from notifications`)[0].n as number);
  it("sets up one of everything worth a notice", async () => {
    await t.asUser(owner, async (tx) => {
      await core.recordSale(tx, { itemId: yIds[13], grossCents: 3000, marketplaceFeeCents: 0, processingFeeCents: 0, order: { buyer: "late", shipBy: ago(1) } });
      await tx`insert into tasks(kind, title, urgency, item_id) values ('delist', 'Take it down', 'urgent', ${yIds[13]})`;
      await tx`update items set status = 'missing' where id = ${yIds[14]}`;
      await tx`insert into bank_transactions(posted_on, description, amount_cents, external_key) values (current_date, 'MYSTERY', -500, 'b1')`;
      await tx`update purchase_lots set return_eligible = true, return_deadline = (now() at time zone 'America/Chicago')::date + 2 where id = ${lotY}`;
      const bin = (await tx`insert into locations(code, kind, capacity) values ('B-02', 'bin', 1) returning id`)[0].id;
      await core.moveItems(tx, [yIds[15], yIds[16]], bin);
      await tx`update items set received_at = ${ago(33)} where id = ${yIds[17]}`;
      await tx`insert into supplies(name, on_hand, low_at) values ('Poly mailers', 4, 10), ('Tape', 50, 5)`;
    });
  });
  it("creates each kind once, holds to the daily cap, and adds nothing on a second run", async () => {
    const cands = await t.asService(async (tx) => {
      const e = { now, tz: "America/Chicago", day: (await import("@/server/aging")).localDay(now), week: (await import("@/server/aging")).weekKey((await import("@/server/aging")).localDay(now)) };
      return {
        ship: await notify.genShipping(tx, e), sold: await notify.genSoldElsewhere(tx, e), returns: await notify.genReturns(tx, e), cap: await notify.genCapacity(tx, e),
        supplies: await notify.genSupplies(tx, e), missing: await notify.genMissing(tx, e), aged: await notify.genAged(tx, e), unrec: await notify.genUnreconciled(tx, e),
      };
    });
    expect(cands.ship[0].title).toBe("1 order past the ship-by date");
    expect(cands.sold[0].title).toMatch(/^1 sold item still listed/);
    expect(cands.returns.map((r) => r.dedupe_key)).toEqual([`return:${lotY}:2`]);
    expect(cands.cap.map((c) => c.dedupe_key.split(":")[0])).toEqual(["cap-bins"]);
    expect(cands.supplies.map((s) => s.title)).toEqual(["Running low: Poly mailers"]);
    expect(cands.missing[0].title).toBe("1 item marked missing");
    expect(cands.aged.length).toBeGreaterThanOrEqual(1);
    expect(cands.aged.some((a) => a.title === "1 item just passed 30 days here")).toBe(true);
    expect(cands.unrec[0].title).toBe("1 bank line waiting to be matched");

    const before = await count();
    const first = await t.asService((tx) => notify.runDaily(tx, now));
    const expected = 6 + cands.aged.length; // ship, sold, return, bin, supply, missing + aged
    expect(first.candidates).toBe(expected + 1); // + the daily summary
    expect(first.created).toBe(notify.DAILY_CAP + 1);
    expect(first.skippedByCap).toBe(expected - notify.DAILY_CAP);
    expect(await count()).toBe(before + notify.DAILY_CAP + 1);
    const second = await t.asService((tx) => notify.runDaily(tx, now));
    expect(second.created).toBe(0);
    expect(await count()).toBe(before + notify.DAILY_CAP + 1);
    const keysNow = await t.asService((tx) => tx`select dedupe_key from notifications where dedupe_key is not null`);
    expect(new Set(keysNow.map((k) => k.dedupe_key)).size).toBe(keysNow.length);
    // nothing in a notice mentions money
    const text = await t.asService((tx) => tx`select title, body from notifications`);
    for (const n of text) expect(`${n.title} ${n.body}`).not.toMatch(/\$/);
  });
  it("the weekly job dedupes too", async () => {
    const first = await t.asService((tx) => notify.runWeekly(tx, now));
    expect(first.created).toBeGreaterThanOrEqual(1); // weekly summary always; the bank notice if today's cap allows
    const second = await t.asService((tx) => notify.runWeekly(tx, now));
    expect(second.created).toBe(0);
    expect((await t.asService((tx) => tx`select count(*)::int as n from notifications where kind = 'weekly_summary'`))[0].n).toBe(1);
  });
  it("what the cap held back arrives the next day, and day-keyed notices repeat once per day only", async () => {
    const tomorrow = new Date(now.getTime() + DAY);
    // pretend today's notices were created yesterday, as they would have been
    await t.asService((tx) => tx`update notifications set created_at = created_at - interval '1 day'`);
    const next = await t.asService(async (tx) => ({ d: await notify.runDaily(tx, tomorrow), w: await notify.runWeekly(tx, tomorrow) }));
    expect(next.d.created).toBeGreaterThan(0);
    const again = await t.asService(async (tx) => ({ d: await notify.runDaily(tx, tomorrow), w: await notify.runWeekly(tx, tomorrow) }));
    expect(again.d.created + again.w.created).toBe(0);
    expect((await t.asService((tx) => tx`select count(*)::int as n from notifications where kind = 'unreconciled'`))[0].n).toBeLessThanOrEqual(2);
  });
  it("respects the owner's preferences", async () => {
    await t.asUser(owner, (tx) => notify.savePrefs(tx, { low_supplies: false, daily_summary: false }));
    await t.asService((tx) => tx`delete from notifications`);
    await t.asService((tx) => notify.runDaily(tx, now));
    const kinds = (await t.asService((tx) => tx`select distinct kind from notifications`)).map((k) => k.kind);
    expect(kinds).not.toContain("low_supplies"); expect(kinds).not.toContain("daily_summary");
    expect(kinds).toContain("shipping_deadlines");
    await expect(t.asUser(assistant, (tx) => notify.savePrefs(tx, { aged: false }))).rejects.toThrow();
    await t.asUser(owner, (tx) => notify.savePrefs(tx, { low_supplies: true, daily_summary: true }));
  });
  it("runs opportunistically for the owner at most once an hour", async () => {
    await t.asService((tx) => tx`delete from notifications`);
    const first = await t.asUser(owner, (tx) => notify.runIfDue(tx, now));
    expect(first).not.toBeNull(); expect(first!.created).toBeGreaterThan(0);
    expect(await t.asUser(owner, (tx) => notify.runIfDue(tx, new Date(now.getTime() + 59 * 60000)))).toBeNull();
    const later = await t.asUser(owner, (tx) => notify.runIfDue(tx, new Date(now.getTime() + 61 * 60000)));
    expect(later).not.toBeNull();
  });
  it("inbox: unread state, mark read, mark all read, and no bank notice for people who can't see money", async () => {
    await t.asService((tx) => tx`insert into notifications(kind, title, dedupe_key) values ('unreconciled', '2 bank lines waiting to be matched', 'unrec:test') on conflict do nothing`);
    const mine = await t.asUser(owner, (tx) => notify.inbox(tx, { canFin: true }));
    expect(mine.unread).toBe(mine.rows.length);
    expect(mine.rows.some((r) => r.kind === "unreconciled")).toBe(true);
    const theirs = await t.asUser(assistant, (tx) => notify.inbox(tx, { canFin: false }));
    expect(theirs.rows.some((r) => r.kind === "unreconciled")).toBe(false);
    await t.asUser(assistant, (tx) => notify.markRead(tx, theirs.rows[0].id));
    expect((await t.asUser(owner, (tx) => notify.inbox(tx, { canFin: true }))).unread).toBe(mine.unread - 1);
    await t.asUser(owner, (tx) => notify.markAllRead(tx));
    expect(await t.asUser(owner, (tx) => notify.unreadCount(tx, true))).toBe(0);
  });
  it("supplies: add, adjust, never below zero", async () => {
    const id = await t.asUser(assistant, (tx) => notify.saveSupply(tx, { name: "Boxes 8x6x4", onHand: 3, lowAt: 5, unit: "boxes" }));
    await t.asUser(assistant, (tx) => notify.adjustSupply(tx, id, -10));
    expect((await t.asUser(owner, (tx) => notify.listSupplies(tx))).find((s) => s.id === id)).toMatchObject({ on_hand: 0, low_at: 5, unit: "boxes" });
    await expect(t.asUser(owner, (tx) => notify.saveSupply(tx, { name: " ", onHand: 1, lowAt: 1 }))).rejects.toThrow(/name/);
  });
});

describe("scheduled jobs", () => {
  const req = (auth?: string) => new Request("https://example.test/api/cron/daily", { headers: auth ? { authorization: auth } : {} });
  it("rejects when the secret isn't configured, even if the caller sends an empty bearer", async () => {
    let ran = 0;
    const runner = async <T,>(fn: (tx: never) => Promise<T>) => { ran++; return t.asService(fn as never) as Promise<T>; };
    for (const auth of [undefined, "Bearer ", "Bearer undefined", "Bearer anything"]) {
      const r = await notify.handleCron(req(auth), "daily", "", runner as never);
      expect(r.status).toBe(503);
    }
    expect(ran).toBe(0);
  });
  it("rejects a missing or wrong secret and runs nothing", async () => {
    let ran = 0;
    const runner = async <T,>(fn: (tx: never) => Promise<T>) => { ran++; return t.asService(fn as never) as Promise<T>; };
    for (const auth of [undefined, "", "Bearer", "Bearer wrong", "bearer s3cret", "Bearer s3cretX", "Bearer s3cre", "s3cret", "Basic s3cret"]) {
      const r = await notify.handleCron(req(auth), "daily", "s3cret", runner as never);
      expect(r.status, String(auth)).toBe(401);
      expect((await r.json()).ok).toBe(false);
    }
    expect(ran).toBe(0);
    const ok = await notify.handleCron(req("Bearer s3cret"), "weekly", "s3cret", runner as never, now);
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body).toMatchObject({ ok: true, kind: "weekly", failed: [] });
    // wave 2: the job is a list of isolated steps, each in its own transaction and each recorded, so the runner is used more than once
    expect(body.steps.map((s: { step: string }) => s.step)).toEqual(["notices", "deliver", "heartbeat"]);
    expect(ran).toBeGreaterThanOrEqual(body.steps.length);
  });
  it("the real route handlers check the configured secret", async () => {
    const daily = await import("@/app/api/cron/daily/route");
    const weekly = await import("@/app/api/cron/weekly/route");
    expect((await daily.GET(req())).status).toBe(401);
    expect((await daily.GET(req("Bearer nope"))).status).toBe(401);
    expect((await weekly.GET(req("Bearer nope"))).status).toBe(401);
    const before = (await t.asService((tx) => tx`select count(*)::int as n from notifications`))[0].n;
    await t.asService((tx) => tx`delete from notifications where kind = 'daily_summary'`);
    const ok = await daily.GET(req("Bearer test-cron-secret"));
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body).toMatchObject({ ok: true, kind: "daily" });
    expect(body.created).toBeGreaterThanOrEqual(1);
    expect((await weekly.GET(req("Bearer test-cron-secret"))).status).toBe(200);
    expect(before).toBeGreaterThanOrEqual(0);
  });
});

// Wave 2: paging with real totals.
describe("paging and totals: inbox, similar pieces, pickers", () => {
  it("the inbox pages through 75 notices without repeats, and its totals cover all of them", async () => {
    await t.asService(async (tx) => {
      await tx`delete from notifications`;
      // 75 notices; five of them share one timestamp to the microsecond
      await tx`insert into notifications(kind, title, dedupe_key, created_at)
               select 'aged', 'Note ' || g, 'page:' || g, timestamptz '2026-02-01 09:00:00+00' + make_interval(mins => case when g > 70 then 70 else g end) from generate_series(1, 75) g`;
    });
    const seen: string[] = [];
    let before: string | null = null, pages = 0;
    do {
      const page: Awaited<ReturnType<typeof notify.inbox>> = await t.asUser(assistant, (tx) => notify.inbox(tx, { before }));
      expect(page.total).toBe(75); expect(page.unread).toBe(75);
      expect(page.rows.length).toBeLessThanOrEqual(notify.INBOX_PAGE);
      seen.push(...page.rows.map((r) => r.id));
      before = page.next; pages++;
    } while (before && pages < 10);
    expect(pages).toBe(3);                    // 30 + 30 + 15
    expect(seen).toHaveLength(75);
    expect(new Set(seen).size).toBe(75);
    await t.asUser(assistant, (tx) => notify.markRead(tx, seen[0]));
    const fresh = await t.asUser(assistant, (tx) => notify.inbox(tx, { unreadOnly: true }));
    expect(fresh.total).toBe(74); expect(fresh.unread).toBe(74);
  });

  it("similar pieces on hand: a page at a time, with the same total the evaluation reports", async () => {
    const pid = await t.asUser(owner, async (tx) => {
      const p = (await tx`insert into products(name, brand, category) values ('Pager Tee','Pagebrand','Tees') returning id`)[0].id as string;
      await core.createItems(tx, { count: 25, productId: p, userId: owner });
      return p;
    });
    const e = await t.asUser(owner, (tx) => planning.evaluatePurchase(tx, { productId: pid, qty: 1, totalCostCents: 100, expectedPriceCents: 500 }, now));
    expect(e.similar.onHand).toBe(25);
    const p1 = await t.asUser(owner, (tx) => planning.similarItems(tx, { productId: pid }));
    expect(p1.total).toBe(25); expect(p1.items).toHaveLength(planning.SIMILAR_PAGE); expect(p1.next).not.toBeNull();
    const p2 = await t.asUser(owner, (tx) => planning.similarItems(tx, { productId: pid }, { after: p1.next }));
    expect(p2.items).toHaveLength(5); expect(p2.next).toBeNull(); expect(p2.total).toBe(25);
    expect(new Set([...p1.items, ...p2.items].map((i) => i.id)).size).toBe(25);
    // the same set by brand and category, and nothing at all when there is nothing to match on
    expect((await t.asUser(owner, (tx) => planning.similarItems(tx, { brand: "pagebrand", category: "tees" }))).total).toBe(25);
    expect(await t.asUser(owner, (tx) => planning.similarItems(tx, {}))).toEqual({ items: [], total: 0, next: null });
    expect(JSON.stringify(p1)).not.toMatch(/cents|cost/i);
  });

  it("the product picker is bounded, says how many there are, narrows in the database, and never drops the chosen product", async () => {
    await t.asUser(owner, (tx) => tx`insert into products(name, brand) select 'Filler ' || g, 'Zed' from generate_series(1, 230) g`);
    const all = await t.asUser(owner, (tx) => planning.planningPickers(tx));
    expect(all.products).toHaveLength(planning.PICKER_CAP);
    expect(all.productsTotal).toBeGreaterThanOrEqual(232);         // 230 fillers, Thermal Top, Pager Tee
    const narrowed = await t.asUser(owner, (tx) => planning.planningPickers(tx, { q: "filler 22" }));
    expect(narrowed.productsTotal).toBe(12);                        // every word must match: Filler 22, Filler 122, Filler 220 to 229
    expect(narrowed.products).toHaveLength(12);
    const kept = await t.asUser(owner, (tx) => planning.planningPickers(tx, { q: "filler 22", keep: productY }));
    expect(kept.products[0].id).toBe(productY);
    expect(kept.products).toHaveLength(13);
  });
});
