import { beforeAll, describe, expect, it } from "vitest";
import { testDb, denied } from "./helpers";
import { allocate, bp, fmtCents, parseCents } from "@/lib/money";
import { classifyScan } from "@/lib/codes";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let reports: typeof import("@/server/reports");
let owner: string, assistant: string, accountant: string, fulfill: string;

beforeAll(async () => {
  t = await testDb("core");
  core = await import("@/server/core"); reports = await import("@/server/reports");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  accountant = await t.makeUser("accountant"); fulfill = await t.makeUser("fulfillment_assistant");
});

describe("money", () => {
  it("parses and formats without floats", () => {
    expect(parseCents("$1,234.50")).toBe(123450); expect(parseCents("12")).toBe(1200); expect(parseCents("0.07")).toBe(7);
    expect(parseCents("")).toBeNull(); expect(parseCents("abc")).toBeNull(); expect(parseCents("1.999")).toBeNull();
    expect(fmtCents(123450)).toBe("$1,234.50"); expect(fmtCents(null)).toBe("—"); expect(fmtCents(0)).toBe("$0.00");
    expect(bp(1999, 800)).toBe(160); // 8% of $19.99 = 159.92 cents, rounds to 160
  });
  it("allocates exactly", () => {
    expect(allocate(10000, [1, 1, 1])).toEqual([3334, 3333, 3333]);
    expect(allocate(100, [1, 1, 1]).reduce((a, b) => a + b)).toBe(100);
    expect(allocate(1000, [3000, 1000])).toEqual([750, 250]);
    for (const n of [1, 7, 99, 100, 333]) expect(allocate(123457, Array(n).fill(1)).reduce((a, b) => a + b)).toBe(123457);
  });
  it("classifies codes", () => {
    expect(classifyScan("itm-42")).toEqual({ kind: "item", value: "ITM-000042" });
    expect(classifyScan("LOC:a-03-02")).toEqual({ kind: "location", value: "A-03-02" });
    expect(classifyScan("A-03-02").kind).toBe("location");
    expect(classifyScan("012345678905").kind).toBe("upc");
    expect(classifyScan("ITM-1234567").value).toBe("ITM-1234567");
  });
});

describe("acceptance: batch of 100, unique IDs, locations", () => {
  let productId: string, lotId: string, items: { id: string; item_code: string }[];
  it("creates 100 individual records from one batch purchase with 100 distinct IDs", async () => {
    await t.asUser(owner, async (tx) => {
      productId = (await tx`insert into products(name, brand, retail_cents) values ('Wrap Dress','Lulus', 6800) returning id`)[0].id;
      const sizes = ["S", "M", "L", "XL"]; const lines = [];
      for (const s of sizes) lines.push({ variantId: (await tx`insert into variants(product_id, size, color) values (${productId}, ${s}, 'Sage') returning id`)[0].id as string, qty: 25 });
      lotId = (await tx`insert into purchase_lots(merchandise_cents, shipping_cents, tax_cents, discount_cents, qty_purchased, cost_basis) values (150000, 4567, 9000, 2000, 100, 'verified') returning id`)[0].id;
      items = await core.createBatch(tx, { productId, lotId, lines, userId: owner });
    });
    expect(items.length).toBe(100);
    expect(new Set(items.map((i) => i.item_code)).size).toBe(100);
    expect(items[0].item_code).toMatch(/^ITM-\d{6}$/);
  });
  it("prevents duplicate inventory IDs and never reuses one", async () => {
    await expect(t.asUser(owner, (tx) => tx`insert into items(item_seq) values (1)`)).rejects.toThrow(/duplicate|unique/i);
    await expect(t.asUser(owner, (tx) => tx`delete from items where id = ${items[0].id}`)).rejects.toThrow(/permanent/i);
    const next = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "one more" }));
    expect(next[0].item_code).toBe("ITM-000101");
  });
  it("allocates landed cost exactly and keeps unknown separate from zero", async () => {
    const r = await t.asUser(owner, (tx) => core.allocateLotCosts(tx, lotId, owner));
    expect(r.totalCents).toBe(150000 + 4567 + 9000 - 2000);
    const rows = await t.asUser(owner, (tx) => tx`select c.cost_cents, c.cost_status from item_costs c join items i on i.id = c.item_id where i.lot_id = ${lotId}`);
    expect(rows.reduce((s, x) => s + x.cost_cents, 0)).toBe(161567);
    expect(Math.max(...rows.map((x) => x.cost_cents)) - Math.min(...rows.map((x) => x.cost_cents))).toBeLessThanOrEqual(1);
    const loose = await t.asUser(owner, (tx) => tx`select c.cost_cents, c.cost_status from item_costs c join items i on i.id = c.item_id where i.item_code = 'ITM-000101'`);
    expect(loose[0]).toEqual({ cost_cents: null, cost_status: "unknown" });
    await expect(t.asUser(owner, (tx) => tx`update item_costs set cost_cents = 0 where cost_status = 'unknown'`)).rejects.toThrow(/check/i);
  });
  it("scans an item into a bin and keeps movement history", async () => {
    await t.asUser(assistant, async (tx) => {
      const loc = (await tx`insert into locations(code, kind, capacity) values ('A-03-02','bin',40) returning id`)[0].id;
      const hit = await core.resolveScan(tx, "itm-5");
      expect(hit.kind).toBe("item");
      const bin = await core.resolveScan(tx, "LOC:A-03-02");
      expect(bin.id).toBe(loc);
      expect(await core.moveItems(tx, [hit.id!], bin.id!)).toBe(1);
      const m = await tx`select to_location_id, moved_by from item_movements where item_id = ${hit.id!}`;
      expect(m[0].to_location_id).toBe(loc); expect(m[0].moved_by).toBe(assistant);
    });
  });
});

