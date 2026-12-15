// Ledger: three end-to-end accounting scenarios whose expected figures were worked out by hand (the arithmetic is in the
// comment above each one), plus the rules around corrections, holds, unit matching, the review list and bank matching.
// Real Postgres, real migrations, real row level security. Nothing is mocked except the sign-in lookup for the screen checks.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const who = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/auth", () => ({
  requireFin: async () => who.ctx, requireUser: async () => who.ctx, getCtx: async () => who.ctx,
  can: (c: { isAdmin: boolean; canFin: boolean }, area: string) => (area === "finance" ? c.isAdmin && c.canFin : true),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
import { testDb, denied } from "./helpers";
import type { Tx } from "@/lib/db";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let reports: typeof import("@/server/reports");
let acc: typeof import("@/server/accounting");
let pur: typeof import("@/server/purchases");
let owner: string, assistant: string, accountant: string, fulfill: string;
let whatnot: string, ebay: string;

// Every date is given in UTC at 18:00, which is midday in the business time zone (America/Chicago), so each
// record falls on the calendar day written here. Months are whole months in that time zone.
const at = (month: number, day: number) => new Date(Date.UTC(2026, month - 1, day, 18));
const month = (m: number) => ({ from: reports.tzDayStart(2026, m - 1, 1), to: reports.tzDayStart(2026, m, 1) });
const iso = (m: number, d: number) => `2026-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const byKey = <T extends { key: string | null }>(rows: T[], key: string | null) => rows.find((r) => r.key === key)!;
const sumOf = <T,>(rows: T[], k: keyof T) => rows.reduce((a, r) => a + (r[k] as number), 0);

beforeAll(async () => {
  t = await testDb("ledger");
  core = await import("@/server/core"); reports = await import("@/server/reports"); acc = await import("@/server/accounting"); pur = await import("@/server/purchases");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant"); accountant = await t.makeUser("accountant"); fulfill = await t.makeUser("fulfillment_assistant");
  await t.asUser(owner, async (tx) => {
    whatnot = (await tx`select id from channels where key = 'whatnot'`)[0].id; ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
    // fee settings used only when a sale is recorded without typed fees
    await tx`update channels set fee_percent_bp = 800, processing_percent_bp = 290, processing_fixed_cents = 30 where id = ${whatnot}`;
    await tx`update channels set fee_percent_bp = 1000, processing_percent_bp = 300, processing_fixed_cents = 30 where id = ${ebay}`;
    // her accountant said Whatnot collects and sends in sales tax; eBay (in this made-up business) does not
    await acc.setMarketplaceRemitsTax(tx, whatnot, true);
    await acc.setSalesTaxSettings(tx, { track: true, note: "Accountant: Whatnot remits, I file quarterly for the rest" });
  });
});

/*
 * SCENARIO 1. January 2026: a month of mixed marketplace and in-person sales.
 *
 * Buying
 *   P1 (Jan 2)  6 Wrap Dresses, size M: items 120.00 + shipping 12.00 + tax 6.00 - discount 3.00 = 135.00  -> 22.50 each (exact)
 *   P2 (Jan 3)  2 scarves, "I don't know what I paid"                                                   -> cost unknown
 *   belt        loose item, best-guess cost 5.00
 *
 * Sales                              price  disc  ship+  refund | kept    | fees                      | ship I paid | item cost | profit
 *   S1 dress 1, Whatnot               60.00  5.00   6.00   11.00 |  50.00  | 4.88 + 2.07 - 0.88 = 6.07 |  5.50       | 22.50     | 15.93
 *      (partial refund 11.00, buyer keeps it, 0.88 fee returned; a 3.00 tip arrives later)
 *   S2 dress 2, eBay                  45.00  0      0       0    |  45.00  | 3.60 + 1.61 = 5.21        |  4.25       | 22.50     | 13.04
 *      (a full refund entered by mistake, then reversed: no effect; carrier later charges 2.37 more)
 *   S3 dress 3, Whatnot               30.00  0      0      30.00 |   0.00  | 2.40 + 1.17 - 2.40 = 1.17 |  5.00 return| 0 (back in stock) | -6.17
 *   S4 scarf 1, in person             20.00  0      0       0    |  20.00  | 0                         |  0          | unknown   | blank
 *   S5 belt, eBay, fees corrected     18.00  0      5.00    0    |  23.00  | 2.45 + 0.97 = 3.42        |  4.80       | 5.00 est. |  9.78
 *      (recorded with estimated fees 2.30 + 0.99; corrected to the real 2.45 + 0.97)
 *   S6 "a size M Wrap Dress", Whatnot 55.00  0      0       0    |  55.00  | 4.40 + 1.90 = 6.30        |  0          | 22.50 once dress 4 is scanned | 26.20
 *
 *   Sales at the price sold   60 + 45 + 30 + 20 + 18 + 55            = 228.00
 *   Discounts                                                         =   5.00
 *   Shipping buyers paid      6 + 5                                   =  11.00
 *   Refunds                   11 + 30                                 =  41.00
 *   Kept from buyers          228 - 5 + 11 - 41                       = 193.00   (50 + 45 + 0 + 20 + 23 + 55)
 *   Tips                                                              =   3.00
 *   REVENUE                   193 + 3                                 = 196.00
 *   Cost of items sold        22.50 + 22.50 + 0 + 5.00 + 22.50        =  72.50   (+ 1 sale with cost unknown)
 *   GROSS PROFIT              196.00 - 72.50                          = 123.50
 *   Fees                      6.07 + 5.21 + 1.17 + 0 + 3.42 + 6.30    =  22.17, less a 0.50 fee credit = 21.67
 *   Shipping I paid           5.50 + 4.25 + 5.00 + 0 + 4.80 + 0       =  19.55, plus the 2.37 carrier charge = 21.92
 *   PROFIT FROM SELLING       123.50 - 21.67 - 21.92                  =  79.91
 *   Inventory written off     dress 5 damaged 22.50 (+ scarf 2 lost, cost unknown: counted, not valued)
 *   Expenses                  12.34 + 9.99                            =  22.33
 *   OPERATING PROFIT          79.91 - 22.50 - 22.33                   =  35.08
 *
 * By where it sold (kept + tips, item cost, fees, shipping -> profit from selling)
 *   Whatnot       50 + 0 + 55 + 3 tip = 108.00 | 45.00 | 6.07 + 1.17 + 6.30 - 0.50 = 13.04 | 5.50 + 5.00 = 10.50          | 39.46
 *   eBay          45 + 23             =  68.00 | 27.50 | 5.21 + 3.42 = 8.63                | 4.25 + 4.80 + 2.37 = 11.42   | 20.45
 *   Not recorded  20                  =  20.00 | unknown                                                                  | 20.00
 *                                                                                                     39.46 + 20.45 + 20.00 = 79.91
 *
 * Earned, paid out, still owed
 *   Whatnot  (50 - 6.07 - 5.50) + (0 - 1.17 - 5.00) + (55 - 6.30) + 3.00 tip + 0.50 credit = 84.46, paid 80.00 -> owed 4.46
 *   eBay     (45 - 5.21 - 4.25) + (23 - 3.42 - 4.80) - 2.37                                = 47.95, paid 30.00 -> owed 17.95
 *
 * Sales tax (never revenue)
 *   S1 3.96 (Whatnot sends it in), S2 3.15, S3 1.80 collected and 1.80 handed back = 0, S4 1.40
 *   Collected 3.96 + 3.15 + 0 + 1.40 = 8.51; Whatnot handles 3.96; she may owe 3.15 + 1.40 = 4.55; she sent in 2.00 -> 2.55
 *
 * Cash recorded
 *   Payouts 80 + 30 = 110.00; spent on inventory 135.00 (+1 purchase with an unknown amount); expenses 22.33
 *   Net cash movement 110 - 135 - 22.33 = -47.33
 *   Collected straight from buyers (S4): 20.00 + 1.40 tax = 21.40; with that and the 2.00 tax sent in: -47.33 + 21.40 - 2.00 = -27.93
 *
 * Inventory afterwards: dress 3 (back in stock) and dress 6 = 2 items, 45.00, none with cost unknown.
 */
describe("scenario 1: January, mixed marketplace and in-person sales", () => {
  const JAN = () => month(1);
  let dresses: { id: string; item_code: string }[], scarves: { id: string }[], belt: { id: string };
  let dressProduct: string, sizeM: string, s1: string, s2: string, s5: string, s6: string, orderOfS6: string | null;

  it("records the month and shows a sale waiting for its unit as incomplete", async () => {
    await t.asUser(owner, async (tx) => {
      dressProduct = (await tx`insert into products(name, brand, category) values ('Wrap Dress', 'Lulus', 'Dresses') returning id`)[0].id;
      sizeM = (await tx`insert into variants(product_id, size, color) values (${dressProduct}, 'M', 'Sage') returning id`)[0].id;
      const p1 = (await pur.createPurchase(tx, { supplierName: "Nordstrom Rack", purchaseDate: iso(1, 2), costBasis: "verified", merchandiseCents: 12000, shippingCents: 1200, taxCents: 600, discountCents: 300, qtyPurchased: 6 }, owner)).id;
      dresses = await core.createItems(tx, { count: 6, productId: dressProduct, variantId: sizeM, lotId: p1 });
      await pur.applyAllocation(tx, p1, "equal", owner);
      expect((await tx`select distinct cost_cents from item_costs where item_id in ${tx(dresses.map((d) => d.id))}`).map((r) => r.cost_cents)).toEqual([2250]);
      const p2 = (await pur.createPurchase(tx, { supplierName: "Estate sale", purchaseDate: iso(1, 3), costBasis: "unknown" }, owner)).id;
      scarves = await core.createItems(tx, { count: 2, quickName: "silk scarf", lotId: p2 });
      [belt] = await core.createItems(tx, { count: 1, quickName: "leather belt" });
      await core.setItemCost(tx, belt.id, 500, "estimated", owner);

      // S1: Whatnot, later a partial refund where the buyer keeps the dress
      s1 = (await core.recordSale(tx, { itemId: dresses[0].id, channelId: whatnot, soldAt: at(1, 8), grossCents: 6000, discountCents: 500, shippingChargedCents: 600, marketplaceFeeCents: 488, processingFeeCents: 207, shippingCostCents: 550, salesTaxCents: 396, order: { externalOrderId: "WN-1001", buyer: "ava" } })).saleId;
      await core.recordRefund(tx, { saleId: s1, amountCents: 1100, feeRefundCents: 88, refundedAt: at(1, 12), reason: "small stain" });
      // S2: eBay
      s2 = (await core.recordSale(tx, { itemId: dresses[1].id, channelId: ebay, soldAt: at(1, 9), grossCents: 4500, marketplaceFeeCents: 360, processingFeeCents: 161, shippingCostCents: 425, salesTaxCents: 315, order: { externalOrderId: "EB-2002", buyer: "bea" } })).saleId;
      // S3: Whatnot, full refund, dress comes back and goes back on the shelf; the sales tax is handed back too
      const s3 = (await core.recordSale(tx, { itemId: dresses[2].id, channelId: whatnot, soldAt: at(1, 10), grossCents: 3000, marketplaceFeeCents: 240, processingFeeCents: 117, salesTaxCents: 180, order: { externalOrderId: "WN-1003" } })).saleId;
      await core.recordRefund(tx, { saleId: s3, amountCents: 3000, feeRefundCents: 240, returnShippingCents: 500, salesTaxRefundCents: 180, itemReturned: true, restock: true, refundedAt: at(1, 16) });
      // S4: in person, cost unknown, no fees
      await core.recordSale(tx, { itemId: scarves[0].id, soldAt: at(1, 11), grossCents: 2000, marketplaceFeeCents: 0, processingFeeCents: 0, salesTaxCents: 140, noOrder: true });
      // S5: eBay with no fees typed: estimated from the fee settings (10% of 23.00 = 2.30; 3% of 23.00 = 0.69, + 0.30 = 0.99)
      s5 = (await core.recordSale(tx, { itemId: belt.id, channelId: ebay, soldAt: at(1, 14), grossCents: 1800, shippingChargedCents: 500, shippingCostCents: 480, order: { externalOrderId: "EB-2005" } })).saleId;
      expect((await tx`select marketplace_fee_cents, processing_fee_cents, fees_estimated from sales where id = ${s5}`)[0]).toEqual({ marketplace_fee_cents: 230, processing_fee_cents: 99, fees_estimated: true });
      // S6: "one size M Wrap Dress" sold on Whatnot. Three identical dresses are on the shelf, so no unit is chosen.
      const before = await tx`select id, status from items where id in ${tx(dresses.map((d) => d.id))} order by item_seq`;
      const made = await core.recordSale(tx, { productId: dressProduct, variantId: sizeM, channelId: whatnot, soldAt: at(1, 18), grossCents: 5500, marketplaceFeeCents: 440, processingFeeCents: 190, order: { externalOrderId: "WN-1006", buyer: "cat" } });
      s6 = made.saleId; orderOfS6 = made.orderId;
      expect(made).toMatchObject({ needsUnit: true, cogsKnown: false, delistTasks: 0 });
      expect(await tx`select id, status from items where id in ${tx(dresses.map((d) => d.id))} order by item_seq`).toEqual(before); // no item was touched
      expect((await tx`select item_id, product_id, variant_id, needs_unit, cogs_cents, cogs_status from sales where id = ${s6}`)[0]).toEqual({ item_id: null, product_id: dressProduct, variant_id: sizeM, needs_unit: true, cogs_cents: null, cogs_status: "unknown" });

      const s = await reports.summary(tx, JAN());
      expect(s.unboundSales).toBe(1); expect(s.unknownCostSales).toBe(2); // the scarf and the unmatched dress
      expect(s.revenueCents).toBe(19300); // revenue-complete: the 55.00 is already counted
      expect(s.completeness.status).toBe("incomplete");
      expect(s.completeness.reasons).toContain("1 sold unit not yet matched to a physical item");
      expect(s.completeness.reasons).toContain("1 sold item has no known cost yet, so profit is overstated");
      expect(s.completeness.reasons).toContain("1 sale uses estimated marketplace fees");
      expect(s.provisional).toBe(true); expect(s.provisionalReasons).toEqual(s.completeness.reasons);
    });
  });

  it("availability counts the unmatched sale, and the pick line says what to scan, with no money in it", async () => {
    const view = await t.asUser(fulfill, (tx) => tx`select * from v_availability where product_id = ${dressProduct}`);
    // 6 dresses: 2 sold, 1 back in stock, 3 never sold = 4 on hand; 1 of them is spoken for by the unmatched sale
    expect(view[0]).toMatchObject({ on_hand: 4, on_hold: 0, unbound_sold: 1, available: 3, sold: 2, display_name: "Sage / M Wrap Dress" });
    expect(Object.keys(view[0]).some((k) => /cents|cost|price/.test(k))).toBe(false);
    // a returned item is on hand but not available until it has been inspected and put back in stock
    await t.asUser(owner, async (tx) => {
      await tx`update items set status = 'returned' where id = ${dresses[5].id}`;
      expect((await tx`select on_hand, returned, available from v_availability where product_id = ${dressProduct}`)[0]).toEqual({ on_hand: 4, returned: 1, available: 2 });
      await tx`update items set status = 'in_stock' where id = ${dresses[5].id}`;
    });
    const line = (await t.asUser(fulfill, (tx) => tx`select * from order_lines where sale_id = ${s6}`))[0];
    expect(line).toMatchObject({ item_id: null, needs_unit: true, product_id: dressProduct, variant_id: sizeM, display_name: "Sage / M Wrap Dress", order_id: orderOfS6 });
    expect(Object.keys(line).some((k) => /cents|cost|price/.test(k))).toBe(false);
    // the person packing cannot read the sale itself
    expect(await denied(t.asUser(fulfill, (tx) => tx`select id from sales where id = ${s6}`))).toBe(true);
  });

  it("the person packing scans the actual dress and it is tied to the order for good", async () => {
    const bound = await t.asUser(fulfill, (tx) => core.bindSaleItem(tx, s6, dresses[3].id, { userId: fulfill }));
    expect(bound).toMatchObject({ cogsKnown: true, mismatch: false });
    await t.asUser(owner, async (tx) => {
      expect((await tx`select item_id, needs_unit, cogs_cents, cogs_status from sales where id = ${s6}`)[0]).toEqual({ item_id: dresses[3].id, needs_unit: false, cogs_cents: 2250, cogs_status: "verified" });
      expect((await tx`select status from items where id = ${dresses[3].id}`)[0].status).toBe("sold");
      // the one-open-sale-per-item rule still holds for matched sales
      await expect(core.recordSale(tx, { itemId: dresses[3].id, grossCents: 100, noOrder: true })).rejects.toThrow(/already sold/i);
    });
    // scanning it again changes nothing; scanning a different dress is refused
    expect(await t.asUser(fulfill, (tx) => core.bindSaleItem(tx, s6, dresses[3].id))).toMatchObject({ cogsKnown: true });
    await expect(t.asUser(fulfill, (tx) => core.bindSaleItem(tx, s6, dresses[5].id))).rejects.toThrow(/already matched/i);
    // an inventory assistant has no part in this
    await expect(t.asUser(assistant, (tx) => core.bindSaleItem(tx, s6, dresses[5].id))).rejects.toThrow();
  });

  it("takes the corrections, the tip, the adjustments, the write-offs and the cash", async () => {
    await t.asUser(owner, async (tx) => {
      // a corrected fee: the estimate on S5 is replaced by the real numbers, with a reason
      const fix = await core.updateSale(tx, s5, { marketplaceFeeCents: 245, processingFeeCents: 97 }, { reason: "eBay invoice shows the real fees", userId: owner });
      expect(fix.changed).toEqual(["marketplace fee", "payment fee", "fees are now actual"]);
      expect((await tx`select marketplace_fee_cents, processing_fee_cents, fees_estimated from sales where id = ${s5}`)[0]).toEqual({ marketplace_fee_cents: 245, processing_fee_cents: 97, fees_estimated: false });
      await expect(core.updateSale(tx, s5, { grossCents: 1900 }, { reason: "  " })).rejects.toThrow(/why/i); // a reason is required

      // a refund entered on the wrong sale, then reversed
      const wrong = await core.recordRefund(tx, { saleId: s2, amountCents: 4500, refundedAt: at(1, 13) });
      expect(wrong.saleStatus).toBe("refunded");
      expect((await tx`select status from orders where id = (select order_id from sales where id = ${s2})`)[0].status).toBe("refunded");
      const back = await core.reverseRefund(tx, wrong.refundId, { reason: "that refund was for a different order", userId: owner });
      expect(back.saleStatus).toBe("completed");
      expect((await tx`select count(*)::int as n from refunds where sale_id = ${s2}`)[0].n).toBe(0);
      expect((await tx`select status from orders where id = (select order_id from sales where id = ${s2})`)[0].status).toBe("awaiting_fulfillment");

      // a tip on S1, a carrier charge found by order number, and a fee credit tied to no sale
      const tip = await core.recordAdjustment(tx, { kind: "tip", amountCents: 300, saleId: s1, happenedAt: at(1, 19), externalRef: "WN-TIP-77" });
      expect(await core.recordAdjustment(tx, { kind: "tip", amountCents: 300, saleId: s1, happenedAt: at(1, 19), externalRef: "WN-TIP-77" })).toMatchObject({ id: tip.id, duplicate: true });
      expect(await core.recordAdjustment(tx, { kind: "carrier_adjustment", amountCents: -237, channelId: ebay, orderRef: "EB-2002", happenedAt: at(1, 22), note: "reweighed" })).toMatchObject({ saleId: s2, duplicate: false });
      await core.recordAdjustment(tx, { kind: "fee_adjustment", amountCents: 50, channelId: whatnot, happenedAt: at(1, 23), note: "promo credit" });
      await expect(core.recordAdjustment(tx, { kind: "tip", amountCents: -100, channelId: whatnot })).rejects.toThrow(/tip/i);

      // write-offs: a damaged dress (cost known) and a lost scarf (cost unknown)
      const dmg = await core.writeOffItem(tx, dresses[4].id, "damaged", { date: iso(1, 20), note: "torn seam", userId: owner });
      expect(dmg).toMatchObject({ costCents: 2250, costStatus: "verified" });
      const lost = await core.writeOffItem(tx, scarves[1].id, "lost", { date: iso(1, 21), userId: owner });
      expect(lost).toMatchObject({ costCents: null, costStatus: "unknown" });
      expect((await tx`select status from items where id in (${dresses[4].id}, ${scarves[1].id}) order by item_seq`).map((r) => r.status)).toEqual(["damaged", "missing"]);
      await expect(core.writeOffItem(tx, dresses[4].id, "disposed", {})).rejects.toThrow(/already written off/i);
      await expect(core.writeOffItem(tx, dresses[0].id, "donated", {})).rejects.toThrow(/sold/i);
      await expect(core.recordSale(tx, { itemId: dresses[4].id, grossCents: 500, noOrder: true })).rejects.toThrow(/isn't available to sell \(damaged\)/);

      await acc.createExpense(tx, { spentOn: iso(1, 5), category: "packaging", amountCents: 1234, vendor: "Uline" }, owner);
      await acc.createExpense(tx, { spentOn: iso(1, 15), category: "software", amountCents: 999, vendor: "Canva" }, owner);
      await acc.createPayout(tx, { paidOn: iso(1, 25), amountCents: 8000, channelId: whatnot });
      await acc.createPayout(tx, { paidOn: iso(1, 28), amountCents: 3000, channelId: ebay });
      await acc.createTaxRemittance(tx, { paidOn: iso(1, 30), amountCents: 200, periodNote: "January" }, owner);
    });
  });

  it("every summary figure equals the hand-computed value", async () => {
    await t.asUser(owner, async (tx) => {
      const s = await reports.summary(tx, JAN());
      expect(s).toEqual({
        salesCount: 6, grossSalesCents: 22800, discountsCents: 500, shippingChargedCents: 1100, refundsCents: 4100,
        revenueCents: 19600, feesCents: 2167, shippingCostCents: 2192, cogsKnownCents: 7250,
        unknownCostSales: 1, estimatedCostSales: 1, estimatedFeeSales: 0,
        grossProfitCents: 12350, contributionCents: 7991, expensesCents: 2233, operatingProfitCents: 3508,
        provisional: true,
        provisionalReasons: ["1 sold item has no known cost yet, so profit is overstated", "1 written-off item has no known cost", "1 sold item uses an estimated cost"],
        tipsCents: 300, feeAdjustmentsCents: 50, shippingAdjustmentsCents: -237, otherAdjustmentsCents: 0, adjustmentsCount: 3,
        writeOffsCount: 2, writeOffsKnownCents: 2250, writeOffsUnknownCount: 1, writeOffsEstimatedCount: 0,
        unboundSales: 0, salesTaxCollectedCents: 851, salesTaxUnknownSales: 0, openExceptions: 0,
        completeness: { status: "incomplete", reasons: ["1 sold item has no known cost yet, so profit is overstated", "1 written-off item has no known cost", "1 sold item uses an estimated cost"] },
      });
      // the same thing, line by line, the way the comment table derives it
      expect(s.revenueCents).toBe(22800 - 500 + 1100 - 4100 + 300);
      expect(s.grossProfitCents).toBe(s.revenueCents - 7250);
      expect(s.contributionCents).toBe(s.grossProfitCents - 2167 - 2192);
      expect(s.operatingProfitCents).toBe(s.contributionCents - 2250 - 2233);
    });
  });

  it("the breakdown by where it sold equals the hand-computed rows and adds up to the summary", async () => {
    await t.asUser(owner, async (tx) => {
      const s = await reports.summary(tx, JAN());
      const ch = await acc.profitBy(tx, "channel", JAN());
      expect(byKey(ch, whatnot)).toMatchObject({ salesCount: 3, revenueCents: 10800, cogsKnownCents: 4500, feesCents: 1304, shippingCostCents: 1050, grossProfitCents: 6300, contributionCents: 3946, unknownCostSales: 0, tipsCents: 300, completeness: { status: "verified", reasons: [] } });
      expect(byKey(ch, ebay)).toMatchObject({ salesCount: 2, revenueCents: 6800, cogsKnownCents: 2750, feesCents: 863, shippingCostCents: 1142, grossProfitCents: 4050, contributionCents: 2045, estimatedCostSales: 1, completeness: { status: "estimated", reasons: ["1 sold item uses an estimated cost"] } });
      expect(byKey(ch, null)).toMatchObject({ label: "Not recorded", salesCount: 1, revenueCents: 2000, cogsKnownCents: 0, feesCents: 0, shippingCostCents: 0, contributionCents: 2000, unknownCostSales: 1, completeness: { status: "incomplete" } });
      expect(ch.length).toBe(3);
      for (const dim of ["channel", "supplier", "brand", "category", "show"] as const) {
        const rows = await acc.profitBy(tx, dim, JAN());
        expect(sumOf(rows, "salesCount"), dim).toBe(s.salesCount); expect(sumOf(rows, "revenueCents"), dim).toBe(s.revenueCents);
        expect(sumOf(rows, "cogsKnownCents"), dim).toBe(s.cogsKnownCents); expect(sumOf(rows, "feesCents"), dim).toBe(s.feesCents);
        expect(sumOf(rows, "shippingCostCents"), dim).toBe(s.shippingCostCents); expect(sumOf(rows, "contributionCents"), dim).toBe(s.contributionCents);
        expect(sumOf(rows, "unknownCostSales"), dim).toBe(s.unknownCostSales);
      }
      const tr = await acc.trend(tx, JAN(), at(2, 10));
      expect(sumOf(tr.points, "revenueCents")).toBe(s.revenueCents); expect(sumOf(tr.points, "profitCents")).toBe(s.contributionCents);
    });
  });

  it("earned, paid out and still owed; sales tax; cash; inventory", async () => {
    await t.asUser(owner, async (tx) => {
      const rec = await reports.marketplaceReconciliation(tx, JAN());
      expect(rec.find((r) => r.channel_id === whatnot)).toMatchObject({ remitsTax: true, period: { owedAtStartCents: 0, earnedCents: 8446, paidCents: 8000, owedAtEndCents: 446, salesCount: 3, estimatedFeeSales: 0 }, allTime: { earnedCents: 8446, paidCents: 8000, owedCents: 446 } });
      expect(rec.find((r) => r.channel_id === ebay)).toMatchObject({ remitsTax: false, period: { owedAtStartCents: 0, earnedCents: 4795, paidCents: 3000, owedAtEndCents: 1795, salesCount: 2 }, allTime: { owedCents: 1795 } });
      const old = await reports.receivables(tx); // the older all-time function still agrees
      expect(old.map((r) => [r.channel_id, Number(r.outstanding)]).sort()).toEqual([[whatnot, 446], [ebay, 1795]].sort());

      const tax = await reports.salesTaxSummary(tx, JAN());
      expect(tax.settings.track).toBe(true);
      expect(tax.period).toEqual({ collectedCents: 851, marketplaceHandledCents: 396, mayOweCents: 455, unknownSales: 0, remittedCents: 200 });
      expect(tax.allTime).toEqual({ mayOweCollectedCents: 455, marketplaceHandledCents: 396, remittedCents: 200, balanceCents: 255, unknownSales: 0 });

      const cash = await reports.cashSummary(tx, JAN());
      expect(cash).toEqual({ payoutsCents: 11000, purchasesCents: 13500, purchasesUnknown: 1, expensesCents: 2233, ownerNetCents: 0, netCashCents: -4733,
        directSalesCents: 2140, ownerInCents: 0, salesTaxRemittedCents: 200, cashReceiptsCents: 13140, netCashWithDirectCents: -2793 });

      const inv = await reports.inventorySnapshot(tx);
      expect(inv).toMatchObject({ units: 2, costKnownCents: 4500, unitsCostKnown: 2, unitsCostUnknown: 0, damaged: 1, missing: 1 });
      // revenue never includes sales tax, payouts or the tax sent in
      expect((await reports.summary(tx, JAN())).revenueCents).toBe(19600);
    });
  });

  it("a later cost correction follows the item onto its sale and onto its write-off; a found item is no longer written off", async () => {
    await t.asUser(owner, async (tx) => {
      // the lost scarf turns up: scanning it into a bin puts it back in stock, and the write-off ends by itself
      const bin = (await tx`insert into locations(code) values ('L-01') returning id`)[0].id;
      await core.moveItems(tx, [scarves[1].id], bin);
      expect((await tx`select status from items where id = ${scarves[1].id}`)[0].status).toBe("in_stock");
      expect((await tx`select undone_at is not null as undone, undone_note from write_offs where item_id = ${scarves[1].id}`)[0]).toMatchObject({ undone: true });
      let s = await reports.summary(tx, JAN());
      expect(s).toMatchObject({ writeOffsCount: 1, writeOffsKnownCents: 2250, writeOffsUnknownCount: 0, operatingProfitCents: 3508 });
      // she learns the estate-sale scarves cost 4.00 each: the sold scarf's sale picks the cost up
      await pur.correctItemCost(tx, scarves[0].id, 400, "verified", { reason: "found the estate sale receipt", userId: owner });
      s = await reports.summary(tx, JAN());
      expect(s).toMatchObject({ unknownCostSales: 0, cogsKnownCents: 7650, grossProfitCents: 11950, contributionCents: 7591, operatingProfitCents: 3108 });
      expect(s.completeness).toEqual({ status: "estimated", reasons: ["1 sold item uses an estimated cost"] });
      // and the damaged dress: its write-off follows a corrected cost too
      await core.setItemCost(tx, dresses[4].id, 2000, "verified", owner, { reason: "this one was bought on clearance" });
      expect((await reports.summary(tx, JAN())).writeOffsKnownCents).toBe(2000);
      await core.setItemCost(tx, dresses[4].id, 2250, "verified", owner, { reason: "no, it was the same price as the others" });
      // put the sold scarf's cost back to unknown so the January figures stay as documented for the later checks
      await pur.correctItemCost(tx, scarves[0].id, null, "unknown", { reason: "wrong receipt after all", userId: owner });
      expect((await reports.summary(tx, JAN())).operatingProfitCents).toBe(3508);
      const audit = await tx`select reason from audit_log where entity = 'item_costs' and entity_id = ${scarves[0].id} and reason is not null order by id`;
      expect([...new Set(audit.map((a) => a.reason))]).toEqual(["found the estate sale receipt", "wrong receipt after all"]);
    });
  });
});

/*
 * SCENARIO 2. February 2026: a month of corrections.
 *
 * Buying
 *   P3 (Feb 1)  4 jackets for 100.00 -> 25.00 each. Corrected: shipping of 8.00 was missed -> 108.00 -> 27.00 each.
 *               Later jacket 3's real cost is found to be 30.00: it is set by hand, and the remaining
 *               108.00 - 30.00 = 78.00 is spread over the other three -> 26.00 each. Sales already recorded follow.
 *
 * Sales                               price    ship+  refund | kept   | fees                        | ship | item cost | profit
 *   S1 jacket 1, eBay                 70.00    9.00    0     | 79.00  | 7.00 + 2.62 = 9.62          | 11.00| 26.00     | 32.38
 *      (typed as 80.00, corrected to 70.00; marketplace fee corrected from 8.00 to 7.00)
 *   S2 jacket 2, Whatnot, est. fees   60.00    0      15.00  | 45.00  | 4.80 + 2.04 - 1.20 = 5.64   | 0    | 26.00     | 13.36
 *      (8% of 60 = 4.80; 2.9% of 60 = 1.74, + 0.30 = 2.04; refund typed as 10.00, corrected to 15.00 with 1.20 of fees back)
 *   S3 jacket 3, in person            50.00    0       0     | 50.00  | 0                           | 0    | 30.00     | 20.00
 *   S4 jacket 4, mis-tap, undone      (in no report)
 *   S5 jacket 4, eBay, was on hold    40.00    0       0     | 40.00  | 4.00 + 1.46 = 5.46          | 0    | 26.00     |  8.54
 *   S6 a fifth jacket that doesn't exist, recorded anyway (oversold), then undone   (in no report)
 *
 *   Sales at the price sold   70 + 60 + 50 + 40          = 220.00
 *   Shipping buyers paid                                 =   9.00
 *   Refunds                                              =  15.00
 *   Kept from buyers          220 + 9 - 15               = 214.00
 *   Tips (from the review list)                          =   2.50
 *   REVENUE                                              = 216.50
 *   Cost of items sold        26 + 26 + 30 + 26          = 108.00   (the whole purchase: all four sold)
 *   GROSS PROFIT                                         = 108.50
 *   Fees                      9.62 + 5.64 + 0 + 5.46     =  20.72
 *   Shipping I paid                                      =  11.00
 *   PROFIT FROM SELLING       108.50 - 20.72 - 11.00     =  76.78
 *   Inventory written off     one, then undone           =   0
 *   Expenses                  15.00 (a row from the review list) = 15.00
 *   OPERATING PROFIT          76.78 - 15.00              =  61.78   "estimated": S2's fees are an estimate
 *
 * By where it sold
 *   eBay          79 + 40      = 119.00 | 52.00 | 9.62 + 5.46 = 15.08 | 11.00 | 40.92
 *   Whatnot       45 + 2.50    =  47.50 | 26.00 | 5.64                | 0     | 15.86
 *   Not recorded  50           =  50.00 | 30.00 | 0                   | 0     | 20.00
 *                                                       40.92 + 15.86 + 20.00 = 76.78
 *
 * Owed by marketplaces, carried forward from January
 *   Whatnot  4.46 at the start + (45 - 5.64) + 2.50 = 41.86 earned, nothing paid -> 46.32 at the end
 *   eBay     17.95 at the start + (79 - 9.62 - 11) + (40 - 5.46) = 92.92 earned  -> 110.87 at the end
 */
describe("scenario 2: February, corrections, holds, overselling and the review list", () => {
  const FEB = () => month(2);
  let jackets: { id: string; item_code: string }[], jacket: string, lot: string, s1: string, s2: string, refundId: string;

  it("purchase corrected, sale price and fee corrected, refund corrected, cost corrected after the sale", async () => {
    await t.asUser(owner, async (tx) => {
      jacket = (await tx`insert into products(name, brand, category) values ('Denim Jacket', 'Levi''s', 'Outerwear') returning id`)[0].id;
      lot = (await pur.createPurchase(tx, { supplierName: "Outlet", purchaseDate: iso(2, 1), costBasis: "verified", merchandiseCents: 10000, qtyPurchased: 4 }, owner)).id;
      jackets = await core.createItems(tx, { count: 4, productId: jacket, lotId: lot });
      await pur.applyAllocation(tx, lot, "equal", owner);

      s1 = (await core.recordSale(tx, { itemId: jackets[0].id, channelId: ebay, soldAt: at(2, 5), grossCents: 8000, shippingChargedCents: 900, marketplaceFeeCents: 800, processingFeeCents: 262, shippingCostCents: 1100, order: { externalOrderId: "EB-3001", buyer: "dee" } })).saleId;
      s2 = (await core.recordSale(tx, { itemId: jackets[1].id, channelId: whatnot, soldAt: at(2, 8), grossCents: 6000, order: { externalOrderId: "WN-3002" } })).saleId;
      expect((await tx`select marketplace_fee_cents, processing_fee_cents, fees_estimated from sales where id = ${s2}`)[0]).toEqual({ marketplace_fee_cents: 480, processing_fee_cents: 204, fees_estimated: true });
      await core.recordSale(tx, { itemId: jackets[2].id, soldAt: at(2, 10), grossCents: 5000, marketplaceFeeCents: 0, processingFeeCents: 0, noOrder: true });

      // the purchase was missing 8.00 of shipping
      const up = await pur.updatePurchase(tx, lot, { supplierName: "Outlet", purchaseDate: iso(2, 1), costBasis: "verified", merchandiseCents: 10000, shippingCents: 800, qtyPurchased: 4 }, owner, { reason: "shipping was on a second receipt" });
      expect(up).toEqual({ totalCents: 10800, itemsRecosted: 4 });
      expect((await tx`select cogs_cents from sales where id in (${s1}, ${s2}) order by sold_at`).map((r) => r.cogs_cents)).toEqual([2700, 2700]); // sold items follow

      // the price was typed as 80.00; it sold for 70.00. Then the marketplace fee is corrected.
      expect((await core.updateSale(tx, s1, { grossCents: 7000, buyer: "Dee R.", externalOrderId: "EB-3001A" }, { reason: "typed the wrong price", userId: owner })).changed).toEqual(["price", "buyer", "order number"]);
      expect((await tx`select fees_estimated, marketplace_fee_cents from sales where id = ${s1}`)[0]).toEqual({ fees_estimated: false, marketplace_fee_cents: 800 }); // typed fees are not re-estimated
      await core.updateSale(tx, s1, { marketplaceFeeCents: 700 }, { reason: "fee on the invoice is 7.00", userId: owner });
      expect((await tx`select buyer, external_order_id from orders where id = (select order_id from sales where id = ${s1})`)[0]).toEqual({ buyer: "Dee R.", external_order_id: "EB-3001A" });

      // a refund typed as 10.00, corrected to 15.00 with 1.20 of fees given back
      refundId = (await core.recordRefund(tx, { saleId: s2, amountCents: 1000, refundedAt: at(2, 11) })).refundId;
      await core.updateRefund(tx, refundId, { amountCents: 1500, feeRefundCents: 120 }, { reason: "the refund was 15.00, not 10.00", userId: owner });
      await expect(core.updateRefund(tx, refundId, { amountCents: 6001 }, { reason: "x1" })).rejects.toThrow(/more than the buyer paid/);
      await expect(core.updateSale(tx, s2, { grossCents: 1400 }, { reason: "should fail" })).rejects.toThrow(/Refunds already recorded/); // can't make refunds exceed what the buyer paid
      // while fees are still an estimate, changing the price works the estimate out again; put it back afterwards
      await core.updateSale(tx, s2, { grossCents: 5000 }, { reason: "testing the estimate" });
      expect((await tx`select marketplace_fee_cents, processing_fee_cents, fees_estimated from sales where id = ${s2}`)[0]).toEqual({ marketplace_fee_cents: 400, processing_fee_cents: 175, fees_estimated: true });
      await core.updateSale(tx, s2, { grossCents: 6000 }, { reason: "it was 60.00 after all" });

      // jacket 3 really cost 30.00: set by hand after it sold; the other three share what is left
      await pur.correctItemCost(tx, jackets[2].id, 3000, "verified", { reason: "this one was the lined jacket", userId: owner });
      expect((await tx`select c.cost_cents from item_costs c join items i on i.id = c.item_id where i.lot_id = ${lot} order by i.item_seq`).map((r) => r.cost_cents)).toEqual([2600, 2600, 3000, 2600]);
      expect((await pur.getPurchase(tx, lot))!.check).toMatchObject({ exact: true, allocatedCents: 10800 });
    });
  });

  it("every correction is in the change history with its reason, before and after", async () => {
    await t.asUser(owner, async (tx) => {
      const rows = await tx`select before ->> 'gross_cents' as was, after ->> 'gross_cents' as now, reason, correction_id from audit_log where entity = 'sales' and entity_id = ${s1} and action = 'update' and reason is not null order by id`;
      // the purchase correction also touched this sale (its item's cost changed), so that row carries the purchase's reason
      expect(rows[0]).toMatchObject({ was: "8000", now: "8000", reason: "shipping was on a second receipt" });
      expect(rows.find((r) => r.was !== r.now)).toMatchObject({ was: "8000", now: "7000", reason: "typed the wrong price" });
      expect(rows.every((r) => r.correction_id)).toBe(true);
      const c = await tx`select entity, action, reason from corrections where entity_id in (${s1}, ${refundId}, ${lot})`;
      expect(c.map((x) => `${x.entity}/${x.action}`).sort()).toEqual(["purchase_lots/edit", "refunds/edit", "sales/edit", "sales/edit"]);
      // the correction's reason can't be rewritten or removed afterwards
      expect((await tx`update corrections set reason = 'tidied' where entity_id = ${s1}`).count).toBe(0);
      expect((await tx`delete from corrections where entity_id = ${s1}`).count).toBe(0);
      const hist = await acc.saleHistory(tx, s1);
      expect(hist.find((h) => h.reason === "typed the wrong price")).toMatchObject({ title: "Changed a sale", changes: [{ field: "price", before: "$80.00", after: "$70.00" }] });
      const refundHist = (await acc.saleHistory(tx, s2)).find((h) => h.reason === "the refund was 15.00, not 10.00")!;
      expect(refundHist.changes).toEqual([{ field: "amount", before: "$10.00", after: "$15.00" }, { field: "fee refunded", before: "$0.00", after: "$1.20" }]);
      expect((await acc.listCorrectionsPage(tx, { pageSize: 5 })).total).toBeGreaterThanOrEqual(8);
    });
  });

  it("a sale tapped by mistake is undone; an item on hold can't be sold without an explicit override", async () => {
    await t.asUser(owner, async (tx) => {
      const oops = await core.recordSale(tx, { itemId: jackets[3].id, channelId: ebay, soldAt: at(2, 12), grossCents: 9900, marketplaceFeeCents: 0, processingFeeCents: 0 });
      await core.cancelSale(tx, oops.saleId, { reason: "tapped the wrong item", userId: owner });
      expect((await tx`select status from items where id = ${jackets[3].id}`)[0].status).toBe("in_stock");
      expect((await tx`select reason from audit_log where entity = 'sales' and entity_id = ${oops.saleId} and action = 'update'`)[0].reason).toBe("tapped the wrong item");

      await tx`update items set status = 'reserved' where id = ${jackets[3].id}`; // on hold
      const sell = { itemId: jackets[3].id, channelId: ebay, soldAt: at(2, 14), grossCents: 4000, marketplaceFeeCents: 400, processingFeeCents: 146 };
      await expect(core.recordSale(tx, sell)).rejects.toThrow(/on hold/);
      expect((await tx`select status from items where id = ${jackets[3].id}`)[0].status).toBe("reserved");
      await core.recordSale(tx, { ...sell, overrideHold: true, userId: owner });
      const log = (await tx`select before ->> 'status' as was, after ->> 'status' as now, reason from audit_log where entity = 'items' and entity_id = ${jackets[3].id} and action = 'status' order by id desc limit 1`)[0];
      expect(log).toEqual({ was: "reserved", now: "sold", reason: "Sold while on hold: the hold was overridden on purpose." });
      expect((await tx`select action from corrections where entity = 'items' and entity_id = ${jackets[3].id}`)[0].action).toBe("override_hold");
    });
  });

  it("selling one more than exists is refused, or recorded and sent to the review list; nothing is guessed", async () => {
    await t.asUser(owner, async (tx) => {
      const sale = { productId: jacket, channelId: whatnot, soldAt: at(2, 16), grossCents: 3000, marketplaceFeeCents: 240, processingFeeCents: 117, order: { externalOrderId: "WN-3006" } };
      await expect(core.recordSale(tx, sale)).rejects.toThrow(/no Denim Jacket left to sell/);
      const made = await core.recordSale(tx, { ...sale, allowOversell: true });
      expect(made.needsUnit).toBe(true);
      const ex = (await tx`select kind, source, status, sale_id, summary from finance_exceptions where dedupe_key = ${"oversold:" + made.saleId}`)[0];
      expect(ex).toMatchObject({ kind: "oversold", source: "sale", status: "open", sale_id: made.saleId });
      const s = await reports.summary(tx, FEB());
      expect(s).toMatchObject({ unboundSales: 1, openExceptions: 1 });
      expect(s.completeness.status).toBe("incomplete");
      expect(s.completeness.reasons).toEqual(expect.arrayContaining(["1 sold unit not yet matched to a physical item", "1 transaction is waiting in the review list and not counted yet"]));
      expect((await tx`select unbound_sold, available from v_availability where product_id = ${jacket}`)[0]).toEqual({ unbound_sold: 1, available: -1 });
      // there is no jacket to send: the sale is undone, which settles the review item too
      await core.cancelSale(tx, made.saleId, { reason: "nothing to send, buyer was refunded by Whatnot", userId: owner });
      expect((await tx`select status, resolution from finance_exceptions where sale_id = ${made.saleId}`)[0]).toEqual({ status: "resolved", resolution: "The sale was undone." });
    });
  });

  it("rows a file import couldn't classify wait in the review list until she decides", async () => {
    await t.asUser(owner, async (tx) => {
      const input = { source: "whatnot_report", kind: "tip", summary: "Tip from buyer on order WN-3002", raw: { date: iso(2, 12), type: "TIP", amount: "2.50", order: "WN-3002" }, amountCents: 250, externalRef: "WN-TIP-3002", dedupeKey: "whatnot:tip:WN-TIP-3002" };
      const id = await core.raiseException(tx, input);
      expect(await core.raiseException(tx, input)).toBe(id); // importing the same file again adds nothing
      const other = await core.raiseException(tx, { source: "whatnot_report", kind: "unknown_row", summary: "Row type PROMO CHARGE isn't one the app knows", raw: { date: iso(2, 14), type: "PROMO CHARGE", amount: "-15.00" }, amountCents: -1500, dedupeKey: "whatnot:row:promo-1" });
      const noise = await core.raiseException(tx, { source: "sales_import", kind: "unmatched_row", summary: "A blank-looking row", raw: { line: 14 } });
      expect((await reports.summary(tx, FEB())).openExceptions).toBe(3);

      const page = await acc.listExceptionsPage(tx, { pageSize: 2 });
      expect(page).toMatchObject({ total: 3, open: 3, pages: 2 }); expect(page.rows.length).toBe(2);
      expect(page.rows[0].explanation.length).toBeGreaterThan(20);
      expect((await acc.listExceptionsPage(tx, { source: "sales_import" })).rows.map((r) => r.id)).toEqual([noise]);

      const adj = await acc.resolveExceptionAsAdjustment(tx, id, { kind: "tip" }, owner);
      expect(adj.duplicate).toBe(false);
      expect((await tx`select kind, amount_cents, channel_id, (happened_at at time zone 'America/Chicago')::date::text as d, exception_id from sale_adjustments where id = ${adj.id}`)[0])
        .toEqual({ kind: "tip", amount_cents: 250, channel_id: whatnot, d: iso(2, 12), exception_id: id });
      const exp = await acc.resolveExceptionAsExpense(tx, other, { category: "advertising" }, owner);
      expect((await tx`select spent_on::text as d, amount_cents, category from expenses where id = ${exp}`)[0]).toEqual({ d: iso(2, 14), amount_cents: 1500, category: "advertising" });
      await expect(acc.dismissException(tx, noise, "  ", owner)).rejects.toThrow(/why/i);
      await acc.dismissException(tx, noise, "empty line at the end of the file", owner);
      await expect(acc.dismissException(tx, noise, "again", owner)).rejects.toThrow(/already taken care of/);
      expect((await tx`select status, resolution, resolved_by from finance_exceptions where id = ${noise}`)[0]).toEqual({ status: "dismissed", resolution: "empty line at the end of the file", resolved_by: owner });
      expect((await reports.summary(tx, FEB())).openExceptions).toBe(0);

      // a write-off entered on the wrong item and undone leaves no trace in the figures
      const [extra] = await core.createItems(tx, { count: 1, quickName: "sample tee" });
      await core.setItemCost(tx, extra.id, 400, "verified", owner);
      const w = await core.writeOffItem(tx, extra.id, "disposed", { date: iso(2, 15), userId: owner });
      expect((await reports.summary(tx, FEB())).writeOffsKnownCents).toBe(400);
      expect(await core.undoWriteOff(tx, w.writeOffId, { reason: "wrong item", userId: owner })).toMatchObject({ itemStatus: "in_stock" });
    });
  });

  it("every summary figure and the breakdown equal the hand-computed values", async () => {
    await t.asUser(owner, async (tx) => {
      const s = await reports.summary(tx, FEB());
      expect(s).toEqual({
        salesCount: 4, grossSalesCents: 22000, discountsCents: 0, shippingChargedCents: 900, refundsCents: 1500,
        revenueCents: 21650, feesCents: 2072, shippingCostCents: 1100, cogsKnownCents: 10800,
        unknownCostSales: 0, estimatedCostSales: 0, estimatedFeeSales: 1,
        grossProfitCents: 10850, contributionCents: 7678, expensesCents: 1500, operatingProfitCents: 6178,
        provisional: true, provisionalReasons: ["1 sale uses estimated marketplace fees"],
        tipsCents: 250, feeAdjustmentsCents: 0, shippingAdjustmentsCents: 0, otherAdjustmentsCents: 0, adjustmentsCount: 1,
        writeOffsCount: 0, writeOffsKnownCents: 0, writeOffsUnknownCount: 0, writeOffsEstimatedCount: 0,
        unboundSales: 0, salesTaxCollectedCents: 0, salesTaxUnknownSales: 0, openExceptions: 0,
        completeness: { status: "estimated", reasons: ["1 sale uses estimated marketplace fees"] },
      });
      const ch = await acc.profitBy(tx, "channel", FEB());
      expect(byKey(ch, ebay)).toMatchObject({ salesCount: 2, revenueCents: 11900, cogsKnownCents: 5200, feesCents: 1508, shippingCostCents: 1100, contributionCents: 4092, completeness: { status: "verified" } });
      expect(byKey(ch, whatnot)).toMatchObject({ salesCount: 1, revenueCents: 4750, cogsKnownCents: 2600, feesCents: 564, shippingCostCents: 0, contributionCents: 1586, tipsCents: 250, completeness: { status: "estimated" } });
      expect(byKey(ch, null)).toMatchObject({ salesCount: 1, revenueCents: 5000, cogsKnownCents: 3000, contributionCents: 2000 });
      expect(sumOf(ch, "contributionCents")).toBe(7678);
      // period-aware: what was owed at the end of January is where February starts
      const rec = await reports.marketplaceReconciliation(tx, FEB());
      expect(rec.find((r) => r.channel_id === whatnot)).toMatchObject({ period: { owedAtStartCents: 446, earnedCents: 4186, paidCents: 0, owedAtEndCents: 4632, estimatedFeeSales: 1 }, allTime: { owedCents: 4632 } });
      expect(rec.find((r) => r.channel_id === ebay)).toMatchObject({ period: { owedAtStartCents: 1795, earnedCents: 9292, paidCents: 0, owedAtEndCents: 11087 }, allTime: { owedCents: 11087 } });
      // January is untouched by anything done in February
      expect(await reports.summary(tx, month(1))).toMatchObject({ revenueCents: 19600, contributionCents: 7991, operatingProfitCents: 3508 });
    });
  });

  it("a refund that restocked an item can't be reversed once that item has sold again", async () => {
    await t.asUser(owner, async (tx) => {
      const [bag] = await core.createItems(tx, { count: 1, quickName: "tote bag" });
      await core.setItemCost(tx, bag.id, 700, "verified", owner);
      const first = await core.recordSale(tx, { itemId: bag.id, soldAt: at(4, 2), grossCents: 2000, marketplaceFeeCents: 0, processingFeeCents: 0, noOrder: true });
      const refund = await core.recordRefund(tx, { saleId: first.saleId, amountCents: 2000, itemReturned: true, restock: true, refundedAt: at(4, 3) });
      const second = await core.recordSale(tx, { itemId: bag.id, soldAt: at(4, 5), grossCents: 1800, marketplaceFeeCents: 0, processingFeeCents: 0, noOrder: true });
      await expect(core.reverseRefund(tx, refund.refundId, { reason: "mistake" })).rejects.toThrow(/has since been sold again/);
      // once the later sale is undone, the reversal goes through and the item is sold under the first sale again
      await core.cancelSale(tx, second.saleId, { reason: "undo to test the reversal" });
      expect(await core.reverseRefund(tx, refund.refundId, { reason: "the return never arrived" })).toMatchObject({ saleStatus: "completed", itemStatus: "shipped" });
      expect((await tx`select profit_cents::int as p, restocked from v_sale_profit where sale_id = ${first.saleId}`)[0]).toEqual({ p: 1300, restocked: false });
    });
  });
});

/*
 * SCENARIO 3. March 2026: identical units matched by scanning, sales tax with and without marketplace remittance,
 * and the bank file.
 *
 * Buying
 *   P4 (Mar 1)  3 tees (two size S, one size M), "about 30.00, best guess" -> 10.00 each, estimated
 *
 * Sales                                   price   ship+  refund | kept   | fees               | ship | item cost    | profit
 *   S1 "a size S tee", Whatnot            25.00   4.00    0     | 29.00  | 2.00 + 1.03 = 3.03 | 3.50 | 10.00 (est.) | 12.47
 *   S2 "a size S tee", eBay               24.00   0       0     | 24.00  | 2.40 + 1.00 = 3.40 | 0    | 10.00 (est.) | 10.60
 *   S3 the size M tee, in person          20.00   0       5.00  | 15.00  | 0                  | 0    | 10.00 (est.) |  5.00
 *
 *   Sales at the price sold   25 + 24 + 20       = 69.00
 *   Shipping buyers paid                         =  4.00
 *   Refunds                                      =  5.00
 *   REVENUE                   69 + 4 - 5         = 68.00
 *   Cost of items sold        3 x 10.00          = 30.00   (all three are best guesses)
 *   GROSS PROFIT                                 = 38.00
 *   Fees                      3.03 + 3.40        =  6.43
 *   Shipping I paid                              =  3.50
 *   PROFIT FROM SELLING       38 - 6.43 - 3.50   = 28.07
 *   Expenses                  50.00 label printer
 *   OPERATING PROFIT          28.07 - 50.00      = -21.93   "estimated"
 *
 * By where it sold:  Whatnot 29.00 - 10.00 - 3.03 - 3.50 = 12.47;  eBay 24.00 - 10.00 - 3.40 = 10.60;  not recorded 15.00 - 10.00 = 5.00
 *                    12.47 + 10.60 + 5.00 = 28.07
 *
 * Sales tax: S1 1.74 (Whatnot sends it in), S2 1.68 (she may owe), S3 not recorded (unknown, not zero)
 *   March: collected 3.42, Whatnot handles 1.74, may owe 1.68, 1 sale unknown
 *   Running total she may owe: January 4.55 + March 1.68 = 6.23, less 2.00 sent in = 4.23
 */
describe("scenario 3: March, scanning the real unit, sales tax, and the bank", () => {
  const MAR = () => month(3);
  let tee: string, sizeS: string, sizeM: string, small: { id: string; item_code: string }[], medium: { id: string; item_code: string }, s1: string, s2: string, s3: string, refund3: string;

  it("two identical tees sell on two marketplaces; a third sale of that size is refused", async () => {
    await t.asUser(owner, async (tx) => {
      tee = (await tx`insert into products(name, brand, category) values ('Logo Tee', 'Gap', 'Tops') returning id`)[0].id;
      sizeS = (await tx`insert into variants(product_id, size) values (${tee}, 'S') returning id`)[0].id; sizeM = (await tx`insert into variants(product_id, size) values (${tee}, 'M') returning id`)[0].id;
      const lot = (await pur.createPurchase(tx, { supplierName: "Thrift run", purchaseDate: iso(3, 1), costBasis: "estimated", merchandiseCents: 3000, qtyPurchased: 3 }, owner)).id;
      small = await core.createItems(tx, { count: 2, productId: tee, variantId: sizeS, lotId: lot });
      [medium] = await core.createItems(tx, { count: 1, productId: tee, variantId: sizeM, lotId: lot });
      await pur.applyAllocation(tx, lot, "equal", owner);
      s1 = (await core.recordSale(tx, { productId: tee, variantId: sizeS, channelId: whatnot, soldAt: at(3, 3), grossCents: 2500, shippingChargedCents: 400, marketplaceFeeCents: 200, processingFeeCents: 103, shippingCostCents: 350, salesTaxCents: 174, order: { externalOrderId: "WN-4001" } })).saleId;
      s2 = (await core.recordSale(tx, { productId: tee, variantId: sizeS, channelId: ebay, soldAt: at(3, 4), grossCents: 2400, marketplaceFeeCents: 240, processingFeeCents: 100, salesTaxCents: 168, order: { externalOrderId: "EB-4002" } })).saleId;
      await expect(core.recordSale(tx, { productId: tee, variantId: sizeS, channelId: ebay, soldAt: at(3, 4), grossCents: 2400 })).rejects.toThrow(/no S Logo Tee left to sell/);
      await expect(core.recordSale(tx, { productId: tee, variantId: (await tx`select id from variants where product_id <> ${tee} limit 1`)[0].id, grossCents: 100 })).rejects.toThrow(/doesn't belong/);
      expect((await tx`select size, on_hand, unbound_sold, available from v_availability where product_id = ${tee} order by size`).map((r) => ({ ...r })))
        .toEqual([{ size: "M", on_hand: 1, unbound_sold: 0, available: 1 }, { size: "S", on_hand: 2, unbound_sold: 2, available: 0 }]);
    });
  });

  it("the wrong size is refused at the scan; overriding it raises a review item; it can be unmatched before shipping", async () => {
    await expect(t.asUser(fulfill, (tx) => core.bindSaleItem(tx, s1, medium.id))).rejects.toThrow(/is M Logo Tee, but this order is for S Logo Tee/);
    const forced = await t.asUser(fulfill, (tx) => core.bindSaleItem(tx, s1, medium.id, { allowMismatch: true, userId: fulfill }));
    expect(forced.mismatch).toBe(true);
    await t.asUser(owner, async (tx) => {
      const ex = (await tx`select id, kind, status, sale_id from finance_exceptions where dedupe_key like ${"unit_mismatch:" + s1 + "%"}`)[0];
      expect(ex).toMatchObject({ kind: "unit_mismatch", status: "open", sale_id: s1 });
      expect((await reports.summary(tx, MAR())).completeness.reasons).toContain("1 transaction is waiting in the review list and not counted yet");
      // she catches it before it ships
      expect(await core.unbindSaleItem(tx, s1)).toEqual({ itemId: medium.id });
      expect((await tx`select status from items where id = ${medium.id}`)[0].status).toBe("in_stock");
      expect((await tx`select item_id, needs_unit, cogs_cents from sales where id = ${s1}`)[0]).toEqual({ item_id: null, needs_unit: true, cogs_cents: null });
      await acc.dismissException(tx, ex.id, "caught before it shipped; the right tee was scanned instead", owner);
      // the M tee then sells in person; she doesn't know the sales tax yet: unknown, not zero
      s3 = (await core.recordSale(tx, { itemId: medium.id, soldAt: at(3, 6), grossCents: 2000, marketplaceFeeCents: 0, processingFeeCents: 0, salesTaxCents: null, noOrder: true })).saleId;
    });
    await t.asUser(fulfill, async (tx) => { await core.bindSaleItem(tx, s1, small[0].id); await core.bindSaleItem(tx, s2, small[1].id); });
    await t.asUser(owner, async (tx) => {
      // once an order has shipped, the unit on it can no longer be swapped
      await tx`update orders set status = 'shipped', shipped_at = now() where id = (select order_id from sales where id = ${s2})`;
      await expect(tx.savepoint((sp) => core.unbindSaleItem(sp, s2))).rejects.toThrow(/already shipped/);
      refund3 = (await core.recordRefund(tx, { saleId: s3, amountCents: 500, refundedAt: at(3, 8), reason: "small hole" })).refundId;
      await acc.createExpense(tx, { spentOn: iso(3, 12), category: "equipment", amountCents: 5000, vendor: "Label printer" }, owner);
    });
  });

  it("every summary figure, the breakdown and the sales tax equal the hand-computed values", async () => {
    await t.asUser(owner, async (tx) => {
      const s = await reports.summary(tx, MAR());
      expect(s).toEqual({
        salesCount: 3, grossSalesCents: 6900, discountsCents: 0, shippingChargedCents: 400, refundsCents: 500,
        revenueCents: 6800, feesCents: 643, shippingCostCents: 350, cogsKnownCents: 3000,
        unknownCostSales: 0, estimatedCostSales: 3, estimatedFeeSales: 0,
        grossProfitCents: 3800, contributionCents: 2807, expensesCents: 5000, operatingProfitCents: -2193,
        provisional: true, provisionalReasons: ["3 sold items use an estimated cost"],
        tipsCents: 0, feeAdjustmentsCents: 0, shippingAdjustmentsCents: 0, otherAdjustmentsCents: 0, adjustmentsCount: 0,
        writeOffsCount: 0, writeOffsKnownCents: 0, writeOffsUnknownCount: 0, writeOffsEstimatedCount: 0,
        unboundSales: 0, salesTaxCollectedCents: 342, salesTaxUnknownSales: 1, openExceptions: 0,
        completeness: { status: "estimated", reasons: ["3 sold items use an estimated cost"] },
      });
      const ch = await acc.profitBy(tx, "channel", MAR());
      expect(byKey(ch, whatnot)).toMatchObject({ salesCount: 1, revenueCents: 2900, cogsKnownCents: 1000, feesCents: 303, shippingCostCents: 350, contributionCents: 1247 });
      expect(byKey(ch, ebay)).toMatchObject({ salesCount: 1, revenueCents: 2400, cogsKnownCents: 1000, feesCents: 340, shippingCostCents: 0, contributionCents: 1060 });
      expect(byKey(ch, null)).toMatchObject({ salesCount: 1, revenueCents: 1500, cogsKnownCents: 1000, contributionCents: 500 });
      expect(sumOf(ch, "contributionCents")).toBe(2807);
      const tax = await reports.salesTaxSummary(tx, MAR());
      expect(tax.period).toEqual({ collectedCents: 342, marketplaceHandledCents: 174, mayOweCents: 168, unknownSales: 1, remittedCents: 0 });
      expect(tax.allTime).toEqual({ mayOweCollectedCents: 623, marketplaceHandledCents: 570, remittedCents: 200, balanceCents: 423, unknownSales: 1 });
      // if her accountant later says eBay sends it in too, eBay's tax leaves the total she may owe: 4.23 - 3.15 - 1.68 = -0.60... so only January's in-person 1.40 remains, less the 2.00 sent
      await acc.setMarketplaceRemitsTax(tx, ebay, true);
      expect((await reports.salesTaxSummary(tx, MAR())).allTime).toMatchObject({ mayOweCollectedCents: 140, balanceCents: -60 });
      await acc.setMarketplaceRemitsTax(tx, ebay, false);
      // all three months together still add up
      const all = await reports.summary(tx, { from: month(1).from, to: month(4).from });
      expect(all.revenueCents).toBe(19600 + 21650 + 6800); expect(all.contributionCents).toBe(7991 + 7678 + 2807);
      expect(all.operatingProfitCents).toBe(3508 + 6178 - 2193);
    });
  });

  it("bank matching: one record, one line; amounts are checked; splits must add up; refunds can be matched", async () => {
    const csv = ["Date,Description,Amount,Ref", "03/10/2026,WHATNOT PAYOUT,20.00,B1", "03/11/2026,WHATNOT PAYOUT ADJ,20.00,B2", "03/12/2026,PRINTER DEPOSIT,-30.00,B3", "03/13/2026,PRINTER BALANCE,-20.00,B4",
      "03/13/2026,PRINTER EXTRA,-5.00,B5", "03/08/2026,VENMO REFUND,-5.00,B6", "03/14/2026,MYSTERY CREDIT,50.00,B7"].join("\n");
    await t.asUser(owner, async (tx) => {
      const r = await acc.importBankCsv(tx, { account: "Checking", filename: "march.csv", text: csv, mapping: { date: "Date", description: "Description", amount: "Amount", id: "Ref" }, userId: owner });
      expect(r).toMatchObject({ imported: 7, duplicates: 0, failed: 0, probableDuplicates: 0 });
      const line = async (d: string) => (await tx`select id from bank_transactions where description = ${d}`)[0].id as string;
      const payout = await acc.createPayout(tx, { paidOn: iso(3, 10), amountCents: 2000, channelId: whatnot });
      const printer = (await tx`select id from expenses where vendor = 'Label printer'`)[0].id as string;

      await acc.matchTransaction(tx, await line("WHATNOT PAYOUT"), "payout", payout);
      // a second line can't claim the same payout
      await expect(acc.matchTransaction(tx, await line("WHATNOT PAYOUT ADJ"), "payout", payout)).rejects.toThrow(/already matched to another bank line/);
      await expect(tx.savepoint((sp) => sp`update bank_transactions set matched_kind = 'payout', matched_id = ${payout} where description = 'WHATNOT PAYOUT ADJ'`)).rejects.toThrow(/bank_one_line_per_record/); // the database refuses it too
      // wrong direction is blocked outright; a different amount needs a typed reason
      await expect(acc.matchTransaction(tx, await line("MYSTERY CREDIT"), "expense", printer)).rejects.toThrow(/money coming in, but an expense here is money going out/);
      await expect(acc.matchTransaction(tx, await line("PRINTER DEPOSIT"), "expense", printer)).rejects.toThrow(/\$30\.00 but the record is \$50\.00/);
      // a split has to add up exactly: 30 + 5 is not 50; 30 + 20 is
      await expect(acc.matchSplit(tx, "expense", printer, [await line("PRINTER DEPOSIT"), await line("PRINTER EXTRA")])).rejects.toThrow(/add up to \$35\.00, but the record is \$50\.00/);
      await expect(acc.matchSplit(tx, "expense", printer, [await line("PRINTER DEPOSIT")])).rejects.toThrow(/at least two/);
      expect(await acc.matchSplit(tx, "expense", printer, [await line("PRINTER DEPOSIT"), await line("PRINTER BALANCE")])).toEqual({ lines: 2, totalCents: -5000 });
      expect((await tx`select count(*)::int as n from bank_transactions where matched_kind = 'expense' and matched_id = ${printer} and match_split`)[0].n).toBe(2);
      // undoing one line of a split undoes the whole split
      expect(await acc.unmatchTransaction(tx, await line("PRINTER BALANCE"))).toEqual({ unmatched: 2 });
      await acc.matchSplit(tx, "expense", printer, [await line("PRINTER DEPOSIT"), await line("PRINTER BALANCE")]);
      // with a reason, a line whose amount differs can be matched, and the reason is kept
      const small5 = await acc.createExpense(tx, { spentOn: iso(3, 13), category: "equipment", amountCents: 450, vendor: "Printer cable" }, owner);
      await acc.matchTransaction(tx, await line("PRINTER EXTRA"), "expense", small5, { reason: "0.50 card surcharge" });
      expect((await tx`select match_reason from bank_transactions where description = 'PRINTER EXTRA'`)[0].match_reason).toBe("0.50 card surcharge");
      // the refund she sent the in-person buyer shows up as a suggestion and as a match kind
      const open = await acc.unmatchedTransactionsPage(tx, { q: "venmo" });
      expect(open.total).toBe(1);
      expect(open.rows[0].suggestions[0]).toMatchObject({ kind: "refund", id: refund3, daysApart: 0 });
      await acc.matchTransaction(tx, open.rows[0].id, "refund", refund3);
      // reversing a matched refund frees its bank line rather than leaving it pointing at nothing
      await acc.unmatchTransaction(tx, open.rows[0].id);
      const again = await core.recordRefund(tx, { saleId: s3, amountCents: 500, refundedAt: at(3, 9) });
      await acc.matchTransaction(tx, open.rows[0].id, "refund", again.refundId);
      await core.reverseRefund(tx, again.refundId, { reason: "entered twice" });
      expect((await tx`select matched_kind, matched_id from bank_transactions where id = ${open.rows[0].id}`)[0]).toEqual({ matched_kind: null, matched_id: null });
      await acc.matchTransaction(tx, open.rows[0].id, "refund", refund3);
      await acc.matchTransaction(tx, await line("WHATNOT PAYOUT ADJ"), "ignored");
      expect((await reports.summary(tx, MAR())).refundsCents).toBe(500);
    });
  });

  it("a re-exported bank file with new ids is neither imported again nor silently skipped", async () => {
    await t.asUser(owner, async (tx) => {
      const before = (await tx`select count(*)::int as n from bank_transactions`)[0].n as number;
      // the same three lines again, but the bank's export gives them different ids this time, plus one new line
      const again = ["Date,Description,Amount,Ref", "03/10/2026,WHATNOT PAYOUT,20.00,X-900", "03/12/2026,PRINTER DEPOSIT,-30.00,X-901", "03/14/2026,MYSTERY CREDIT,50.00,X-902", "03/20/2026,POSTAGE,-8.25,X-903"].join("\n");
      const r = await acc.importBankCsv(tx, { account: "Checking", filename: "march-reexport.csv", text: again, mapping: { date: "Date", description: "Description", amount: "Amount", id: "Ref" }, userId: owner });
      expect(r).toMatchObject({ total: 4, imported: 1, duplicates: 0, failed: 0, probableDuplicates: 3 });
      expect((await tx`select count(*)::int as n from bank_transactions`)[0].n).toBe(before + 1);
      const ex = await acc.listExceptionsPage(tx, { source: "bank_import" });
      expect(ex.total).toBe(3); expect(ex.rows.every((e) => e.kind === "probable_duplicate" && e.status === "open")).toBe(true);
      expect(ex.rows[0].explanation).toMatch(/held back instead of being added twice/);
      // bank-only review items don't make profit "incomplete": they can't change it
      expect((await reports.summary(tx, MAR())).openExceptions).toBe(0);
      // importing the re-export a second time raises nothing new
      expect(await acc.importBankCsv(tx, { account: "Checking", text: again, mapping: { date: "Date", description: "Description", amount: "Amount", id: "Ref" } })).toMatchObject({ imported: 0, duplicates: 1, probableDuplicates: 3 });
      expect((await acc.listExceptionsPage(tx, { source: "bank_import" })).total).toBe(3);
      // she decides: one really was a second, separate deposit; the others are repeats
      const credit = ex.rows.find((e) => (e.raw as { description: string }).description === "MYSTERY CREDIT")!;
      const added = await acc.importBankLineFromException(tx, credit.id, owner);
      expect((await tx`select description, amount_cents, external_key from bank_transactions where id = ${added}`)[0]).toEqual({ description: "MYSTERY CREDIT", amount_cents: 5000, external_key: "id:X-902" });
      for (const e of ex.rows.filter((x) => x.id !== credit.id)) await acc.dismissException(tx, e.id, "same line as the first export", owner);
      // dismissed ones are remembered: a third import counts them as already had, not as waiting
      expect(await acc.importBankCsv(tx, { account: "Checking", text: again, mapping: { date: "Date", description: "Description", amount: "Amount", id: "Ref" } })).toMatchObject({ imported: 0, duplicates: 4, probableDuplicates: 0 });
      // two genuinely identical lines inside ONE file are still two transactions
      const twins = await acc.importBankCsv(tx, { account: "Card", text: "Date,Description,Amount\n03/21/2026,COFFEE,-4.50\n03/21/2026,COFFEE,-4.50\n", mapping: { date: "Date", description: "Description", amount: "Amount" } });
      expect(twins).toMatchObject({ imported: 2, probableDuplicates: 0 });
    });
  });
});

describe("rules that hold everywhere", () => {
  it("live shows: an item a show put on hold is sold by that show without an override, and by nothing else", async () => {
    await t.asUser(owner, async (tx) => {
      const show = (await tx`insert into shows(channel_id, title, status) values (${whatnot}, 'Sunday show', 'live') returning id`)[0].id;
      const other = (await tx`insert into shows(channel_id, title, status) values (${whatnot}, 'Another show', 'live') returning id`)[0].id;
      const [hat] = await core.createItems(tx, { count: 1, quickName: "sun hat" });
      await tx`insert into show_items(show_id, item_id, position, result, sold_price_cents) values (${show}, ${hat.id}, 1, 'sold', 1500)`;
      await tx`update items set status = 'reserved' where id = ${hat.id}`; // what a partner without money access leaves behind
      const sale = { itemId: hat.id, channelId: whatnot, soldAt: at(4, 20), grossCents: 1500 };
      await expect(core.recordSale(tx, sale)).rejects.toThrow(/on hold/);
      await expect(core.recordSale(tx, { ...sale, showId: other })).rejects.toThrow(/on hold/);
      const made = await core.recordSale(tx, { ...sale, showId: show });
      expect(made.needsUnit).toBe(false);
      expect((await tx`select count(*)::int as n from corrections where entity = 'items' and entity_id = ${hat.id}`)[0].n).toBe(0); // not an override
    });
  });

  it("when a matched unit is listed elsewhere, matching it raises the same take-down to-dos a normal sale does", async () => {
    await t.asUser(owner, async (tx) => {
      const p = (await tx`insert into products(name) values ('Canvas Tote') returning id`)[0].id;
      const [a, b] = await core.createItems(tx, { count: 2, productId: p });
      const listing = (await tx`insert into listings(item_id, channel_id, status, title, price_cents) values (${b.id}, ${ebay}, 'active', 'Canvas Tote', 2500) returning id`)[0].id;
      await tx`update items set status = 'listed' where id = ${b.id}`;
      const sale = await core.recordSale(tx, { productId: p, channelId: whatnot, soldAt: at(4, 21), grossCents: 2200, marketplaceFeeCents: 0, processingFeeCents: 0 });
      const out = await core.bindSaleItem(tx, sale.saleId, b.id);
      expect(out.delistTasks).toBe(1);
      expect((await tx`select status from listings where id = ${listing}`)[0].status).toBe("delist_needed");
      expect((await tx`select kind, urgency, status from tasks where listing_id = ${listing}`)[0]).toEqual({ kind: "delist", urgency: "urgent", status: "open" });
      // unmatching before it ships withdraws the take-down and puts the listing back
      await core.unbindSaleItem(tx, sale.saleId);
      expect((await tx`select status from listings where id = ${listing}`)[0].status).toBe("active");
      expect((await tx`select status from items where id = ${b.id}`)[0].status).toBe("listed");
      await core.bindSaleItem(tx, sale.saleId, a.id);
      await core.cancelSale(tx, sale.saleId, { reason: "tidy up" });
    });
  });

  it("items already marked donated or thrown away get no cost claim until she confirms each one", async () => {
    await t.asUser(owner, async (tx) => {
      const [old] = await core.createItems(tx, { count: 1, quickName: "old sweater" });
      await core.setItemCost(tx, old.id, 900, "verified", owner);
      await tx`update items set status = 'donated' where id = ${old.id}`; // how it was done before write-offs existed
      const before = await reports.summary(tx, { from: month(1).from, to: month(12).from });
      expect(await acc.writeOffCandidateCount(tx)).toBe(1);
      const list = await acc.writeOffCandidatesPage(tx);
      expect(list.rows[0]).toMatchObject({ id: old.id, status: "donated", cost_cents: 900 });
      expect((await tx`select count(*)::int as n from write_offs where item_id = ${old.id}`)[0].n).toBe(0);
      await core.writeOffItem(tx, old.id, "donated", { date: iso(5, 2), userId: owner });
      const after = await reports.summary(tx, { from: month(1).from, to: month(12).from });
      expect(after.writeOffsKnownCents).toBe(before.writeOffsKnownCents + 900);
      expect(after.operatingProfitCents).toBe(before.operatingProfitCents - 900);
      expect(await acc.writeOffCandidateCount(tx)).toBe(0);
      expect((await reports.writeOffsByKind(tx, month(5))).find((w) => w.kind === "donated")).toEqual({ kind: "donated", count: 1, knownCents: 900, unknownCount: 0 });
    });
  });

  it("purchases: a mistaken one can be deleted only when empty, and the history keeps it", async () => {
    await t.asUser(owner, async (tx) => {
      const dup = (await pur.createPurchase(tx, { supplierName: "Outlet", purchaseDate: iso(2, 1), costBasis: "verified", merchandiseCents: 4000, qtyPurchased: 1 }, owner)).id;
      const [it0] = await core.createItems(tx, { count: 1, quickName: "entered twice", lotId: dup });
      await pur.applyAllocation(tx, dup, "equal", owner);
      await expect(pur.deletePurchase(tx, dup, { reason: "entered twice" })).rejects.toThrow(/still has 1 item/);
      await pur.detachItem(tx, dup, it0.id, owner);
      expect((await tx`select cost_cents, cost_status from item_costs where item_id = ${it0.id}`)[0]).toEqual({ cost_cents: null, cost_status: "unknown" }); // detached: unknown again, never zero
      await expect(pur.deletePurchase(tx, dup, { reason: "" })).rejects.toThrow(/why/i);
      await pur.deletePurchase(tx, dup, { reason: "entered twice", userId: owner });
      expect((await tx`select count(*)::int as n from purchase_lots where id = ${dup}`)[0].n).toBe(0);
      expect((await tx`select action, reason, before ->> 'merchandise_cents' as was from audit_log where entity = 'purchase_lots' and entity_id = ${dup} order by id desc limit 1`)[0]).toEqual({ action: "delete", reason: "entered twice", was: "4000" });
    });
  });

  it("lists page in the database with true totals, and exports are never cut off", async () => {
    await t.asUser(owner, async (tx) => {
      for (let k = 0; k < 7; k++) await acc.createExpense(tx, { spentOn: iso(6, 1 + k), category: "packaging", amountCents: 100 + k, vendor: `Pager ${k}` }, owner);
      const p1 = await acc.listExpensesPage(tx, { q: "pager", pageSize: 3, page: 1 }), p3 = await acc.listExpensesPage(tx, { q: "pager", pageSize: 3, page: 3 });
      expect(p1).toMatchObject({ total: 7, pages: 3, page: 1, totalCents: 721 }); expect(p1.rows.map((r) => r.vendor)).toEqual(["Pager 6", "Pager 5", "Pager 4"]);
      expect(p3.rows.map((r) => r.vendor)).toEqual(["Pager 0"]);
      const sales = await acc.listSalesPage(tx, { pageSize: 4, page: 2 });
      expect(sales.total).toBeGreaterThan(8); expect(sales.rows.length).toBe(4); expect(sales.pages).toBe(Math.ceil(sales.total / 4));
      expect((await acc.listSalesPage(tx, { show: "waiting" })).total).toBe(0);
      expect((await acc.listSalesPage(tx, { from: iso(3, 1), to: iso(3, 31) })).total).toBe(3);
      const lots = await pur.listPurchasesPage(tx, { pageSize: 2 });
      expect(lots.total).toBe(4); expect(lots.rows.length).toBe(2); expect((await pur.listPurchasesPage(tx, { show: "unknown" })).total).toBe(1);
      const queue = await pur.costQueuePage(tx, "name", { pageSize: 1 });
      const full = await pur.costQueue(tx, "name");
      expect(queue.total).toBe(full.length); expect(queue.items).toBe(full.reduce((a, g) => a + g.count, 0));
      expect(queue.rows[0]).toMatchObject({ count: full.find((g) => g.key === queue.rows[0].key)!.count }); expect(queue.rows[0].count).toBe(Math.max(...full.filter((g) => (g.sold > 0) === (queue.rows[0].sold > 0)).map((g) => g.count)));
      expect((await acc.listPayoutsPage(tx, { channelId: whatnot })).total).toBe(2);
      expect((await acc.listOwnerEntriesPage(tx)).total).toBe(0);
      expect((await acc.unmatchedTransactionsPage(tx, { pageSize: 1 })).rows.length).toBe(1);
      expect(await acc.countAudit(tx, { entity: "sales" })).toBe((await acc.listAudit(tx, { entity: "sales", limit: 500 })).length);
      expect((await acc.countAudit(tx, { correctionsOnly: true }))).toBeGreaterThan(10);
      // exports read in chunks until the data runs out: every audit row and every sale is there
      const audit = await acc.exportDataset(tx, "audit");
      expect(audit.rows.length).toBe((await tx`select count(*)::int as n from audit_log`)[0].n);
      expect(audit.rows.some((r) => r[audit.headers.indexOf("reason_given")] === "typed the wrong price")).toBe(true);
      const all = await reports.summary(tx, { from: month(1).from, to: reports.tzDayStart(2027, 0, 1) });
      const sx = await acc.exportDataset(tx, "sales");
      const cents = (v: unknown) => Math.round(Number(v) * 100);
      expect(sx.rows.reduce((a, r) => a + cents(r[sx.headers.indexOf("net_revenue")]), 0)).toBe(all.revenueCents - all.tipsCents);
      expect(sx.rows.reduce((a, r) => a + cents(r[sx.headers.indexOf("sales_tax_collected")] || 0), 0) - sx.rows.reduce((a, r) => a + cents(r[sx.headers.indexOf("sales_tax_refunded")] || 0), 0)).toBe(all.salesTaxCollectedCents);
      const adj = await acc.exportDataset(tx, "adjustments");
      expect(adj.rows.filter((r) => r[2] === "tip").reduce((a, r) => a + cents(r[3]), 0)).toBe(all.tipsCents);
      const tax = await acc.exportDataset(tx, "sales_tax");
      expect(tax.rows.some((r) => r[9] === "amount not known")).toBe(true);
      expect((await acc.exportDataset(tx, "write_offs")).rows.length).toBe((await tx`select count(*)::int as n from write_offs where undone_at is null`)[0].n);
      expect((await acc.exportDataset(tx, "review_list")).rows.length).toBe((await tx`select count(*)::int as n from finance_exceptions`)[0].n);
    });
  });

  it("access: floor staff see none of the new money records; the accountant reads but cannot change", async () => {
    for (const table of ["write_offs", "sale_adjustments", "finance_exceptions", "sales_tax_remittances", "corrections"]) {
      expect(await denied(t.asUser(assistant, (tx) => tx`select * from ${tx(table)} limit 1`)), table).toBe(true);
      expect((await t.asUser(accountant, (tx) => tx`select count(*)::int as n from ${tx(table)}`))[0].n, table).toBeGreaterThan(0);
    }
    expect(await denied(t.asUser(accountant, (tx) => core.raiseException(tx, { source: "manual", kind: "x", summary: "nope" })))).toBe(true);
    expect(await denied(t.asUser(accountant, (tx) => tx`update finance_exceptions set status = 'dismissed', resolution = 'x' where status = 'open' returning id`))).toBe(true);
    expect(await denied(t.asUser(assistant, (tx) => core.recordAdjustment(tx, { kind: "tip", amountCents: 100 })))).toBe(true);
    expect((await t.asUser(fulfill, (tx) => acc.listExceptionsPage(tx, { status: "all" }))).total).toBe(0);
    const anySale = (await t.asUser(owner, (tx) => tx`select id, gross_cents from sales where status = 'completed' limit 1`))[0];
    await expect(t.asUser(accountant, (tx) => core.updateSale(tx, anySale.id, { grossCents: 1 }, { reason: "no" }))).rejects.toThrow();
    expect((await t.asUser(owner, (tx) => tx`select gross_cents from sales where id = ${anySale.id}`))[0].gross_cents).toBe(anySale.gross_cents);
    // availability and pick lines are for everyone on the team and carry no money
    const cols = (await t.asUser(assistant, (tx) => tx`select * from v_availability limit 1`))[0];
    expect(Object.keys(cols).filter((k) => /cents|cost|fee|price/.test(k))).toEqual([]);
    await expect(t.asUser(assistant, (tx) => (tx as Tx)`select app.unbind_sale_item('00000000-0000-0000-0000-000000000000')`)).rejects.toThrow(/not allowed/);
  });
});

describe("screens and form actions (rendered on the server against the real database; not a browser test)", () => {
  const as = (userId: string | null, role = "owner", canFin = true) => { who.ctx = userId ? { userId, profile: { role, display_name: role }, canFin, isAdmin: role === "owner", db: <T,>(fn: (tx: never) => Promise<T>) => t.asUser(userId, fn as never) } : null; };
  const html = async (node: unknown) => renderToStaticMarkup((await node) as never);
  const sp = <T,>(v: T) => Promise.resolve(v);
  const form = (o: Record<string, string>) => { const fd = new FormData(); for (const [k, v] of Object.entries(o)) fd.set(k, v); return fd; };

  it("the Money page keeps revenue, payouts and cash apart, labels how sure the figures are, and counts the review list", async () => {
    as(owner);
    await t.asUser(owner, (tx) => core.raiseException(tx, { source: "whatnot_report", kind: "refund", summary: "Refund on an order the app couldn't find", amountCents: -1200, raw: { order: "WN-9999" }, dedupeKey: "screen:refund" }));
    const Money = (await import("@/app/(app)/money/page")).default;
    const jan = await html(Money({ searchParams: sp({ period: "custom", from: "2026-01-01", to: "2026-01-31" }) }));
    for (const text of ["1. What I earned from selling", "2. What marketplaces have paid me", "3. Cash that actually moved", "$196.00", "$79.91", "$35.08", "Incomplete", "Inventory written off",
      "Owed at start", "Owed at end", "Still owed", "$84.46", "$4.46", "$17.95", "Sales tax collected (not income)", "1 thing needs a look", "Open the review list", "Collected straight from buyers", "$21.40", "Marketplaces still owe me"]) expect(jan, text).toContain(text);
    const feb = await html(Money({ searchParams: sp({ period: "custom", from: "2026-02-01", to: "2026-02-28" }) }));
    for (const text of ["$216.50", "$76.78", "$46.32", "$110.87"]) expect(feb, text).toContain(text); // February's "owed at end" carries January forward
    const rep = await html((await import("@/app/(app)/money/reports/page")).default({ searchParams: sp({ period: "custom", from: "2026-01-01", to: "2026-01-31" }) }));
    for (const text of ["Tips from buyers", "Inventory written off", "1 damaged", "How sure", "Earned, paid out and still owed", "Operating profit", "$35.08", "Tips and adjustments (CSV)", "Review list (not yet counted) (CSV)"]) expect(rep, text).toContain(text);
  });

  it("the review list shows each item in plain words with its source row, and every action works from the form", async () => {
    as(owner);
    const Page = (await import("@/app/(app)/money/exceptions/page")).default;
    const M = await import("@/app/(app)/money/actions");
    const page = await html(Page({ searchParams: sp({}) }));
    for (const text of ["Review list", "1 waiting for you", "Refund on an order the app couldn&#x27;t find", "Whatnot report", "The file shows a refund", "See the original row", "WN-9999", "Record it as a tip or adjustment", "It belongs to a sale", "It was a business expense", "Dismiss it"]) expect(page, text).toContain(text);
    const id = (await t.asUser(owner, (tx) => tx`select id from finance_exceptions where dedupe_key = 'screen:refund'`))[0].id as string;
    expect(await M.resolveExceptionAction(id, form({ intent: "dismiss", reason: "" }))).toMatchObject({ ok: false, error: expect.stringMatching(/why/i) });
    expect(await M.resolveExceptionAction(id, form({ intent: "link_sale", sale_ref: "NO-SUCH-ORDER", note: "x" }))).toMatchObject({ ok: false, error: expect.stringMatching(/No sale found/) });
    expect(await M.resolveExceptionAction(id, form({ intent: "link_sale", sale_ref: "WN-1001", note: "refund recorded on the sale" }))).toMatchObject({ ok: true });
    expect((await t.asUser(owner, (tx) => tx`select status, linked_entity, sale_id is not null as linked from finance_exceptions where id = ${id}`))[0]).toEqual({ status: "resolved", linked_entity: "sales", linked: true });
    expect(await html(Page({ searchParams: sp({}) }))).toContain("Nothing needs a look");
    expect(await html(Page({ searchParams: sp({ show: "resolved" }) }))).toContain("refund recorded on the sale");
    expect(await M.resolveExceptionAction(id, form({ intent: "reopen" }))).toMatchObject({ ok: true });
    expect(await M.resolveExceptionAction(id, form({ intent: "adjustment", kind: "other", amount: "-12.00", happened_on: "2026-07-01", note: "counted as other" }))).toMatchObject({ ok: true });
    expect((await t.asUser(owner, (tx) => reports.summary(tx, month(7)))).otherAdjustmentsCents).toBe(-1200);
    as(accountant, "accountant");
    expect(await M.resolveExceptionAction(id, form({ intent: "reopen" }))).toMatchObject({ ok: false, error: expect.stringMatching(/can't change/) });
    expect(await html(Page({ searchParams: sp({ show: "all" }) }))).not.toContain("Put back in the waiting list");
  });

  it("the sale page corrects a sale, its cost and its refund, and undoes a sale, all with a reason", async () => {
    as(owner);
    const S = await import("@/app/(app)/sales/actions");
    const Sale = (await import("@/app/(app)/sales/[id]/page")).default;
    const [cap] = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "ball cap" }));
    const saleId = (await t.asUser(owner, (tx) => core.recordSale(tx, { itemId: cap.id, channelId: ebay, soldAt: at(8, 3), grossCents: 1500, order: { externalOrderId: "EB-8001", buyer: "eve" } }))).saleId;
    const page = await html(Sale({ params: sp({ id: saleId }), searchParams: sp({}) }));
    for (const text of ["Fix a mistake", "Correct this sale", "Correct what this item cost", "This sale never happened. Undo it", "Why are you changing this?", "Incomplete", "Sales tax collected (not income)", "History of this sale"]) expect(page, text).toContain(text);
    expect(await S.updateSaleAction(saleId, form({ price: "16.00", discount: "0.00", shipping_charged: "0.00", shipping_cost: "0.00", marketplace_fee: "1.50", processing_fee: "0.75", was_marketplace_fee: "150", was_processing_fee: "75", sales_tax: "1.12", channel_id: ebay, sold_on: "2026-08-03", was_sold_on: "2026-08-03", buyer: "eve", order_number: "EB-8001", reason: "" })))
      .toMatchObject({ ok: false, error: expect.stringMatching(/why/i) });
    // fees were an estimate (1.50 + 0.75); she changes only the price and the tax, so the estimate is worked out again from 16.00
    const ok = await S.updateSaleAction(saleId, form({ price: "16.00", discount: "0.00", shipping_charged: "0.00", shipping_cost: "0.00", marketplace_fee: "1.50", processing_fee: "0.75", was_marketplace_fee: "150", was_processing_fee: "75", sales_tax: "1.12", channel_id: ebay, sold_on: "2026-08-03", was_sold_on: "2026-08-03", buyer: "eve", order_number: "EB-8001", reason: "sold for 16" }));
    expect(ok).toMatchObject({ ok: true, data: { message: expect.stringMatching(/price/) } });
    expect((await t.asUser(owner, (tx) => tx`select gross_cents, marketplace_fee_cents, processing_fee_cents, fees_estimated, sales_tax_cents from sales where id = ${saleId}`))[0]).toEqual({ gross_cents: 1600, marketplace_fee_cents: 160, processing_fee_cents: 78, fees_estimated: true, sales_tax_cents: 112 });
    // typing a different fee makes the fees actual
    await S.updateSaleAction(saleId, form({ price: "16.00", discount: "0.00", shipping_charged: "0.00", shipping_cost: "0.00", marketplace_fee: "1.70", processing_fee: "0.78", was_marketplace_fee: "160", was_processing_fee: "78", sales_tax: "", channel_id: ebay, sold_on: "2026-08-03", was_sold_on: "2026-08-03", buyer: "eve", order_number: "EB-8001", reason: "real fee from the invoice" }));
    expect((await t.asUser(owner, (tx) => tx`select marketplace_fee_cents, processing_fee_cents, fees_estimated, sales_tax_cents from sales where id = ${saleId}`))[0]).toEqual({ marketplace_fee_cents: 170, processing_fee_cents: 78, fees_estimated: false, sales_tax_cents: null }); // blank tax = unknown, not zero
    expect(await S.correctCostAction(saleId, cap.id, form({ cost: "4.00", certainty: "verified", reason: "found the receipt" }))).toMatchObject({ ok: true });
    expect((await t.asUser(owner, (tx) => tx`select profit_cents::int as p, cogs_cents::int as c from v_sale_profit where sale_id = ${saleId}`))[0]).toEqual({ p: 1600 - 248 - 400, c: 400 });
    // a refund, corrected, then taken back
    await S.recordRefundAction(saleId, form({ amount: "3.00" }));
    const refund = (await t.asUser(owner, (tx) => tx`select id from refunds where sale_id = ${saleId}`))[0].id as string;
    expect(await S.refundCorrectionAction(saleId, refund, form({ intent: "save", amount: "4.00", fee_refund: "0.00", return_shipping: "0.00", reason: "it was 4.00" }))).toMatchObject({ ok: true });
    const mid = await html(Sale({ params: sp({ id: saleId }), searchParams: sp({}) }));
    for (const text of ["Fix or take back this entry", "Reason given: ", "it was 4.00", "found the receipt", "$4.00", "Verified"]) expect(mid, text).toContain(text);
    expect(mid).not.toContain("This sale never happened. Undo it"); // a refunded sale can't be undone
    expect(await S.refundCorrectionAction(saleId, refund, form({ intent: "reverse", reason: "wrong sale" }))).toMatchObject({ ok: true, data: { message: expect.stringMatching(/stands again/) } });
    expect(await S.cancelSaleAction(saleId, form({ reason: "" }))).toMatchObject({ ok: false });
    expect(await S.cancelSaleAction(saleId, form({ reason: "order was canceled" }))).toMatchObject({ ok: true });
    const gone = await html(Sale({ params: sp({ id: saleId }), searchParams: sp({}) }));
    expect(gone).toContain("This sale was undone"); expect(gone).toContain("order was canceled");
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${cap.id}`))[0].status).toBe("in_stock");
  });

  it("holds and sales tax on the record-a-sale form; write-offs, adjustments, tax and paged lists render and save", async () => {
    as(owner);
    const S = await import("@/app/(app)/sales/actions");
    const M = await import("@/app/(app)/money/actions");
    const redirected = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { const d = String((e as { digest?: string }).digest ?? ""); if (!d.startsWith("NEXT_REDIRECT")) throw e; return d.split(";")[2]; } };
    const [mug, vase] = await t.asUser(owner, (tx) => core.createItems(tx, { count: 2, quickName: "ceramic" }));
    await t.asUser(owner, (tx) => tx`update items set status = 'reserved' where id = ${mug.id}`);
    expect(await S.lookupItemAction(mug.item_code)).toMatchObject({ ok: true, data: { onHold: true, blocked: null } });
    expect(await S.recordSaleAction(form({ item_id: mug.id, price: "9.00", in_person: "on" }))).toMatchObject({ ok: false, error: expect.stringMatching(/on hold/) });
    const to = await redirected(S.recordSaleAction(form({ item_id: mug.id, price: "9.00", in_person: "on", override_hold: "on", sales_tax: "0.63", sold_on: "2026-09-01" })));
    expect(to).toMatch(/^\/sales\//);
    expect((await t.asUser(owner, (tx) => tx`select sales_tax_cents, (sold_at at time zone 'America/Chicago')::date::text as d from sales where item_id = ${mug.id}`))[0]).toEqual({ sales_tax_cents: 63, d: "2026-09-01" });
    expect(await html((await import("@/app/(app)/sales/new/page")).default({ searchParams: sp({ item: vase.item_code }) }))).toContain("Record a sale");

    expect(await M.writeOffAction(form({ item: vase.item_code, kind: "disposed", happened_on: "2026-09-02", note: "chipped" }))).toMatchObject({ ok: true, data: { message: expect.stringMatching(/cost unknown, not as \$0/) } });
    const wo = await html((await import("@/app/(app)/money/writeoffs/page")).default({ searchParams: sp({}) }));
    for (const text of ["Written off so far", "ceramic", "Thrown away", "Cost unknown", "Undo this write-off", "chipped"]) expect(wo, text).toContain(text);
    const woId = (await t.asUser(owner, (tx) => tx`select id from write_offs where item_id = ${vase.id}`))[0].id as string;
    expect(await M.undoWriteOffAction(woId, form({ reason: "it was fine after all" }))).toMatchObject({ ok: true, data: { message: expect.stringMatching(/in stock again/) } });

    expect(await M.saveAdjustmentAction(form({ kind: "shipping_adjustment", amount: "-1.10", channel_id: whatnot, happened_on: "2026-09-03", reference: "WN-SHIP-1" }))).toMatchObject({ ok: true });
    expect(await M.saveAdjustmentAction(form({ kind: "shipping_adjustment", amount: "-1.10", channel_id: whatnot, happened_on: "2026-09-03", reference: "WN-SHIP-1" }))).toMatchObject({ ok: true, data: { message: expect.stringMatching(/already recorded/) } });
    expect((await t.asUser(owner, (tx) => reports.summary(tx, month(9)))).shippingCostCents).toBe(110);
    const adjPage = await html((await import("@/app/(app)/money/adjustments/page")).default({ searchParams: sp({}) }));
    for (const text of ["Tips and adjustments", "Shipping adjustment", "Changes shipping cost", "$1.10"]) expect(adjPage, text).toContain(text);

    const Tax = (await import("@/app/(app)/money/tax/page")).default;
    const tax = await html(Tax({ searchParams: sp({ period: "custom", from: "2026-01-01", to: "2026-01-31" }) }));
    for (const text of ["It doesn&#x27;t give tax advice", "Ask your accountant whether the marketplace collects and remits for you", "Tax you may owe", "Marketplace sends it in", "I send it in", "$8.51", "$3.96", "$4.55", "Whatnot", "Record a payment"]) expect(tax, text).toContain(text);
    expect(tax).not.toMatch(/you (must|are required to|owe) (collect|remit|pay)/i); // no statement of tax law
    expect(await M.saveTaxRemittanceAction(null, form({ paid_on: "2026-09-10", amount: "1.00", period_note: "Q3" }))).toMatchObject({ ok: true });
    expect(await M.setRemitsTaxAction(ebay, form({ remits: "yes" }))).toMatchObject({ ok: true });
    expect(await M.setRemitsTaxAction(ebay, form({ remits: "no" }))).toMatchObject({ ok: true });
    expect(await M.saveSalesTaxSettingsAction(form({ track: "on", note: "files quarterly" }))).toMatchObject({ ok: true, data: { message: "Sales tax tracking is on." } });

    // paged lists: page 2 of the sales list, the bank matching screen with its split box, the change history with reasons
    const list = await html((await import("@/app/(app)/sales/page")).default({ searchParams: sp({ page: "2" }) }));
    expect(list).toMatch(/Showing 1 to \d+ of \d+ sales/); // a page number past the end shows the last page, not an empty list
    const first = await html((await import("@/app/(app)/sales/page")).default({ searchParams: sp({}) }));
    expect(first).toMatch(/\d+ sales, /); expect(first).not.toContain("showing the most recent 300");
    const match = await html((await import("@/app/(app)/money/bank/match/page")).default({ searchParams: sp({}) }));
    for (const text of ["Match bank lines", "One record paid in several pieces", "If the amounts are different, why?", "Recently matched", "(split)", "Not business. Ignore this line"]) expect(match, text).toContain(text);
    const audit = await html((await import("@/app/(app)/money/audit/page")).default({ searchParams: sp({ only: "corrections" }) }));
    expect(audit).toContain("Reason given: "); expect(audit).toMatch(/[\d,]+ changes made as corrections/);
    const lists = { expenses: (await import("@/app/(app)/money/expenses/page")).default, payouts: (await import("@/app/(app)/money/payouts/page")).default, owner: (await import("@/app/(app)/money/owner/page")).default, bank: (await import("@/app/(app)/money/bank/page")).default };
    for (const [name, Page] of Object.entries(lists)) expect(await html(Page({ searchParams: sp({}) })), name).toMatch(name === "bank" ? /Imports/ : name === "owner" ? /Nothing recorded yet/ : /Showing 1 to \d+ of \d+/);
    for (const p of [(await import("@/app/(app)/purchases/page")).default({ searchParams: sp({}) }), (await import("@/app/(app)/purchases/costs/page")).default({ searchParams: sp({ by: "name" }) })]) expect(await html(p)).toMatch(/Showing 1 to \d+ of \d+/);
  });

  it("a purchase is edited with a reason and deleted from its page once it is empty", async () => {
    as(owner);
    const P = await import("@/app/(app)/purchases/actions");
    const redirected = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { const d = String((e as { digest?: string }).digest ?? ""); if (!d.startsWith("NEXT_REDIRECT")) throw e; return d.split(";")[2]; } };
    const lot = (await t.asUser(owner, (tx) => pur.createPurchase(tx, { supplierName: "Flea market", purchaseDate: "2026-10-01", costBasis: "verified", merchandiseCents: 2000 }, owner))).id;
    const edit = await html((await import("@/app/(app)/purchases/[id]/edit/page")).default({ params: sp({ id: lot }) }));
    expect(edit).toContain("Why are you changing this purchase?");
    expect(await redirected(P.updatePurchaseAction(lot, form({ supplier: "Flea market", purchase_date: "2026-10-02", cost_basis: "verified", merchandise: "22.00", reason: "date and price were off" })))).toBe(`/purchases/${lot}?saved=1`);
    expect((await t.asUser(owner, (tx) => tx`select reason from audit_log where entity = 'purchase_lots' and entity_id = ${lot} and action = 'update'`))[0].reason).toBe("date and price were off");
    const detail = await html((await import("@/app/(app)/purchases/[id]/page")).default({ params: sp({ id: lot }), searchParams: sp({}) }));
    expect(detail).toContain("Entered by mistake? Delete this purchase"); expect(detail).toContain("It has no items, so it can be deleted");
    expect(await P.deletePurchaseAction(lot, form({ reason: "" }))).toMatchObject({ ok: false });
    expect(await redirected(P.deletePurchaseAction(lot, form({ reason: "not a business purchase" })))).toBe("/purchases?deleted=1");
  });
});
