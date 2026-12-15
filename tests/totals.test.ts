import { describe, expect, it } from "vitest";
import { testDb } from "./helpers";

describe("acceptance: financial totals", () => {
  it("produces accurate totals from a controlled dataset", async () => {
    const u = await testDb("totals"); const o = await u.makeUser("owner"); // one database per test file
    const c = await import("@/server/core"); const rp = await import("@/server/reports");
    await u.asUser(o, async (tx) => {
      const lot = (await tx`insert into purchase_lots(merchandise_cents, shipping_cents, qty_purchased, purchase_date) values (9000, 1000, 4, '2026-03-01') returning id`)[0].id;
      const its = await c.createItems(tx, { count: 4, lotId: lot, quickName: "tee" });
      await c.allocateLotCosts(tx, lot); // 2500 each
      const s1 = await c.recordSale(tx, { itemId: its[0].id, grossCents: 6000, discountCents: 500, shippingChargedCents: 600, marketplaceFeeCents: 488, processingFeeCents: 207, shippingCostCents: 550, soldAt: "2026-03-10", noOrder: true });
      await c.recordSale(tx, { itemId: its[1].id, grossCents: 4000, marketplaceFeeCents: 320, processingFeeCents: 146, shippingCostCents: 0, soldAt: "2026-03-11", noOrder: true });
      await c.recordRefund(tx, { saleId: s1.saleId, amountCents: 1100, feeRefundCents: 88, refundedAt: "2026-03-12" });
      await tx`insert into expenses(spent_on, category, amount_cents) values ('2026-03-05','packaging',1234), ('2026-04-05','software',999)`;
      await tx`insert into payouts(paid_on, amount_cents) values ('2026-03-20', 8000)`;
      const s = await rp.summary(tx, { from: "2026-03-01", to: "2026-04-01" });
      expect(s).toMatchObject({ salesCount: 2, grossSalesCents: 10000, discountsCents: 500, shippingChargedCents: 600, refundsCents: 1100,
        revenueCents: 9000, feesCents: 488 + 207 + 320 + 146 - 88, shippingCostCents: 550, cogsKnownCents: 5000,
        grossProfitCents: 4000, contributionCents: 4000 - 1073 - 550, expensesCents: 1234, operatingProfitCents: 4000 - 1073 - 550 - 1234, provisional: false });
      const inv = await rp.inventorySnapshot(tx);
      expect(inv).toMatchObject({ units: 2, costKnownCents: 5000, unitsCostUnknown: 0, soldAllTime: 2 });
      const cash = await rp.cashSummary(tx, { from: "2026-03-01", to: "2026-04-01" });
      expect(cash).toMatchObject({ payoutsCents: 8000, purchasesCents: 10000, expensesCents: 1234, netCashCents: 8000 - 10000 - 1234 });
      // payouts are cash movement, not revenue: revenue did not change by recording one
      expect(s.revenueCents).toBe(9000);
    });
  });
});