describe("acceptance: sales, profit, refunds, double selling", () => {
  let whatnot: string, ebay: string;
  const item = (code: string) => t.asUser(owner, async (tx) => (await tx`select id from items where item_code = ${code}`)[0].id as string);
  it("records a sale and calculates actual item profit", async () => {
    const id = await item("ITM-000001");
    await t.asUser(owner, async (tx) => {
      whatnot = (await tx`update channels set fee_percent_bp = 800, processing_percent_bp = 290, processing_fixed_cents = 30, enabled = true where key = 'whatnot' returning id`)[0].id;
      ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
      await tx`insert into listings(item_id, channel_id, status, price_cents) values (${id}, ${ebay}, 'active', 4500), (${id}, ${whatnot}, 'active', 4500)`;
      const r = await core.recordSale(tx, { itemId: id, channelId: whatnot, grossCents: 4000, shippingChargedCents: 500, marketplaceFeeCents: 320, processingFeeCents: 161, shippingCostCents: 450, order: { externalOrderId: "WN-1", buyer: "sam" } });
      expect(r.delistTasks).toBe(1); expect(r.cogsKnown).toBe(true);
      const p = (await tx`select * from v_sale_profit where sale_id = ${r.saleId}`)[0];
      const cost = (await tx`select cost_cents from item_costs where item_id = ${id}`)[0].cost_cents;
      expect(Number(p.profit_cents)).toBe(4000 + 500 - 320 - 161 - 450 - cost);
      expect((await tx`select status from listings where item_id = ${id} and channel_id = ${ebay}`)[0].status).toBe("delist_needed");
      expect((await tx`select urgency from tasks where item_id = ${id} and kind = 'delist'`)[0].urgency).toBe("urgent");
    });
  });
  it("refuses to sell the same item twice", async () => {
    const id = await item("ITM-000001");
    await expect(t.asUser(owner, (tx) => core.recordSale(tx, { itemId: id, channelId: ebay, grossCents: 4500 }))).rejects.toThrow(/already sold/i);
    await expect(t.asUser(owner, (tx) => tx`insert into sales(item_id, gross_cents) values (${id}, 100)`)).rejects.toThrow(/unique|duplicate/i);
  });
  it("leaves profit empty, not wrong, when cost is unknown", async () => {
    const id = await item("ITM-000101");
    await t.asUser(owner, async (tx) => {
      const r = await core.recordSale(tx, { itemId: id, grossCents: 2000, noOrder: true });
      expect(r.cogsKnown).toBe(false);
      expect((await tx`select profit_cents from v_sale_profit where sale_id = ${r.saleId}`)[0].profit_cents).toBeNull();
      const s = await reports.summary(tx, reports.periodFor("all"));
      expect(s.unknownCostSales).toBe(1); expect(s.provisional).toBe(true);
      // learning the cost later flows through to the sale
      await core.setItemCost(tx, id, 700, "verified", owner);
      expect(Number((await tx`select profit_cents from v_sale_profit where sale_id = ${r.saleId}`)[0].profit_cents)).toBe(1300);
    });
  });
  it("processes a full refund with return and restock, then allows resale", async () => {
    const id = await item("ITM-000002");
    await t.asUser(owner, async (tx) => {
      const r = await core.recordSale(tx, { itemId: id, channelId: whatnot, grossCents: 3000, marketplaceFeeCents: 240, processingFeeCents: 117 });
      await expect(core.recordRefund(tx, { saleId: r.saleId, amountCents: 3001 })).rejects.toThrow(/more than/i);
      const f = await core.recordRefund(tx, { saleId: r.saleId, amountCents: 3000, feeRefundCents: 240, returnShippingCents: 500, itemReturned: true, restock: true });
      expect(f).toMatchObject({ saleStatus: "refunded", itemStatus: "in_stock" });
      const p = (await tx`select * from v_sale_profit where sale_id = ${r.saleId}`)[0];
      expect(Number(p.net_revenue_cents)).toBe(0); expect(Number(p.cogs_cents)).toBe(0);
      expect(Number(p.profit_cents)).toBe(-(117 + 500)); // kept processing fee and return shipping are the real loss
      expect((await tx`select status from orders where id = ${r.orderId}`)[0].status).toBe("returned");
      const again = await core.recordSale(tx, { itemId: id, channelId: whatnot, grossCents: 2800, marketplaceFeeCents: 0, processingFeeCents: 0 });
      expect(again.saleId).toBeTruthy();
    });
  });
  it("handles a partial refund where the buyer keeps the item", async () => {
    const id = await item("ITM-000003");
    await t.asUser(owner, async (tx) => {
      const r = await core.recordSale(tx, { itemId: id, channelId: whatnot, grossCents: 5000, marketplaceFeeCents: 0, processingFeeCents: 0 });
      const f = await core.recordRefund(tx, { saleId: r.saleId, amountCents: 1000 });
      expect(f).toMatchObject({ saleStatus: "partially_refunded", itemStatus: "sold" });
      await expect(core.recordRefund(tx, { saleId: r.saleId, amountCents: 500, itemReturned: true, restock: true })).rejects.toThrow(/in full/i);
    });
  });
});

