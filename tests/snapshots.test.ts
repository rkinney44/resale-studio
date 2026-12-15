// Home's five questions, the daily snapshots behind "Is my backlog getting smaller?", day boundaries in other time zones,
// scheduled-job step isolation, and who may read which notice. Real database, controlled data, expectations worked out by hand in the comments.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { testDb } from "./helpers";

// The screens are rendered below on the server against the real database (not a browser test). Only the sign-in lookup and the
// browser-only router are replaced; everything after them, including row level security, is the real thing.
const who = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/auth", () => ({
  requireUser: async () => who.ctx, requireFin: async () => who.ctx, requireAdmin: async () => who.ctx, getCtx: async () => who.ctx,
  can: (c: { profile: { role: string } }) => c.profile.role !== "accountant",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {}, push() {}, replace() {} }), usePathname: () => "/" }));

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let dash: typeof import("@/server/dashboard");
let snaps: typeof import("@/server/snapshots");
let tasks: typeof import("@/server/tasks");
let inv: typeof import("@/server/inventory");
let notify: typeof import("@/server/notify");
let aging: typeof import("@/server/aging");
let time: typeof import("@/lib/time");
let owner: string, assistant: string, accountant: string;
const now = new Date();
const DAY = 86400000;
const raw = (d: string) => d;
let it_: string[] = []; // i1..i12 at index 0..11
let shelf: string;

beforeAll(async () => {
  process.env.CRON_SECRET = "test-cron-secret";
  t = await testDb("snapshots");
  core = await import("@/server/core"); dash = await import("@/server/dashboard"); snaps = await import("@/server/snapshots");
  tasks = await import("@/server/tasks"); inv = await import("@/server/inventory"); notify = await import("@/server/notify");
  aging = await import("@/server/aging"); time = await import("@/lib/time");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant"); accountant = await t.makeUser("accountant");
});

describe("an empty studio", () => {
  it("says so honestly and points the owner at first-run setup", async () => {
    const h = await t.asUser(owner, (tx) => dash.homeData(tx, { canFin: true, now }));
    expect(h.brandNew).toBe(true);
    expect(h.where.total).toBe(0);
    expect(h.backlog.now.backlogUnits).toBe(0);
    expect(h.metrics.find((m) => m.key === "cash")).toMatchObject({ value: { kind: "money", amount: null }, status: "incomplete" }); // unknown, not $0
    expect(h.metrics.find((m) => m.key === "gross_profit")!.value).toEqual({ kind: "money", amount: null });
    // Home sends the owner of an empty studio to the guided setup
    expect(await t.asUser(owner, (tx) => dash.firstRun(tx))).toEqual({ href: "/welcome", source: "welcome" });
    expect(await t.asUser(assistant, (tx) => dash.firstRun(tx))).toEqual({ href: "/recovery", source: "recovery" }); // setup is the owner's; a helper goes straight to work
  });
});

