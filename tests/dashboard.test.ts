import { beforeAll, describe, expect, it } from "vitest";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let reports: typeof import("@/server/reports");
let dash: typeof import("@/server/dashboard");
let tasks: typeof import("@/server/tasks");
let owner: string, assistant: string, fulfill: string;
const DAY = 86400000;
const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * DAY);
let ids: string[] = [];

beforeAll(async () => {
  t = await testDb("dashboard");
  core = await import("@/server/core"); reports = await import("@/server/reports");
  dash = await import("@/server/dashboard"); tasks = await import("@/server/tasks");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant"); fulfill = await t.makeUser("fulfillment_assistant");
});

describe("a brand-new account", () => {
  it("has honest empty numbers: unknown, not zero dollars", async () => {
    const h = await t.asUser(owner, (tx) => dash.homeData(tx, { canFin: true, now }));
    expect(h.brandNew).toBe(true);
    expect(h.money!.tiles.cash.netCents).toBeNull();
    expect(h.money!.tiles.receivables.cents).toBeNull();
    expect(h.money!.inventory.resaleEstimateCents).toBeNull();
    expect(h.money!.performance.avgProfit.cents).toBeNull();
    expect(h.money!.performance.avgDaysToSell.days).toBeNull();
    expect(h.money!.performance.turnover.perYear).toBeNull();
    expect(h.money!.performance.sellThrough.bp).toBeNull();
    expect(h.money!.performance.returnRate.bp).toBeNull();
    expect(h.storage.capacity).toBeNull();
    const q = await t.asUser(owner, (tx) => tasks.buildQueue(tx, { canFin: true, now }));
    expect(q.entries).toEqual([]);
  });
});