describe("acceptance: imports and access", () => {
  it("detects duplicate transaction imports", async () => {
    await t.asUser(owner, async (tx) => {
      const b = await core.startImport(tx, { kind: "sales", filename: "a.csv" });
      let made = 0;
      const one = await core.importOnce(tx, "sales:whatnot", "ORDER-77", b, async () => { made++; });
      const two = await core.importOnce(tx, "sales:whatnot", "ORDER-77", b, async () => { made++; });
      expect([one, two, made]).toEqual(["imported", "duplicate", 1]);
    });
  });
  it("blocks unauthorized access", async () => {
    const stranger = await t.asService(async (tx) => (await tx`insert into auth.users(email) values ('nobody@example.test') returning id`)[0].id as string);
    const off = await t.makeUser("inventory_assistant", { active: false });
    for (const u of [stranger, off]) {
      expect(await denied(t.asUser(u, (tx) => tx`select * from items`))).toBe(true);
      expect(await denied(t.asUser(u, (tx) => tx`select * from sales`))).toBe(true);
      expect(await denied(t.asUser(u, (tx) => tx`insert into products(name) values ('x') returning id`))).toBe(true);
    }
    // the assistant can work inventory but can't see money
    expect((await t.asUser(assistant, (tx) => tx`select 1 from items limit 1`)).length).toBe(1);
    for (const table of ["item_costs", "sales", "purchase_lots", "expenses", "payouts", "documents", "audit_log", "bank_transactions"])
      expect(await denied(t.asUser(assistant, (tx) => tx`select * from ${tx(table)}`)), table).toBe(true);
    expect(await denied(t.asUser(assistant, (tx) => tx`update item_costs set cost_cents = 1, cost_status = 'verified'`))).toBe(true);
    expect(await denied(t.asUser(assistant, (tx) => tx`update profiles set role = 'owner' where user_id = ${assistant}`))).toBe(true);
    // the accountant reads money but changes nothing
    expect((await t.asUser(accountant, (tx) => tx`select 1 from sales limit 1`)).length).toBe(1);
    expect(await denied(t.asUser(accountant, (tx) => tx`update sales set gross_cents = 1`))).toBe(true);
    expect(await denied(t.asUser(accountant, (tx) => tx`insert into expenses(spent_on, category, amount_cents) values (current_date,'other',1) returning id`))).toBe(true);
    // fulfillment sees orders and what to pick, not prices
    expect((await t.asUser(fulfill, (tx) => tx`select sale_id from order_lines limit 1`)).length).toBe(1);
    expect(await denied(t.asUser(fulfill, (tx) => tx`select * from sales`))).toBe(true);
    // nobody signed in at all
    const { asService } = t;
    await expect(asService(async (tx) => { await tx`set local role anon`; return tx`select * from items`; })).rejects.toThrow(/permission denied/i);
  });
  it("writes an audit trail for financial changes", async () => {
    const rows = await t.asUser(owner, (tx) => tx`select action, entity, user_id from audit_log where entity in ('sales','item_costs','refunds') order by id`);
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.every((r) => r.user_id === owner)).toBe(true);
  });
});