/*
 The studio, twelve pieces:
   i1 i2   product, in stock, bin A-01, photographed            cost 1000 each (verified)
   i3 i4   product, in stock, bin A-01, no photo                cost 1000 each (verified)
   i5      product, LISTED,   bin A-01, photographed            cost 2000 (estimated)
   i6      product, in stock, at the photo station, no photo    cost unknown
   i7      product, in stock, no shelf, no photo                cost unknown
   i8      NO product (quick name), in stock, no shelf, no photo cost unknown
   i9      product, SOLD with an open order, bin A-01           cost 1500 (verified), sold for 6000, fee 600, shipping 400
   i10     product, ON HOLD,  bin A-01                          cost 500 (verified)
   i11     product, MISSING,  last seen in A-01                 cost 700 (verified)
   i12     product, LISTED,   no shelf, photographed            cost 3000 (verified)
 One business expense of 500 today.
*/
describe("the five questions, on a studio counted by hand", () => {
  it("sets up the twelve pieces", async () => {
    await t.asUser(owner, async (tx) => {
      const product = (await tx`insert into products(name, brand, category) values ('Barn Jacket','Madewell','Jackets') returning id`)[0].id;
      shelf = (await tx`insert into locations(code, kind) values ('A-01','bin') returning id`)[0].id;
      const station = (await tx`insert into locations(code, kind, station_type) values ('PHOTO-1','station','photography') returning id`)[0].id;
      const a = await core.createItems(tx, { count: 11, productId: product, userId: owner });
      const quick = await core.createItems(tx, { count: 1, quickName: "Mystery bag", userId: owner });
      const p = a.map((x) => x.id);
      it_ = [p[0], p[1], p[2], p[3], p[4], p[5], p[6], quick[0].id, p[7], p[8], p[9], p[10]];
      const [i1, i2, i3, i4, i5, i6, , , i9, i10, i11, i12] = it_;
      await core.moveItems(tx, [i1, i2, i3, i4, i5, i9, i10, i11], shelf);
      await core.moveItems(tx, [i6], station);
      for (const id of [i1, i2, i5, i12]) await inv.addPhoto(tx, { itemId: id, storagePath: `photos/test/${id}.jpg`, userId: owner });
      for (const id of [i1, i2, i3, i4]) await core.setItemCost(tx, id, 1000, "verified", owner);
      await core.setItemCost(tx, i5, 2000, "estimated", owner);
      await core.setItemCost(tx, i9, 1500, "verified", owner);
      await core.setItemCost(tx, i10, 500, "verified", owner);
      await core.setItemCost(tx, i11, 700, "verified", owner);
      await core.setItemCost(tx, i12, 3000, "verified", owner);
      await tx`update items set status = 'listed' where id in ${tx([i5, i12])}`;
      await tx`update items set status = 'reserved' where id = ${i10}`;
      await tx`update items set status = 'missing' where id = ${i11}`;
      await core.recordSale(tx, { itemId: i9, grossCents: 6000, marketplaceFeeCents: 600, processingFeeCents: 0, shippingCostCents: 400, soldAt: now, order: { buyer: "Dana", shipBy: new Date(now.getTime() + 2 * DAY) } });
      await tx`insert into expenses(spent_on, category, amount_cents) values (app.today(), 'packaging', 500)`;
    });
  });

  it("1. What should I work on today? Counts and minutes cover the whole pile", async () => {
    const q = await t.asUser(owner, (tx) => tasks.buildQueue(tx, { canFin: true, now }));
    expect(q.counts.ship_orders).toBe(1);        // Dana's order
    expect(q.counts.photos).toBe(5);             // i3 i4 i6 i7 i8: not listed, no photo
    expect(q.counts.list).toBe(2);               // i1 i2: photographed, not listed
    expect(q.counts.shelve).toBe(3);             // i7 i8 i12 (i9 is sold, i10 on hold but shelved)
    expect(q.counts.costs).toBe(3);              // i6 i7 i8
    expect(q.counts.missing).toBe(1);            // i11
    // minutes with the default per-kind minutes: order 5 + photos 5x4 + listings 2x6 + shelving 3x1 + costs 3x2 + missing 5 = 51
    expect(q.totalMinutes).toBe(5 + 20 + 12 + 3 + 6 + 5);
    // entries: 1 order + 5 photos + 1 listing batch + 1 shelving batch + 1 cost batch + 1 missing = 10, and all of them are listed
    expect(q.totalEntries).toBe(10);
    expect(q.shownEntries).toBe(10);
    expect(q.entries[0].category).toBe("ship_orders");
  });

  it("2. Where is my inventory? Every piece counted once, and each count opens exactly that list", async () => {
    const h = await t.asUser(assistant, (tx) => dash.homeData(tx, { canFin: false, now }));
    const w = h.where;
    expect(w.onShelves).toBe(5);                 // i1 i2 i3 i4 i5
    expect(w.atStations).toBe(1);                // i6
    expect(w.stations).toEqual({ photography: 1, processing: 0, fulfillment: 0, other: 0 });
    expect(w.noShelf).toBe(3);                   // i7 i8 i12
    expect(w.free).toBe(9);                      // 5 + 1 + 3
    expect(w.soldWaiting).toBe(1);               // i9
    expect(w.onHold).toBe(1);                    // i10
    expect(w.missing).toBe(1);                   // i11
    expect(w.damaged === null || w.damaged === 0).toBe(true); // absent status: left out, never a made-up zero that hides a category
    expect(w.total).toBe(12);
    expect(w.onShelves + w.atStations + w.noShelf + w.soldWaiting + w.onHold + w.missing + (w.damaged ?? 0)).toBe(w.total);
    // the sold piece and its bin are on Home itself
    expect(h.toFetch.map((f) => [f.display_name, f.location_code])).toEqual([["Barn Jacket", "A-01"]]);
    // each Home count equals the total of the Inventory list its link opens
    const total = async (f: Parameters<typeof inv.searchItems>[1]) => (await t.asUser(assistant, (tx) => inv.searchItems(tx, f, { canFin: false }))).total;
    expect(await total({ place: "shelf" })).toBe(w.onShelves);
    expect(await total({ place: "noshelf" })).toBe(w.noShelf);
    expect(await total({ place: "station" })).toBe(w.atStations);
    expect(await total({ status: "waiting" })).toBe(w.soldWaiting);
    expect(await total({ status: "hold" })).toBe(w.onHold);
    expect(await total({ status: "missing" })).toBe(w.missing);
    expect(dash.WHERE_LINKS.soldWaiting).toBe("/inventory?status=waiting");
    // the search box: an item number finds the piece and its bin straight away
    const found = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "itm-9", limit: 5 }, { canFin: false }));
    expect(found.exact?.location_code).toBe("A-01");
  });

  it("3. Am I making money? One sale, worked by hand, with its completeness", async () => {
    const h = await t.asUser(owner, (tx) => dash.homeData(tx, { canFin: true, now }));
    const m = (k: string) => h.metrics.find((x) => x.key === k)!;
    // revenue 6000; gross profit 6000 - 1500 = 4500; after fee 600 and shipping 400 = 3500; after the 500 expense = 3000
    expect(m("sales").value).toEqual({ kind: "money", amount: 6000 });
    expect(m("gross_profit").value).toEqual({ kind: "money", amount: 4500 });
    expect(m("operating_profit").value).toEqual({ kind: "money", amount: 3000 });
    expect(m("gross_profit").status).toBe("verified");
    expect(m("operating_profit").status).toBe("verified");
    expect(m("operating_profit").reason).toBeNull();
    expect(h.money!.tiles.today.revenueCents).toBe(6000);
    // cash from records: no payouts, no dated purchases, 500 of expenses = -500; this month's cash flow is the same single entry
    expect(m("cash").value).toEqual({ kind: "money", amount: -500 });
    expect(m("cash").status).toBe("verified");
    expect(m("cash_flow").value).toEqual({ kind: "money", amount: -500 });
    // sell-through: 1 sold in 30 days / (10 on hand + that 1) = 9.09%
    expect(m("sell_through").value).toEqual({ kind: "percent", bp: 909 });
    expect(m("reconciliation").value).toEqual({ kind: "count", n: 0 });
    // every metric the directive lists is present, each with a status, and none says "verified" while giving a reason or the reverse
    expect(h.metrics.map((x) => x.key)).toEqual(["cash", "investment", "sales", "gross_profit", "operating_profit", "cash_flow", "sell_through", "marketplace", "supplier", "missing_costs", "reconciliation", "units", "listed", "aging", "storage"]);
    for (const x of h.metrics) expect(x.status === "verified" ? x.reason === null : !!x.reason, x.key).toBe(true);
  });

  it("4. How much money is tied up in inventory? Known cost, with the unknown ones named, never counted as zero", async () => {
    const h = await t.asUser(owner, (tx) => dash.homeData(tx, { canFin: true, now }));
    const m = h.metrics.find((x) => x.key === "investment")!;
    // on hand: i1-i8, i10, i12. Known: 4 x 1000 + 2000 + 500 + 3000 = 9500. Unknown: i6 i7 i8.
    expect(m.value).toEqual({ kind: "money", amount: 9500 });
    expect(m.status).toBe("incomplete");
    expect(m.reason).toMatch(/^3 of 10 pieces on hand have no cost yet/);
    expect(h.metrics.find((x) => x.key === "missing_costs")!.value).toEqual({ kind: "count", n: 3 });
    expect(h.counts.units).toBe(10);
    // storage: no bin has a capacity, so the honest status is incomplete, with the reason
    expect(h.metrics.find((x) => x.key === "storage")).toMatchObject({ status: "incomplete", reason: "No shelf or bin has a capacity set yet." });
  });

  it("5. Is my backlog getting smaller? Today's pile, counted once per piece", async () => {
    const b = (await t.asUser(assistant, (tx) => dash.homeData(tx, { canFin: false, now, fmtDay: raw }))).backlog;
    expect(b.now).toEqual({
      unitsOnHand: 10,   // i1-i8, i10, i12
      noShelf: 3,        // i7 i8 i12
      noPhotos: 5,       // i3 i4 i6 i7 i8
      noProduct: 1,      // i8
      unlistedReady: 2,  // i1 i2
      listed: 2,         // i5 i12
      ordersOpen: 1, openTasks: 0,
      backlogUnits: 8,   // the seven not listed yet (i1-i4, i6, i7, i8) plus i12 (listed, but no shelf)
    });
    expect(await t.asUser(assistant, async (tx) => (await inv.searchItems(tx, { needs: "backlog" }, { canFin: false })).total)).toBe(8);
    expect(await t.asUser(assistant, async (tx) => (await inv.searchItems(tx, { needs: "photos" }, { canFin: false })).total)).toBe(5);
    expect(await t.asUser(assistant, async (tx) => (await inv.searchItems(tx, { needs: "listing" }, { canFin: false })).total)).toBe(2);
    expect(await t.asUser(assistant, async (tx) => (await inv.searchItems(tx, { needs: "product" }, { canFin: false })).total)).toBe(1);
    // no history yet: nothing is compared and nothing is invented
    expect(b.week).toBeNull(); expect(b.month).toBeNull();
    expect(b.sentence).toMatch(/^Tracking start/);
    expect(b.points).toEqual([{ day: b.today, backlog: 8 }]);
  });

  it("floor roles get the five-question data with no money in it, and no financial query is made for them", async () => {
    const h = await t.asUser(assistant, (tx) => dash.homeData(tx, { canFin: false, now }));
    expect(h.money).toBeUndefined();
    expect(h.metrics.map((x) => x.key)).toEqual(["units", "listed", "aging", "storage"]);
    expect(JSON.stringify(h)).not.toMatch(/cents|cost|profit|revenue|amount/i);
    expect(h.backlog.costUnknown).toBeUndefined();
  });

  it("a sale with no known cost turns profit 'incomplete' and says why, instead of a bare number", async () => {
    await t.asUser(owner, (tx) => core.recordSale(tx, { itemId: it_[6], grossCents: 2000, marketplaceFeeCents: 0, processingFeeCents: 0, soldAt: now, noOrder: true })); // i7, cost unknown
    const h = await t.asUser(owner, (tx) => dash.homeData(tx, { canFin: true, now }));
    const g = h.metrics.find((x) => x.key === "gross_profit")!;
    expect(g.value).toEqual({ kind: "money", amount: 8000 - 1500 }); // 6000 + 2000 of sales, minus the only known cost
    expect(g.status).toBe("incomplete");
    expect(g.reason).toMatch(/1 sold item has no known cost/i);
    expect(h.metrics.find((x) => x.key === "operating_profit")!.status).toBe("incomplete");
    expect(h.metrics.find((x) => x.key === "marketplace")!.status).toBe("incomplete"); // a ranking by profit can change while a cost is missing
  });
});