describe("dashboard metric formulas", () => {
  it("sets up ten items: three sold (one cost unknown, one refunded and returned), seven on hand", async () => {
    await t.asUser(owner, async (tx) => {
      const product = (await tx`insert into products(name, brand, category) values ('Wrap Dress','Lulus','Dresses') returning id`)[0].id;
      const items = await core.createItems(tx, { count: 10, productId: product, userId: owner });
      ids = items.map((i) => i.id);
      await tx`update items set received_at = ${ago(20)} where id in ${tx(ids)}`;
      await core.setItemCost(tx, ids[0], 1000, "verified", owner);
      await core.setItemCost(tx, ids[1], 1000, "verified", owner);
      for (const id of ids.slice(3)) await core.setItemCost(tx, id, 500, "verified", owner); // ids[2] stays unknown
      await core.recordSale(tx, { itemId: ids[0], grossCents: 3000, marketplaceFeeCents: 300, processingFeeCents: 0, shippingCostCents: 200, soldAt: ago(10), noOrder: true });
      const b = await core.recordSale(tx, { itemId: ids[1], grossCents: 2000, marketplaceFeeCents: 0, processingFeeCents: 0, soldAt: ago(5), noOrder: true });
      await core.recordRefund(tx, { saleId: b.saleId, amountCents: 2000, itemReturned: true, restock: false });
      await core.recordSale(tx, { itemId: ids[2], grossCents: 5000, marketplaceFeeCents: 0, processingFeeCents: 0, soldAt: ago(2), noOrder: true });
    });
  });

  it("average profit leaves out sales with unknown cost and says how many", async () => {
    const p = await t.asUser(owner, (tx) => dash.performance(tx, now));
    // A: 3000 - 300 - 200 - 1000 = 1500. B: refunded in full, item not restocked: 0 - 1000 = -1000. C: cost unknown, excluded.
    expect(p.avgProfit).toEqual({ cents: 250, sales: 2, excludedUnknownCost: 1 });
  });
  it("days to sell runs from received to sold", async () => {
    const p = await t.asUser(owner, (tx) => dash.performance(tx, now));
    expect(p.avgDaysToSell).toEqual({ days: 14.3, sales: 3 }); // (10 + 15 + 18) / 3
  });
  it("sell-through is sold in 30 days over on hand now plus sold in that window", async () => {
    const p = await t.asUser(owner, (tx) => dash.performance(tx, now));
    // on hand: seven never sold plus the returned one = 8. sold in window: 3.
    expect(p.sellThrough).toEqual({ bp: Math.round(30000 / 11), sold30: 3, onHand: 8 });
  });
  it("return rate counts sales with a returned item over all sales in 90 days", async () => {
    const p = await t.asUser(owner, (tx) => dash.performance(tx, now));
    expect(p.returnRate).toEqual({ bp: 3333, returned: 1, sales: 3 });
  });
  it("turnover annualizes 90 days of known cost of goods over inventory at known cost", async () => {
    const p = await t.asUser(owner, (tx) => dash.performance(tx, now));
    expect(p.turnover.cogs90Cents).toBe(2000); expect(p.turnover.inventoryCostCents).toBe(4500);
    expect(p.turnover.perYear).toBe(Math.round(((2000 * 365) / 90 / 4500) * 10) / 10);
    expect(p.turnover.reason).toBeNull();
  });
  it("turnover says not enough data when most on-hand costs are unknown", async () => {
    const p = await t.asUser(owner, async (tx) => {
      await tx`update item_costs set cost_cents = null, cost_status = 'unknown', method = null where item_id in ${tx(ids.slice(3, 9))}`;
      const r = await dash.performance(tx, now);
      await tx`update item_costs set cost_cents = 500, cost_status = 'verified', method = 'manual' where item_id in ${tx(ids.slice(3, 9))}`;
      return r;
    });
    expect(p.turnover.perYear).toBeNull(); expect(p.turnover.reason).toMatch(/on hand/);
  });
  it("weekly trend agrees with the one definition of profit in reports.summary", async () => {
    const trend = await t.asUser(owner, (tx) => dash.weeklyTrend(tx, now, 12));
    expect(trend.length).toBe(12);
    expect(trend.reduce((s, w) => s + w.sales, 0)).toBe(3);
    expect(trend.reduce((s, w) => s + w.added, 0)).toBe(10);
    expect(trend.reduce((s, w) => s + w.sold, 0)).toBe(2); // the returned one is back on hand
    // wave 2: weeks are Monday to Monday in the business time zone (not the server's clock), so the same ranges are used here
    const ranges = dash.weekRanges(now, 12);
    expect(ranges[11].from.getTime()).toBe(dash.weekStart(now).getTime());
    for (let i = 0; i < 12; i++) {
      const { from, to } = ranges[i];
      expect(trend[i].start).toBe(ranges[i].start);
      const s = await t.asUser(owner, (tx) => reports.summary(tx, { from, to }));
      expect(trend[i].revenueCents, `week ${i} revenue`).toBe(s.revenueCents);
      expect(trend[i].profitCents, `week ${i} profit`).toBe(s.contributionCents);
      expect(trend[i].unknownCostSales).toBe(s.unknownCostSales);
    }
    expect(trend.reduce((s, w) => s + w.revenueCents, 0)).toBe(3000 + 0 + 5000);
  });
  it("breakdowns group the same sales by brand and flag unknown costs", async () => {
    const b = await t.asUser(owner, (tx) => dash.breakdowns(tx));
    expect(b.brand).toEqual([{ label: "Lulus", sales: 3, revenueCents: 8000, profitCents: 1500 - 1000 + 5000, unknownCostSales: 1 }]);
    expect(b.channel[0].label).toBe("Not recorded");
    expect(b.show).toEqual([]);
  });
  it("money tiles: cash is unknown until something is entered, then net of what was entered", async () => {
    const before = await t.asUser(owner, (tx) => dash.moneyTiles(tx, now));
    expect(before.cash.netCents).toBeNull();
    expect(before.month.revenueCents).toBe(8000);
    expect(before.provisional).toBe(true);
    await t.asUser(owner, async (tx) => {
      await tx`insert into owner_equity(happened_on, kind, amount_cents) values (current_date, 'contribution', 50000)`;
      await tx`insert into expenses(spent_on, category, amount_cents) values (current_date, 'packaging', 1250)`;
      await tx`insert into bank_transactions(posted_on, description, amount_cents, external_key) values (current_date, 'POLY MAILERS', -1250, 'k1')`;
    });
    const after = await t.asUser(owner, (tx) => dash.moneyTiles(tx, now));
    expect(after.cash.netCents).toBe(50000 - 1250);
    expect(after.unreconciled).toBe(1);
    expect(after.month.operatingProfitCents).toBe(after.month.contributionCents - 1250);
  });
  it("storage counts capacity at the most specific level and reports items with no shelf", async () => {
    const s = await t.asUser(owner, async (tx) => {
      const shelf = (await tx`insert into locations(code, kind, capacity) values ('A-01','shelf', 50) returning id`)[0].id;
      const bin = (await tx`insert into locations(code, kind, capacity, parent_id) values ('A-01-01','bin', 2, ${shelf}) returning id`)[0].id;
      await tx`insert into locations(code, kind, capacity, parent_id) values ('A-01-02','bin', 10, ${shelf})`;
      await core.moveItems(tx, ids.slice(3, 6), bin);
      return dash.storageUse(tx);
    });
    expect(s.capacity).toBe(12);            // the two bins; the shelf's 50 is not added on top
    expect(s.used).toBe(3);
    expect(s.noShelf).toBe(5);              // 8 on hand, 3 shelved
    expect(s.overFull).toEqual([{ code: "A-01-01", capacity: 2, used: 3 }]);
  });
});