describe("integration fixes", () => {
  it("undoing a sale puts the item, order and listings back", async () => {
    await t.asUser(owner, async (tx) => {
      const id = (await tx`select id from items where item_code = 'ITM-000010'`)[0].id as string;
      const wn = (await tx`select id from channels where key = 'whatnot'`)[0].id, eb = (await tx`select id from channels where key = 'ebay'`)[0].id;
      await tx`insert into listings(item_id, channel_id, status, price_cents) values (${id}, ${eb}, 'active', 4500)`;
      const r = await core.recordSale(tx, { itemId: id, channelId: wn, grossCents: 4000 });
      expect(r.delistTasks).toBe(1);
      const c = await core.cancelSale(tx, r.saleId);
      expect(c.orderCanceled).toBe(true);
      expect((await tx`select status, sold_at from items where id = ${id}`)[0]).toEqual({ status: "listed", sold_at: null });
      expect((await tx`select status from listings where item_id = ${id} and channel_id = ${eb}`)[0].status).toBe("active");
      expect((await tx`select count(*)::int as n from tasks where item_id = ${id} and kind = 'delist' and status = 'open'`)[0].n).toBe(0);
      expect((await tx`select count(*)::int as n from v_sale_profit where sale_id = ${r.saleId}`)[0].n).toBe(0); // gone from every report
      expect((await core.recordSale(tx, { itemId: id, channelId: wn, grossCents: 4100 })).saleId).toBeTruthy(); // and it can sell again
    });
  });
  it("uses the business time zone for day boundaries, not the server clock", () => {
    // 11:30 pm Central on Dec 15 is already Dec 16 in UTC
    const late = new Date("2026-12-16T05:30:00Z");
    const p = reports.periodFor("today", late);
    expect(new Date(p.from).toISOString()).toBe("2026-12-15T06:00:00.000Z");
    expect(new Date(p.to).toISOString()).toBe("2026-12-16T06:00:00.000Z");
    expect(new Date(reports.periodFor("month", late).from).toISOString()).toBe("2026-12-01T06:00:00.000Z");
    // a day in summer, when Central is five hours behind
    expect(reports.tzDayStart(2026, 6, 4).toISOString()).toBe("2026-07-04T05:00:00.000Z");
    // the short day when clocks spring forward still starts at local midnight
    expect(reports.tzDayStart(2026, 2, 8).toISOString()).toBe("2026-03-08T06:00:00.000Z");
    expect(reports.tzDayStart(2026, 2, 9).toISOString()).toBe("2026-03-09T05:00:00.000Z");
  });
  it("ends a temporary helper's access the day after their end date", async () => {
    const temp = await t.makeUser("inventory_assistant");
    expect((await t.asUser(temp, (tx) => tx`select 1 from items limit 1`)).length).toBe(1);
    await t.asUser(owner, (tx) => tx`update profiles set expires_on = app.today() where user_id = ${temp}`);
    expect((await t.asUser(temp, (tx) => tx`select 1 from items limit 1`)).length).toBe(1); // still good on the last day
    await t.asUser(owner, (tx) => tx`update profiles set expires_on = app.today() - 1 where user_id = ${temp}`);
    expect(await denied(t.asUser(temp, (tx) => tx`select 1 from items limit 1`))).toBe(true);
  });
});