// After the last test i7 has sold (shipped, no order): on hand is now nine pieces.
//   backlog now = i1 i2 i3 i4 i6 i8 (not listed) + i12 (no shelf) = 7; no shelf = i8 i12 = 2; no photos = i3 i4 i6 i8 = 4; cost unknown = i6 i8 = 2
describe("daily snapshots", () => {
  const today = async () => (await t.asService((tx) => tx`select app.today()::text as d`))[0].d as string;
  const rows = () => t.asService((tx) => tx`select s.*, s.day::text as d, c.cost_unknown_units from daily_snapshots s left join daily_snapshot_costs c on c.day = s.day order by s.day`);

  it("takes today's snapshot once, with every measure, and taking it again changes nothing", async () => {
    expect(await t.asService((tx) => snaps.takeSnapshot(tx))).toBe(true);
    const first = await rows();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ d: await today(), units_on_hand: 9, no_shelf: 2, no_photos: 4, no_product: 1, unlisted_ready: 2, listed: 2, orders_open: 1,
      cost_unknown_units: 2, open_tasks: 0, backlog_units: 7, items_added: 12, items_sold: 2 });
    expect(first[0].taken_at).not.toBeNull();
    expect(await t.asService((tx) => snaps.takeSnapshot(tx))).toBe(true);
    const second = await rows();
    expect(second).toHaveLength(1);
    const { taken_at: _a, ...x } = first[0], { taken_at: _b, ...y } = second[0];
    void _a; void _b;
    expect(y).toEqual(x);
  });

  it("from Home it is written at most once a day, by anyone signed in, and a floor account cannot read the cost column", async () => {
    expect(await t.asUser(assistant, (tx) => snaps.snapshotIfDue(tx))).toBe(false); // already taken today
    await t.asService((tx) => tx`delete from daily_snapshots`);
    expect(await t.asUser(assistant, (tx) => snaps.snapshotIfDue(tx))).toBe(true);
    expect(await t.asUser(assistant, (tx) => snaps.snapshotIfDue(tx))).toBe(false);
    expect(await t.asUser(owner, (tx) => snaps.takeSnapshot(tx))).toBe(false);      // a signed-in person never overwrites the day's row
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0].cost_unknown_units).toBe(2); // measured in full even though a floor account triggered it
    // the snapshot row is readable by everyone and holds no money; the cost count sits in its own table that only finance can read
    const mine = (await t.asUser(assistant, (tx) => tx`select * from daily_snapshots`))[0];
    expect(mine.backlog_units).toBe(7);
    expect(Object.keys(mine).join(" ")).not.toMatch(/cost|cents/);
    expect(await t.asUser(assistant, (tx) => tx`select * from daily_snapshot_costs`)).toHaveLength(0);
    expect((await t.asUser(owner, (tx) => tx`select * from daily_snapshot_costs`))[0].cost_unknown_units).toBe(2);
    expect((await t.asUser(accountant, (tx) => tx`select * from daily_snapshot_costs`))).toHaveLength(1);
    await expect(t.asUser(owner, (tx) => tx`insert into daily_snapshot_costs(day, cost_unknown_units) values (app.today() - 1, 1)`)).rejects.toThrow();
    // nobody signed in can write the table directly, or take a snapshot for another day
    await expect(t.asUser(owner, (tx) => tx`insert into daily_snapshots(day, backlog_units) values (app.today() - 1, 1)`)).rejects.toThrow();
    await expect(t.asUser(owner, (tx) => tx`update daily_snapshots set backlog_units = 0`)).rejects.toThrow();
    await expect(t.asUser(owner, async (tx) => snaps.takeSnapshot(tx, aging.addDays(await today(), -1)))).rejects.toThrow(/only be taken for today/);
  });

  it("a past day only ever gets the two exact measures; state is never made up; the future is refused", async () => {
    const d = aging.addDays(await today(), -2);
    await t.asService((tx) => snaps.takeSnapshot(tx, d));
    const r = (await rows()).find((x) => x.d === d)!;
    expect(r).toMatchObject({ items_added: 0, items_sold: 0, units_on_hand: null, no_shelf: null, no_photos: null, backlog_units: null, cost_unknown_units: null, taken_at: null }); // no cost row either
    await expect(t.asService(async (tx) => snaps.takeSnapshot(tx, aging.addDays(await today(), 1)))).rejects.toThrow(/has not happened yet/);
    await expect(t.asService((tx) => snaps.takeSnapshot(tx, "tomorrow"))).rejects.toThrow(/calendar day/);
  });

  it("the trend compares today with real snapshots from 7 and 30 days ago, in plain words", async () => {
    // simulate earlier days exactly as the daily job would have left them
    await t.asService(async (tx) => {
      await tx`delete from daily_snapshots where day < app.today()`;
      await tx`insert into daily_snapshots(day, backlog_units, taken_at) values (app.today() - 30, 49, now() - interval '30 days'), (app.today() - 7, 20, now() - interval '7 days'), (app.today() - 3, 12, now() - interval '3 days')`;
      await tx`insert into daily_snapshots(day, items_added, items_sold) values (app.today() - 5, 4, 1)`; // backfilled only: never a point on the line
    });
    const day = await today();
    const b = await t.asUser(assistant, (tx) => snaps.backlogTrend(tx, { canFin: false, fmtDay: raw }));
    expect(b.now.backlogUnits).toBe(7);
    expect(b.week).toEqual({ day: aging.addDays(day, -7), daysAgo: 7, backlog: 20, change: -13 });    // 7 - 20
    expect(b.month).toEqual({ day: aging.addDays(day, -30), daysAgo: 30, backlog: 49, change: -42 }); // 7 - 49
    expect(b.sentence).toBe("Your to-do pile is down 13 pieces since last week.");
    expect(b.points).toEqual([{ day: aging.addDays(day, -30), backlog: 49 }, { day: aging.addDays(day, -7), backlog: 20 }, { day: aging.addDays(day, -3), backlog: 12 }, { day, backlog: 7 }]);
    expect(b.trackingSince).toBe(aging.addDays(day, -30));
    // items added and sold in the last 7 days plus today: the backfilled day (4, 1) plus today's 12 added and 2 sold
    expect(b.flow).toEqual({ added: 16, sold: 3 });
    // the month comparison alone reads "down 42 pieces"
    expect(snaps.backlogSentence({ now: b.now, week: null, month: b.month, trackingSince: b.trackingSince }, raw)).toBe("Your to-do pile is down 42 pieces since a month ago.");
  });

  it("says 'up' just as plainly, and uses the nearest earlier real day when day 7 was never measured", async () => {
    await t.asService((tx) => tx`update daily_snapshots set backlog_units = 4 where day = app.today() - 7`);
    const up = await t.asUser(assistant, (tx) => snaps.backlogTrend(tx, { canFin: false, fmtDay: raw }));
    expect(up.sentence).toBe("Your to-do pile is up 3 pieces since last week."); // 7 - 4
    expect(up.sentence).not.toMatch(/behind|should|only|unfortunately|!/i);
    await t.asService(async (tx) => {
      await tx`delete from daily_snapshots where day = app.today() - 7`;
      await tx`insert into daily_snapshots(day, backlog_units, taken_at) values (app.today() - 9, 7, now()), (app.today() - 20, 99, now())`;
    });
    const day = await today();
    const near = await t.asUser(assistant, (tx) => snaps.backlogTrend(tx, { canFin: false, fmtDay: raw }));
    expect(near.week).toMatchObject({ day: aging.addDays(day, -9), daysAgo: 9, change: 0 }); // day 20 is outside the week window and is not used
    expect(near.sentence).toBe(`Your to-do pile is the same size as on ${aging.addDays(day, -9)}: 7 pieces.`);
    // the people who can see money also get the cost-unknown count now and a week ago; floor accounts do not
    await t.asService((tx) => tx`insert into daily_snapshot_costs(day, cost_unknown_units) values (app.today() - 9, 6)`);
    const fin = await t.asUser(owner, (tx) => snaps.backlogTrend(tx, { canFin: true, fmtDay: raw }));
    expect(fin.costUnknown).toEqual({ now: 2, weekAgo: 6 });
    expect(near.costUnknown).toBeUndefined();
  });

  it("with no history it says when tracking started and compares nothing", async () => {
    await t.asService(async (tx) => { await tx`delete from daily_snapshots`; await tx`delete from daily_snapshot_costs`; });
    const none = await t.asUser(assistant, (tx) => snaps.backlogTrend(tx, { canFin: false, fmtDay: raw }));
    expect(none.week).toBeNull(); expect(none.month).toBeNull(); expect(none.trackingSince).toBeNull();
    expect(none.sentence).toBe("Tracking starts today. A comparison will show up once there is a week of history.");
    await t.asService((tx) => snaps.takeSnapshot(tx));
    const started = await t.asUser(assistant, (tx) => snaps.backlogTrend(tx, { canFin: false, fmtDay: raw }));
    expect(started.trackingSince).toBe(await today());
    expect(started.sentence).toBe(`Tracking started on ${await today()}. A comparison will show up once there is a week of history.`);
    expect(started.points).toHaveLength(1); // today only: one real number, no line drawn from guesses
  });
});