describe("floor roles", () => {
  it("get a home with no money in it, and it does not error", async () => {
    for (const u of [assistant, fulfill]) {
      const h = await t.asUser(u, (tx) => dash.homeData(tx, { canFin: false, now }));
      expect(h.money).toBeUndefined();
      expect(h.counts.units).toBe(8);
      expect(JSON.stringify(h)).not.toMatch(/cents|cost|profit|revenue/i);
    }
  });
  it("get nothing from the money functions even if they were called directly (row level security)", async () => {
    const p = await t.asUser(assistant, (tx) => dash.performance(tx, now));
    expect(p.avgProfit).toEqual({ cents: null, sales: 0, excludedUnknownCost: 0 });
    expect(p.turnover.cogs90Cents).toBe(0); expect(p.turnover.inventoryCostCents).toBe(0);
    const m = await t.asUser(assistant, (tx) => dash.moneyTiles(tx, now));
    expect(m.month.revenueCents).toBe(0); expect(m.cash.netCents).toBeNull(); expect(m.unreconciled).toBe(0);
  });
  it("get a work queue without the cost chores", async () => {
    const q = await t.asUser(assistant, (tx) => tasks.buildQueue(tx, { canFin: false, now }));
    expect(q.entries.length).toBeGreaterThan(0);
    expect(q.entries.some((e) => e.category === "costs")).toBe(false);
    expect(q.counts.costs).toBe(0);
  });
});