describe("listings that cover several identical items", () => {
  it("asks her to lower the count elsewhere when one sells, and to take it down when the last one sells", async () => {
    await t.asUser(owner, async (tx) => {
      const ids = (await tx`select id from items where item_code in ('ITM-000040','ITM-000041') order by item_code`).map((r) => r.id as string);
      const wn = (await tx`select id from channels where key = 'whatnot'`)[0].id, eb = (await tx`select id from channels where key = 'ebay'`)[0].id;
      const l = (await tx`insert into listings(channel_id, status, quantity, price_cents) values (${eb}, 'active', 2, 3000) returning id`)[0].id;
      await tx`insert into listing_items(listing_id, item_id) values (${l}, ${ids[0]}), (${l}, ${ids[1]})`;
      const a = await core.recordSale(tx, { itemId: ids[0], channelId: wn, grossCents: 3000 });
      expect(a.delistTasks).toBe(1);
      const t1 = (await tx`select kind, title, urgency from tasks where listing_id = ${l} order by created_at`)[0];
      expect(t1).toMatchObject({ kind: "update_quantity", urgency: "urgent" }); expect(t1.title).toMatch(/to 1$/);
      expect((await tx`select status from listings where id = ${l}`)[0].status).toBe("active");
      await core.recordSale(tx, { itemId: ids[1], channelId: wn, grossCents: 3000 });
      expect((await tx`select status from listings where id = ${l}`)[0].status).toBe("delist_needed");
      expect((await tx`select count(*)::int as n from tasks where listing_id = ${l} and kind = 'delist' and status = 'open'`)[0].n).toBe(1);
    });
  });
  it("undoing those sales puts the quantity listing, its to-dos and the items back", async () => {
    await t.asUser(owner, async (tx) => {
      const ids = (await tx`select id from items where item_code in ('ITM-000040','ITM-000041') order by item_code`).map((r) => r.id as string);
      const l = (await tx`select listing_id from listing_items where item_id = ${ids[0]}`)[0].listing_id as string;
      const sales = await tx`select id, item_id from sales where item_id in ${tx(ids)} and status = 'completed'`;
      const saleOf = (item: string) => sales.find((x) => x.item_id === item)!.id as string;
      // the last one sold comes back: the listing that was flagged for take-down is live again and the item is listed, not loose stock
      await core.cancelSale(tx, saleOf(ids[1]), { restoreQuantityListings: true });
      expect((await tx`select status from listings where id = ${l}`)[0].status).toBe("active");
      expect((await tx`select count(*)::int as n from tasks where listing_id = ${l} and kind = 'delist' and status = 'open'`)[0].n).toBe(0);
      expect((await tx`select status from items where id = ${ids[1]}`)[0].status).toBe("listed");
      // she had already lowered the count for the first sale; undoing that sale asks her to raise it back
      await tx`update tasks set status = 'done', done_at = now() where listing_id = ${l} and item_id = ${ids[0]} and kind = 'update_quantity' and status = 'open'`;
      await core.cancelSale(tx, saleOf(ids[0]), { restoreQuantityListings: true });
      expect((await tx`select status from items where id = ${ids[0]}`)[0].status).toBe("listed");
      const open = await tx`select kind, title, urgency from tasks where listing_id = ${l} and status = 'open'`;
      expect(open.length).toBe(1); expect(open[0]).toMatchObject({ kind: "update_quantity", urgency: "normal" }); expect(open[0].title).toMatch(/^Raise the quantity on .* to 2$/);
      // a "lower the quantity" to-do that is still open when its sale is undone is simply withdrawn
      const eb = (await tx`select id from channels where key = 'ebay'`)[0].id;
      await tx`update tasks set status = 'done', done_at = now() where listing_id = ${l} and status = 'open'`;
      const again = await core.recordSale(tx, { itemId: ids[0], grossCents: 3000, noOrder: true });
      expect((await tx`select count(*)::int as n from tasks where listing_id = ${l} and kind = 'update_quantity' and status = 'open' and title like 'Lower%'`)[0].n).toBe(1);
      await core.cancelSale(tx, again.saleId, { restoreQuantityListings: true }); await core.cancelSale(tx, again.saleId, { restoreQuantityListings: true }); // running it twice changes nothing more
      expect((await tx`select count(*)::int as n from tasks where listing_id = ${l} and status = 'open' and title like 'Lower%'`)[0].n).toBe(0);
      expect((await tx`select status from items where id = ${ids[0]}`)[0].status).toBe("listed");
      // a quantity listing closed as sold on the marketplace it sold on is reopened too, with a "check the count" to-do
      await tx`update tasks set status = 'done', done_at = now() where listing_id = ${l} and status = 'open'`;
      const s1 = await core.recordSale(tx, { itemId: ids[0], channelId: eb, grossCents: 3000 }), s2 = await core.recordSale(tx, { itemId: ids[1], channelId: eb, grossCents: 3000 });
      expect((await tx`select status from listings where id = ${l}`)[0].status).toBe("sold");
      await core.cancelSale(tx, s2.saleId, { restoreQuantityListings: true }); await core.cancelSale(tx, s1.saleId, { restoreQuantityListings: true });
      expect((await tx`select status from listings where id = ${l}`)[0].status).toBe("active");
      expect((await tx`select title from tasks where listing_id = ${l} and status = 'open'`).map((r) => r.title)).toEqual(["Check the quantity on eBay: it should be 2"]); // one to-do, with the current count
    });
  });
});