describe("scheduled jobs: every step isolated and recorded", () => {
  const req = (auth?: string) => new Request("https://example.test/api/cron/daily", { headers: auth ? { authorization: auth } : {} });
  const jobRows = () => t.asService((tx) => tx`select step, ok, error, ms from job_runs order by id`);

  it("one failing step does not stop the others, and each result is written down", async () => {
    await t.asService((tx) => tx`delete from job_runs`);
    const ran: string[] = [];
    const steps = [
      { name: "first", run: async () => { ran.push("first"); return { n: 1 }; } },
      // writes something, then fails inside its own transaction: the write must vanish with it, and nothing else may be affected
      { name: "breaks", run: async (svc: import("@/server/notify").Service) => { ran.push("breaks"); return svc(async (tx) => { await tx`insert into supplies(name, on_hand) values ('half done', 1)`; throw new Error("the printer is on fire"); }); } },
      { name: "absent", run: async () => { ran.push("absent"); return notify.skip("nope.thing is not part of this build"); } },
      { name: "last", run: async (svc: import("@/server/notify").Service) => { ran.push("last"); return svc(async (tx) => ({ items: (await tx`select count(*)::int as n from items`)[0].n })); } },
    ];
    const res = await notify.handleCron(req("Bearer s3cret"), "daily", "s3cret", t.asService as never, now, steps);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(ran).toEqual(["first", "breaks", "absent", "last"]);
    expect(body).toMatchObject({ ok: true, kind: "daily", failed: ["breaks"] });
    expect(body.steps.map((s: { step: string; ok: boolean; skipped?: boolean }) => [s.step, s.ok, !!s.skipped])).toEqual([["first", true, false], ["breaks", false, false], ["absent", true, true], ["last", true, false]]);
    expect(body.steps[1].error).toBe("the printer is on fire");
    expect(body.steps[3].detail.items).toBeGreaterThan(0);
    const rows = await jobRows();
    expect(rows.map((r) => [r.step, r.ok])).toEqual([["first", true], ["breaks", false], ["absent", true], ["last", true]]);
    expect(rows[1].error).toBe("the printer is on fire");
    expect(await t.asService((tx) => tx`select 1 from supplies where name = 'half done'`)).toHaveLength(0);
    // the owner gets one quiet note; a floor account cannot see it; a second failing run the same day adds no second note
    await notify.handleCron(req("Bearer s3cret"), "daily", "s3cret", t.asService as never, now, steps);
    const note = await t.asService((tx) => tx`select audience, title from notifications where kind = 'job_failed'`);
    expect(note).toHaveLength(1);
    expect(note[0]).toMatchObject({ audience: "admin", title: "A background step didn't finish: breaks" });
    expect(await t.asUser(assistant, (tx) => tx`select 1 from notifications where kind = 'job_failed'`)).toHaveLength(0);
    expect(await t.asUser(owner, (tx) => tx`select 1 from notifications where kind = 'job_failed'`)).toHaveLength(1);
    const last = await t.asUser(owner, (tx) => notify.lastJobRun(tx, "cron-daily"));
    expect(last!.steps.map((s) => s.step)).toEqual(["first", "breaks", "absent", "last"]);
    expect(await t.asUser(assistant, (tx) => notify.lastJobRun(tx, "cron-daily"))).toBeNull(); // job history is for the owner and partners
  });

  it("when the reminders step itself fails the answer is an error, and the remaining steps still run", async () => {
    const ran: string[] = [];
    const steps = [{ name: "notices", run: async () => { throw new Error("boom"); } }, { name: "after", run: async () => { ran.push("after"); return null; } }];
    const res = await notify.handleCron(req("Bearer s3cret"), "weekly", "s3cret", t.asService as never, now, steps);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, failed: ["notices"] });
    expect(ran).toEqual(["after"]);
  });

  it("the secret is still enforced: without it no step runs and nothing is recorded", async () => {
    await t.asService((tx) => tx`delete from job_runs`);
    let ran = 0;
    const steps = [{ name: "never", run: async () => { ran++; return null; } }];
    for (const auth of [undefined, "", "Bearer", "Bearer wrong", "bearer s3cret", "Bearer s3cretX", "Basic s3cret"]) {
      expect((await notify.handleCron(req(auth), "daily", "s3cret", t.asService as never, now, steps)).status, String(auth)).toBe(401);
    }
    expect((await notify.handleCron(req("Bearer anything"), "daily", "", t.asService as never, now, steps)).status).toBe(503);
    expect(ran).toBe(0);
    expect(await jobRows()).toHaveLength(0);
  });

  it("the real daily route runs its whole list: reminders, helper end dates, holds, snapshot, cleanup, backup check, delivery, heartbeat", async () => {
    await t.asService((tx) => tx`delete from daily_snapshots`);
    const route = await import("@/app/api/cron/daily/route");
    expect((await route.GET(req("Bearer nope"))).status).toBe(401);
    const res = await route.GET(req("Bearer test-cron-secret"));
    expect(res.status).toBe(200);
    const body = await res.json();
    const names = body.steps.map((s: { step: string }) => s.step);
    expect(names).toEqual(["notices", "expire-helpers", "block-signins", "release-holds", "snapshot", "cleanup-uploads", "heic-copies", "backup-check", "deliver", "prune-job-log", "heartbeat"]);
    const step = (n: string) => body.steps.find((s: { step: string }) => s.step === n);
    expect(step("notices").ok).toBe(true);
    expect(step("snapshot")).toMatchObject({ ok: true, detail: { written: true } });
    expect(step("expire-helpers")).toMatchObject({ ok: true, detail: { turnedOff: 0 } });
    expect(await t.asService((tx) => tx`select 1 from daily_snapshots where day = app.today() and taken_at is not null`)).toHaveLength(1);
    // every step left a row, whatever its outcome
    expect((await jobRows()).map((r) => r.step)).toEqual(names);
  });
});