describe("work queue and sessions", () => {
  let overdueOrder: string, laterOrder: string;
  it("puts the overdue order first", async () => {
    await t.asUser(owner, async (tx) => {
      const later = await core.recordSale(tx, { itemId: ids[6], grossCents: 2500, marketplaceFeeCents: 0, processingFeeCents: 0, order: { buyer: "later", shipBy: new Date(now.getTime() + 3 * DAY) } });
      const over = await core.recordSale(tx, { itemId: ids[7], grossCents: 2500, marketplaceFeeCents: 0, processingFeeCents: 0, order: { buyer: "pat", shipBy: ago(1) } });
      overdueOrder = over.orderId!; laterOrder = later.orderId!;
      await tx`insert into tasks(kind, title, urgency) values ('custom', 'Call the box supplier', 'normal')`;
    });
    const q = await t.asUser(owner, (tx) => tasks.buildQueue(tx, { canFin: true, now }));
    expect(q.entries[0].key).toBe(`order:${overdueOrder}`);
    expect(q.entries[0].urgent).toBe(true);
    expect(q.entries[0].why).toMatch(/past/i);
    expect(q.entries.findIndex((e) => e.key === `order:${laterOrder}`)).toBeGreaterThan(0);
    expect(q.counts.ship_orders).toBe(2);
    expect(q.counts.photos).toBe(6);  // six unlisted on-hand items, none photographed
    expect(q.counts.shelve).toBe(3);  // five had no shelf; two of those just sold
    for (const e of q.entries) { expect(e.title).toBeTruthy(); expect(e.why).toBeTruthy(); expect(e.minutes).toBeGreaterThan(0); expect(e.href.startsWith("/")).toBe(true); }
    for (let i = 1; i < q.entries.length; i++) expect(q.entries[i].priority).toBeGreaterThanOrEqual(q.entries[i - 1].priority);
  });
  it("fits 15 minutes: urgent first, a mix after, never more than fits", async () => {
    const q = await t.asUser(owner, (tx) => tasks.buildQueue(tx, { canFin: true, now }));
    const picked = tasks.fitQueue(q.entries, 15);
    expect(picked[0].key).toBe(`order:${overdueOrder}`);
    expect(picked.reduce((s, e) => s + e.minutes, 0)).toBeLessThanOrEqual(15);
    expect(new Set(picked.map((e) => e.category)).size).toBeGreaterThan(1);
  });
  it("fitQueue arithmetic on a fixed list", () => {
    const e = (key: string, category: string, minutes: number, urgent: boolean, priority: number) =>
      ({ key, category, minutes, urgent, priority, title: key, why: "w", href: "/", units: 1, check: { t: "manual" } }) as import("@/server/tasks").QueueEntry;
    const list = [e("b1", "list", 6, false, 50), e("u-big", "ship_orders", 20, true, 0), e("a1", "photos", 4, false, 40), e("u1", "delist", 5, true, 1), e("a2", "photos", 4, false, 40), e("b2", "list", 6, false, 50), e("a3", "photos", 4, false, 40)];
    expect(tasks.fitQueue(list, 15).map((x) => x.key)).toEqual(["u1", "a1", "b1"]); // 5 + 4 + 6 = 15; the 20-minute one doesn't fit
    expect(tasks.fitQueue(list, 3)).toEqual([]);
    expect(tasks.fitQueue(list, 60).reduce((s, x) => s + x.minutes, 0)).toBe(49);
    expect(tasks.fitQueue(list, 60)[0].key).toBe("u-big");
  });
  it("uses the owner's own minutes when set", async () => {
    const q = await t.asUser(owner, async (tx) => {
      await tx`insert into settings(key, value) values ('task_minutes', '{"photo": 9}')`;
      const r = await tasks.buildQueue(tx, { canFin: true, now });
      await tx`delete from settings where key = 'task_minutes'`;
      return r;
    });
    expect(q.entries.find((e) => e.category === "photos")!.minutes).toBe(9);
  });
  it("runs a session: saves it, notices real changes, takes manual done, and reports the backlog before and after", async () => {
    const started = await t.asUser(owner, (tx) => tasks.startSession(tx, { userId: owner, minutes: 30, canFin: true, now }));
    expect(started.minutes).toBeLessThanOrEqual(30);
    let s = await t.asUser(owner, (tx) => tasks.getSession(tx, started.id, owner));
    expect(s.planned_minutes).toBe(30);
    expect(s.data.entries[0].key).toBe(`order:${overdueOrder}`);
    expect(s.data.before.ship_orders).toBe(2);
    // she ships the order on the Orders screen, then comes back
    await t.asUser(owner, (tx) => tx`update orders set status = 'shipped', shipped_at = now() where id = ${overdueOrder}`);
    s = await t.asUser(owner, (tx) => tasks.refreshSession(tx, { id: started.id, userId: owner, canFin: true }));
    const first = s.data.entries.find((e) => e.key === `order:${overdueOrder}`)!;
    expect(first.state).toBe("done"); expect(first.auto).toBe(true);
    const todo = s.data.entries.find((e) => e.category === "other" && e.state === "pending")!;
    expect(todo).toBeTruthy();
    s = await t.asUser(owner, (tx) => tasks.markEntry(tx, { id: started.id, userId: owner, key: todo.key, state: "done" }));
    expect((await t.asUser(owner, (tx) => tx`select status from tasks where title = 'Call the box supplier'`))[0].status).toBe("done");
    const skip = s.data.entries.find((e) => e.state === "pending")!;
    s = await t.asUser(owner, (tx) => tasks.markEntry(tx, { id: started.id, userId: owner, key: skip.key, state: "skipped" }));
    s = await t.asUser(owner, (tx) => tasks.endSession(tx, { id: started.id, userId: owner, canFin: true, now: new Date(now.getTime() + 20 * 60000) }));
    expect(s.completed).toBe(2);
    const sum = tasks.summarize(s);
    expect(sum.done.length).toBe(2); expect(sum.skipped.length).toBe(1); expect(sum.minutesWorked).toBe(20);
    expect(sum.backlog.find((b) => b.category === "ship_orders")).toMatchObject({ before: 2, after: 1 });
    expect(sum.backlog.find((b) => b.category === "other")).toMatchObject({ before: 1, after: 0 });
    const hist = await t.asUser(owner, (tx) => tasks.sessionHistory(tx, owner));
    expect(hist.totals).toMatchObject({ sessions: 1, completed: 2 });
    // sessions are private to the person
    await expect(t.asUser(assistant, (tx) => tasks.getSession(tx, started.id, assistant))).rejects.toThrow(/wasn't found/);
  });
  it("lets a floor user run a session too", async () => {
    const st = await t.asUser(fulfill, (tx) => tasks.startSession(tx, { userId: fulfill, minutes: 15, canFin: false, now }));
    expect(st.entries).toBeGreaterThan(0);
    await expect(t.asUser(fulfill, (tx) => tasks.startSession(tx, { userId: fulfill, minutes: 2, canFin: false }))).rejects.toThrow(/between 5 minutes/);
  });
});

// Wave 2: no number on Home or Work may be the size of a page. Everything here is added on top of whatever the tests above left,
// so each expectation is the difference the new rows must make.
describe("totals cover the whole pile, whatever a page shows", () => {
  it("lets the owner set her own minutes, and blank goes back to the default", async () => {
    await expect(t.asUser(owner, (tx) => tasks.saveMinutes(tx, { photo: "0" }))).rejects.toThrow(/between 1 and 240/);
    await expect(t.asUser(owner, (tx) => tasks.saveMinutes(tx, { photo: "2.5" }))).rejects.toThrow(/whole number/);
    expect((await t.asUser(owner, (tx) => tasks.saveMinutes(tx, { photo: "9", shelve: "" }))).photo).toBe(9);
    expect((await t.asUser(owner, (tx) => tasks.getMinutes(tx))).shelve).toBe(tasks.DEFAULT_MINUTES.shelve);
    await expect(t.asUser(assistant, (tx) => tasks.saveMinutes(tx, { photo: "3" }))).rejects.toThrow(/owner/i); // settings belong to the owner and partners
    expect(await t.asUser(owner, (tx) => tasks.saveMinutes(tx, {}))).toEqual(tasks.DEFAULT_MINUTES);
  });

  it("queue counts, minutes and entry totals include every row, while the list shows at most 40 per kind", async () => {
    const q0 = await t.asUser(owner, (tx) => tasks.buildQueue(tx, { canFin: true, now }));
    await t.asUser(owner, async (tx) => {
      await core.createItems(tx, { count: 130, quickName: "Bulk tee", userId: owner }); // no shelf, no photo, no product, cost unknown
      await tx`insert into tasks(kind, title) select 'custom', 'Reminder ' || g from generate_series(1, 55) g`;
    });
    const q1 = await t.asUser(owner, (tx) => tasks.buildQueue(tx, { canFin: true, now }));
    // counts: +130 photos, +130 to shelve, +130 costs, +55 to-dos
    expect(q1.counts.photos - q0.counts.photos).toBe(130);
    expect(q1.counts.shelve - q0.counts.shelve).toBe(130);
    expect(q1.counts.costs - q0.counts.costs).toBe(130);
    expect(q1.counts.other - q0.counts.other).toBe(55);
    // minutes at the default rates: 130 x 4 (photo) + 130 x 1 (shelve) + 130 x 2 (cost) + 55 x 5 (to-do) = 520 + 130 + 260 + 275 = 1185
    expect(q1.totalMinutes - q0.totalMinutes).toBe(1185);
    expect(q1.minutesByCategory.photos - q0.minutesByCategory.photos).toBe(520);
    // the list itself is capped per kind and says so through shownEntries / totalEntries
    for (const c of ["photos", "other"] as const) expect(q1.entries.filter((e) => e.category === c).length).toBe(40);
    expect(q1.entries.filter((e) => e.category === "shelve").reduce((s, e) => s + e.units, 0)).toBe(40); // 40 items in batches of 10
    const batches = (n: number) => Math.ceil(n / 10);
    expect(q1.totalEntries - q0.totalEntries).toBe(130 + 55 + (batches(q1.counts.shelve) - batches(q0.counts.shelve)) + (batches(q1.counts.costs) - batches(q0.counts.costs)));
    expect(q1.shownEntries).toBe(q1.entries.length);
    expect(q1.shownEntries).toBeLessThan(q1.totalEntries);
    // the old behavior summed only the listed entries; the full total must be larger than that
    expect(q1.totalMinutes).toBeGreaterThan(q1.entries.reduce((s, e) => s + e.minutes, 0));
    // a floor account gets the same counts minus the cost chores, and still no money
    const qf = await t.asUser(assistant, (tx) => tasks.buildQueue(tx, { canFin: false, now }));
    expect(qf.counts.photos).toBe(q1.counts.photos);
    expect(qf.totalMinutes).toBe(q1.totalMinutes - q1.minutesByCategory.costs);
  });

  it("her own to-do list shows a page and the real total", async () => {
    const total = await t.asUser(owner, (tx) => tasks.openTodosTotal(tx));
    expect(total).toBeGreaterThanOrEqual(55);
    expect((await t.asUser(owner, (tx) => tasks.openTodos(tx))).length).toBe(50);
    expect((await t.asUser(owner, (tx) => tasks.openTodos(tx, 500))).length).toBe(total);
  });

  it("Home's unit counts and backlog see all of them too", async () => {
    const h = await t.asUser(assistant, (tx) => dash.homeData(tx, { canFin: false, now }));
    expect(h.where.noShelf).toBeGreaterThanOrEqual(130);
    expect(h.backlog.now.noProduct).toBe(130);        // only the bulk tees have no product in this file
    expect(h.backlog.now.backlogUnits).toBeGreaterThanOrEqual(130);
    expect(h.counts.noPhotos).toBe(h.backlog.now.noPhotos); // Home and the work queue use one rule for "needs photos"
    const q = await t.asUser(assistant, (tx) => tasks.buildQueue(tx, { canFin: false, now }));
    expect(q.counts.photos).toBe(h.backlog.now.noPhotos);
    expect(q.counts.shelve).toBe(h.backlog.now.noShelf);
  });

  it("a top-five list says how many groups it was cut from", async () => {
    const b0 = await t.asUser(owner, (tx) => dash.breakdowns(tx));
    await t.asUser(owner, async (tx) => {
      for (let i = 1; i <= 7; i++) {
        const p = (await tx`insert into products(name, brand, category) values (${`Tee ${i}`}, ${`Brand ${i}`}, ${`Cat ${i}`}) returning id`)[0].id;
        const item = (await core.createItems(tx, { count: 1, productId: p, userId: owner }))[0];
        await core.setItemCost(tx, item.id, 100, "verified", owner);
        await core.recordSale(tx, { itemId: item.id, grossCents: 1000 * i, marketplaceFeeCents: 0, processingFeeCents: 0, soldAt: now, noOrder: true });
      }
    });
    const b = await t.asUser(owner, (tx) => dash.breakdowns(tx));
    expect(b.brand).toHaveLength(5);                              // the list is still five rows
    expect(b.groups.brand - b0.groups.brand).toBe(7);             // and it knows there are seven more brands than before
    expect(b.groups.category - b0.groups.category).toBe(7);
    expect(b.allSales - b0.allSales).toBe(7);
    expect(b.groups.brand).toBeGreaterThan(b.brand.length);
    expect(b.brand.find((r) => r.label === "Brand 7")).toMatchObject({ sales: 1, profitCents: 6900 }); // 7000 - 100
    expect(b.brand.some((r) => r.label === "Brand 1")).toBe(false);            // 900 of profit: real, but not in the top five
  });

  it("session history pages are stable and the totals cover every session", async () => {
    const helper = await t.makeUser("photographer");
    await t.asService(async (tx) => {
      // 25 finished sessions, two of them started in the very same microsecond
      await tx`insert into work_sessions(user_id, planned_minutes, started_at, ended_at, completed)
               select ${helper}, 30, timestamptz '2026-01-01 12:00:00+00' + make_interval(mins => case when g = 25 then 24 else g end), timestamptz '2026-01-01 13:00:00+00' + make_interval(mins => g), 2
               from generate_series(1, 25) g`;
    });
    const seen: string[] = [];
    let before: string | null = null, pages = 0;
    do {
      const page: Awaited<ReturnType<typeof tasks.sessionHistory>> = await t.asUser(helper, (tx) => tasks.sessionHistory(tx, helper, 10, before));
      expect(page.totals).toMatchObject({ sessions: 25, completed: 50 });
      seen.push(...page.sessions.map((s) => s.id));
      before = page.next; pages++;
    } while (before && pages < 10);
    expect(pages).toBe(3);                         // 10 + 10 + 5
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);           // nothing repeated, nothing skipped, even across the tie
    expect((await t.asUser(helper, (tx) => tasks.sessionHistory(tx, helper, 10, "not a cursor"))).sessions).toHaveLength(10); // a bad cursor is ignored, never an error
  });
});