describe("screens, rendered on the server against the real database (not a browser test)", () => {
  const as = (userId: string, role: string, canFin: boolean) => { who.ctx = { userId, profile: { role, display_name: role === "owner" ? "Kaitlyn" : "Sam" }, canFin, isAdmin: role === "owner", db: <T,>(fn: (tx: never) => Promise<T>) => t.asUser(userId, fn as never) }; };
  const html = async (node: unknown) => renderToStaticMarkup((await node) as never);
  const sp = <T,>(v: T) => Promise.resolve(v);
  const order = (page: string, parts: string[]) => parts.map((p) => page.indexOf(p));

  it("Home answers the five questions in order, with everything else behind See more", async () => {
    as(owner, "owner", true);
    const page = await html((await import("@/app/(app)/page")).default({ searchParams: sp({}) }));
    const at = order(page, ["What should I work on today?", "Where is my inventory?", "Am I making money?", "How much money is tied up in inventory?", "Is my backlog getting smaller?", "See more", "All the numbers"]);
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(page).toContain("Sold. Go get it from:");
    expect(page).toContain("A-01");                               // the sold piece's bin, on Home itself
    expect(page).toContain("/inventory?status=waiting");
    expect(page).toContain("/inventory?place=noshelf");
    expect(page).toContain("Find an item");
    expect(page).toMatch(/Verified|Estimated|Incomplete/);
    expect(page).not.toContain("$0.00");                           // nothing unknown is ever shown as zero dollars
    expect(page).toMatch(/Tracking started on|Tracking starts today/);
  });

  it("a floor account's Home has questions 1, 2 and 5 and no money at all", async () => {
    as(assistant, "inventory_assistant", false);
    const page = await html((await import("@/app/(app)/page")).default({ searchParams: sp({}) }));
    const at = order(page, ["What should I work on today?", "Where is my inventory?", "Is my backlog getting smaller?"]);
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(page).not.toContain("Am I making money?");
    expect(page).not.toContain("tied up in inventory");
    expect(page).not.toMatch(/\$\d/);
    expect(page).not.toMatch(/profit|what you paid/i);
  });

  it("the sold list shows each bin large, and an item page offers one tap per missing detail", async () => {
    as(assistant, "inventory_assistant", false);
    const list = await html((await import("@/app/(app)/inventory/page")).default({ searchParams: sp({ status: "waiting" }) }));
    expect(list).toMatch(/data-testid="fetch-bin">A-01</);
    expect(list).toMatch(/data-testid="result-count">[^<]*1 item/);
    const all = await html((await import("@/app/(app)/inventory/page")).default({ searchParams: sp({}) }));
    expect(all).toMatch(/data-testid="result-count">/);
    const itemPage = (await import("@/app/(app)/inventory/[code]/page")).default;
    const quick = await html(itemPage({ params: sp({ code: "ITM-000012" }) }));  // i8: no shelf, no photo, no product
    expect(quick).toContain("3 things left for this piece");
    expect(quick).toContain('href="#where"'); expect(quick).toContain('href="/photo/ITM-000012"'); expect(quick).toContain('href="#product"');
    expect(quick).not.toMatch(/cost/i);                                           // a floor account is never asked about cost
    as(owner, "owner", true);
    const asOwner = await html(itemPage({ params: sp({ code: "ITM-000012" }) }));
    expect(asOwner).toContain("4 things left for this piece");
    expect(asOwner).toContain('href="#cost"');
    const sold = await html(itemPage({ params: sp({ code: "ITM-000008" }) }));    // i9: sold, in A-01
    expect(sold).toContain("Sold. Go get it from:");
    expect(sold).toMatch(/data-testid="item-location">A-01</);
    expect(sold).not.toContain("things left for this piece");                      // a sold piece only needs finding, and this one has its shelf
  });

  it("Work, minutes, Move It Along, Before I Buy, Heads Up and Products all render with their totals", async () => {
    as(owner, "owner", true);
    const work = await html((await import("@/app/(app)/work/page")).default({ searchParams: sp({}) }));
    expect(work).toContain("These totals cover the whole pile");
    expect(work).toContain("/work/minutes");
    const minutes = await html((await import("@/app/(app)/work/minutes/page")).default());
    expect(minutes).toContain("Photograph one item");
    const move = await html((await import("@/app/(app)/aging/page")).default({ searchParams: sp({ bucket: "0" }) }));
    expect(move).toMatch(/All \d+ in this range|Showing \d+ of the/);
    const buy = await html((await import("@/app/(app)/planning/page")).default({ searchParams: sp({ brand: "Madewell", category: "Jackets", qty: "5", cost: "50.00", price: "30.00" }) }));
    expect(buy).toContain("on hand, longest-waiting first");
    const heads = await html((await import("@/app/(app)/notifications/page")).default({ searchParams: sp({}) }));
    expect(heads).toContain("Heads Up");
    const settings = await html((await import("@/app/(app)/notifications/settings/page")).default());
    expect(settings).toContain("Morning job");
    const products = await html((await import("@/app/(app)/products/page")).default({ searchParams: sp({}) }));
    expect(products).toMatch(/1 product/);
    const liq = await html((await import("@/app/(app)/aging/liquidation/page")).default({ searchParams: sp({}) }));
    expect(liq).toContain("Side by side");
  });
});

describe("who may read a notice is decided by the database", () => {
  it("a floor account cannot read, mark, change or create finance and admin notices", async () => {
    await t.asService(async (tx) => {
      await tx`delete from notifications`;
      // written the way an older code path would: no audience given. The database assigns it from the kind.
      await tx`insert into notifications(kind, title, dedupe_key) values ('unreconciled', '4 bank lines waiting to be matched', 'a:1'), ('finance_exceptions', '2 transactions to review', 'a:2'),
               ('backup_overdue', 'No full backup in the last 7 days', 'a:3'), ('aged', '3 items just passed 60 days here', 'a:4'), ('shipping_deadlines', '1 order to ship today', 'a:5')`;
    });
    const kinds = async (u: string) => (await t.asUser(u, (tx) => tx`select kind from notifications order by kind`)).map((r) => r.kind);
    expect(await kinds(assistant)).toEqual(["aged", "shipping_deadlines"]);                                               // floor: no money, no housekeeping
    expect(await kinds(accountant)).toEqual(["aged", "finance_exceptions", "shipping_deadlines", "unreconciled"]);        // cleared for money, not an admin
    expect(await kinds(owner)).toEqual(["aged", "backup_overdue", "finance_exceptions", "shipping_deadlines", "unreconciled"]);
    // the app's own inbox and badge agree, with no filtering of their own
    expect((await t.asUser(assistant, (tx) => notify.inbox(tx, {}))).total).toBe(2);
    expect(await t.asUser(assistant, (tx) => notify.unreadCount(tx))).toBe(2);
    expect((await t.asUser(owner, (tx) => notify.inbox(tx, {}))).total).toBe(5);
    // even an update with no WHERE clause only reaches the rows the account may read
    expect((await t.asUser(assistant, (tx) => tx`update notifications set read_at = now()`)).count).toBe(2);
    expect((await t.asService((tx) => tx`select count(*)::int as n from notifications where read_at is not null`))[0].n).toBe(2);
    expect((await t.asUser(assistant, (tx) => tx`delete from notifications`)).count).toBe(0);
    // and it cannot plant one, either by naming the audience or by using a finance kind
    await expect(t.asUser(assistant, (tx) => tx`insert into notifications(kind, title, audience) values ('note', 'x', 'finance')`)).rejects.toThrow(/row-level security/);
    await expect(t.asUser(assistant, (tx) => tx`insert into notifications(kind, title) values ('unreconciled', 'x')`)).rejects.toThrow(/row-level security/);
    await expect(t.asService((tx) => tx`insert into notifications(kind, title, audience) values ('note', 'x', 'everyone')`)).rejects.toThrow(/audience/);
  });

  it("the weekly job files the bank notice for finance only, and flags double-selling notices as urgent", async () => {
    await t.asService(async (tx) => {
      await tx`delete from notifications`;
      await tx`insert into bank_transactions(posted_on, description, amount_cents, external_key) values (current_date, 'UNKNOWN DEPOSIT', 4200, 'aud-1')`;
      await tx`insert into tasks(kind, title, urgency) values ('delist', 'Take ITM-000009 down from Poshmark', 'urgent')`;
      await notify.runWeekly(tx, now);
      await notify.runDaily(tx, now);
    });
    const rows = await t.asService((tx) => tx`select to_jsonb(n) as n from notifications n`);
    const by = (k: string) => rows.map((r) => r.n as Record<string, unknown>).find((n) => n.kind === k)!;
    expect(by("unreconciled")).toMatchObject({ audience: "finance", title: "1 bank line waiting to be matched" });
    expect(by("sold_elsewhere").audience).toBe("all");
    if ("urgent" in by("sold_elsewhere")) { // the column belongs to the delivery work; when it exists the flag is set, and only on this kind
      expect(by("sold_elsewhere").urgent).toBe(true);
      expect(by("unreconciled").urgent).toBe(false);
    }
    expect((await t.asUser(assistant, (tx) => tx`select kind from notifications`)).map((r) => r.kind)).not.toContain("unreconciled");
    await t.asService((tx) => tx`delete from tasks where kind = 'delist'`);
  });
});

/*
 Day boundaries in two other zones. D is the UTC date three days ago; "now" for these tests is D 06:30 UTC.
   That instant is: the evening of D-1 in Los Angeles (22:30 or 23:30), 15:30 on D in Tokyo, just after midnight on D in Chicago.
 Three sales (in person, so each item is shipped at once):
   A  D-1 10:00 UTC  1000   LA: early on D-1 (her today)   Tokyo: 19:00 on D-1 (yesterday)   Chicago: before dawn on D-1 (yesterday)
   B  D-1 20:00 UTC  2000   LA: midday on D-1 (today)      Tokyo: 05:00 on D (today)         Chicago: afternoon of D-1 (yesterday)
   C  D   06:15 UTC  4000   LA: late evening D-1 (today)   Tokyo: 15:15 on D (today)         Chicago: 00:15 or 01:15 on D (today)
   O  D   06:00 UTC   500   (the order below) LA: evening of D-1 (today)   Tokyo: 15:00 on D (today)   Chicago: 00:00 or 01:00 on D (today)
 "Sales today":  LA A+B+C+O = 4 sales, 7500.  Tokyo B+C+O = 3 sales, 6500.  Chicago C+O = 2 sales, 4500.
 Its order is due D 10:00 UTC: "today" in Tokyo and Chicago, tomorrow in Los Angeles.
 Two items added ten days back, X at 06:30 UTC and Y at 16:00 UTC on day E:
   LA: X on E-1, Y on E.   Tokyo: X on E, Y on E+1.   Chicago: both on E.
*/
describe("one business time zone: day boundaries follow the owner's setting", () => {
  const D = new Date(now.getTime() - 3 * DAY).toISOString().slice(0, 10);
  const E = new Date(now.getTime() - 10 * DAY).toISOString().slice(0, 10);
  const at = (day: string, hm: string) => new Date(`${day}T${hm}:00Z`);
  const N = at(D, "06:30");
  let dueOrder: string;
  const setZone = async (zone: string) => {
    await t.asService((tx) => tx`update settings set value = value || ${tx.json({ timezone: zone })} where key = 'business'`);
    expect((await t.asService((tx) => tx`select app.tz() as z`))[0].z).toBe(zone);
  };

  it("sets up the sales, the order and the two dated items", async () => {
    await t.asUser(owner, async (tx) => {
      const items = await core.createItems(tx, { count: 6, quickName: "Zone test", userId: owner });
      const [a, b, c, o, x, y] = items.map((i) => i.id);
      await core.recordSale(tx, { itemId: a, grossCents: 1000, marketplaceFeeCents: 0, processingFeeCents: 0, soldAt: at(aging.addDays(D, -1), "10:00"), noOrder: true });
      await core.recordSale(tx, { itemId: b, grossCents: 2000, marketplaceFeeCents: 0, processingFeeCents: 0, soldAt: at(aging.addDays(D, -1), "20:00"), noOrder: true });
      await core.recordSale(tx, { itemId: c, grossCents: 4000, marketplaceFeeCents: 0, processingFeeCents: 0, soldAt: at(D, "06:15"), noOrder: true });
      dueOrder = (await core.recordSale(tx, { itemId: o, grossCents: 500, marketplaceFeeCents: 0, processingFeeCents: 0, soldAt: at(D, "06:00"), order: { buyer: "Zoe", shipBy: at(D, "10:00") } })).orderId!;
      await tx`update items set received_at = ${at(E, "06:30")}, created_at = ${at(E, "06:30")} where id = ${x}`;
      await tx`update items set received_at = ${at(E, "16:00")}, created_at = ${at(E, "16:00")} where id = ${y}`;
    });
  });

  // null = no row at all for that day: history never reaches back before the first piece existed
  const check = async (zone: string, want: { today: string; sales: number; revenue: number; dueToday: boolean; added: Record<string, number | null>; sold: Record<string, number> }) => {
    await setZone(zone);
    const h = await t.asUser(owner, (tx) => dash.homeData(tx, { canFin: true, now: N }));
    expect(time.tz(), "the app-wide zone follows the setting").toBe(zone);
    expect(h.backlog.today, `${zone} business day`).toBe(want.today);
    expect(h.money!.tiles.today.salesCount, `${zone} sales today`).toBe(want.sales);
    expect(h.money!.tiles.today.revenueCents, `${zone} revenue today`).toBe(want.revenue);
    const q = await t.asUser(owner, (tx) => tasks.buildQueue(tx, { canFin: true, now: N }));
    const e = q.entries.find((x) => x.key === `order:${dueOrder}`)!;
    expect(e.urgent, `${zone} order due today`).toBe(want.dueToday);
    expect(e.why).toBe(want.dueToday ? "Needs to ship today" : "A buyer is waiting");
    // snapshots: today's row is the owner's calendar day, and the per-day history is cut at her midnight
    await t.asService(async (tx) => { await tx`delete from daily_snapshots`; await snaps.takeSnapshot(tx); });
    const rows = await t.asService((tx) => tx`select day::text as d, items_added, items_sold, taken_at, extras from daily_snapshots order by day`);
    const todayRow = rows.find((r) => r.taken_at !== null)!;
    expect(todayRow.d).toBe(aging.localDay(new Date(), zone));
    expect(todayRow.extras).toMatchObject({ tz: zone });
    const get = (d: string, k: "items_added" | "items_sold") => rows.find((r) => r.d === d)?.[k] ?? null;
    for (const [d, n] of Object.entries(want.added)) expect(get(d, "items_added"), `${zone} added on ${d}`).toBe(n);
    for (const [d, n] of Object.entries(want.sold)) expect(get(d, "items_sold"), `${zone} sold on ${d}`).toBe(n);
    // the weekly chart's weeks start on her Monday midnight too
    const ranges = dash.weekRanges(N, 2, zone);
    expect(aging.localDay(ranges[1].from, zone)).toBe(ranges[1].start);
    expect(new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", hour: "numeric", hourCycle: "h23" }).format(ranges[1].from)).toMatch(/^Monday,? (0|24)/);
  };
  const p = (d: string, n: number) => aging.addDays(d, n);

  it("America/Los_Angeles: it is still yesterday there, so all three sales are today's and the order is due tomorrow", async () => {
    await check("America/Los_Angeles", { today: p(D, -1), sales: 4, revenue: 7500, dueToday: false,
      added: { [p(E, -1)]: 1, [E]: 1, [p(E, 1)]: 0 }, sold: { [p(D, -1)]: 4, [D]: 0 } }); // A, B, C and the order's item (D 06:00 UTC is still D-1 there)
  });

  it("Asia/Tokyo: the day turned over hours ago, so the first sale was yesterday and the order is due today", async () => {
    await check("Asia/Tokyo", { today: D, sales: 3, revenue: 6500, dueToday: true,   // B 2000 + C 4000 + the order's 500 (D 06:00 UTC is 15:00 on D)
      added: { [p(E, -1)]: null, [E]: 1, [p(E, 1)]: 1 }, sold: { [p(D, -1)]: 1, [D]: 3 } });
  });

  it("America/Chicago (the default) for comparison: only the sales after her midnight count", async () => {
    await check("America/Chicago", { today: D, sales: 2, revenue: 4500, dueToday: true, // C 4000 + the order's 500 (D 06:00 UTC is 00:00 or 01:00 on D)
      added: { [p(E, -1)]: null, [E]: 2, [p(E, 1)]: 0 }, sold: { [p(D, -1)]: 2, [D]: 2 } });
    time.setTz("America/Chicago");
  });
});
