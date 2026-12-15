import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { unzipSync, strFromU8 } from "fflate";

// Screens, form actions and the export route are exercised against the real database. Only the sign-in lookup is replaced
// (a test has no browser cookie); row level security still decides what each person can read and change.
const who = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/auth", () => ({
  requireFin: async () => who.ctx, requireUser: async () => who.ctx, getCtx: async () => who.ctx,
  can: (c: { isAdmin: boolean; canFin: boolean }, area: string) => (area === "finance" ? c.isAdmin && c.canFin : true),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
import { testDb, denied } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let reports: typeof import("@/server/reports");
let acc: typeof import("@/server/accounting");
let pur: typeof import("@/server/purchases");
let owner: string, assistant: string, accountant: string;
let whatnot: string, ebay: string, lotId: string;
const MARCH = { from: new Date(2026, 2, 1), to: new Date(2026, 3, 1) };
const ALL = { from: new Date(2000, 0, 1), to: new Date(2100, 0, 1) };

beforeAll(async () => {
  t = await testDb("accounting");
  core = await import("@/server/core"); reports = await import("@/server/reports"); acc = await import("@/server/accounting"); pur = await import("@/server/purchases");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant"); accountant = await t.makeUser("accountant");
  // controlled dataset: 2 suppliers, 2 brands, 2 marketplaces, one live show, a refund with restock, a partial refund, an unknown-cost sale
  await t.asUser(owner, async (tx) => {
    whatnot = (await tx`select id from channels where key = 'whatnot'`)[0].id; ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
    const show = (await tx`insert into shows(channel_id, title) values (${whatnot}, 'Friday night show') returning id`)[0].id;
    const lulus = (await tx`insert into products(name, brand, category, retail_cents) values ('Wrap Dress','Lulus','Dresses',6800) returning id`)[0].id;
    const free = (await tx`insert into products(name, brand, category, retail_cents) values ('Tunic','Free People','Tops',9800) returning id`)[0].id;
    lotId = (await pur.createPurchase(tx, { supplierName: "Nordstrom Rack", purchaseDate: "2026-03-01", costBasis: "verified", merchandiseCents: 9000, shippingCents: 1000, qtyPurchased: 4 }, owner)).id;
    const a = await core.createItems(tx, { count: 2, productId: lulus, lotId }); const b = await core.createItems(tx, { count: 2, productId: free, lotId });
    await pur.applyAllocation(tx, lotId, "equal", owner); // 2500 each
    const lot2 = (await pur.createPurchase(tx, { supplierName: "Estate sale", purchaseDate: "2026-03-02", costBasis: "unknown" }, owner)).id;
    const c = await core.createItems(tx, { count: 2, quickName: "mystery scarf", lotId: lot2 });
    const s1 = await core.recordSale(tx, { itemId: a[0].id, channelId: whatnot, showId: show, grossCents: 6000, discountCents: 500, shippingChargedCents: 600, marketplaceFeeCents: 488, processingFeeCents: 207, shippingCostCents: 550, soldAt: new Date(2026, 2, 10, 12) });
    await core.recordSale(tx, { itemId: b[0].id, channelId: ebay, grossCents: 4000, marketplaceFeeCents: 320, processingFeeCents: 146, soldAt: new Date(2026, 2, 11, 12) });
    await core.recordRefund(tx, { saleId: s1.saleId, amountCents: 1100, feeRefundCents: 88, refundedAt: new Date(2026, 2, 12) });
    const s3 = await core.recordSale(tx, { itemId: a[1].id, channelId: whatnot, grossCents: 3000, marketplaceFeeCents: 240, processingFeeCents: 117, soldAt: new Date(2026, 2, 15, 12) });
    await core.recordRefund(tx, { saleId: s3.saleId, amountCents: 3000, feeRefundCents: 240, returnShippingCents: 500, itemReturned: true, restock: true, refundedAt: new Date(2026, 2, 18) });
    await core.recordSale(tx, { itemId: c[0].id, grossCents: 2000, noOrder: true, soldAt: new Date(2026, 2, 20, 12) }); // cost unknown, no marketplace
    await core.recordSale(tx, { itemId: b[1].id, channelId: ebay, grossCents: 5500, marketplaceFeeCents: 440, processingFeeCents: 190, shippingCostCents: 700, soldAt: new Date(2026, 3, 3, 12) }); // April
  });
});

describe("bank and card CSV import", () => {
  const csv = [
    "Posting Date,Description,Amount,Extra",
    "03/01/2026,NORDSTROM RACK #123,-100.00,x",
    "03/05/2026,ULINE SHIP SUPPLIES,-12.34,x",
    "03/05/2026,STARBUCKS,-4.50,x",
    "03/05/2026,STARBUCKS,-4.50,x",
    "03/20/2026,WHATNOT PAYOUT,80.00,x",
    "03/22/2026,TRANSFER FROM SAVINGS,500.00,x",
    "not a date,BROKEN LINE,-1.00,x",
    "03/23/2026,BAD AMOUNT,twelve,x",
    "",
  ].join("\n");
  it("detects the columns", () => {
    const { headers, rows } = acc.parseCsv(csv);
    expect(rows.length).toBe(8);
    expect(acc.detectMapping(headers)).toEqual({ date: "Posting Date", description: "Description", amount: "Amount" });
    expect(acc.detectMapping(["Date", "Payee", "Debit", "Credit", "Transaction ID"])).toEqual({ date: "Date", description: "Payee", debit: "Debit", credit: "Credit", id: "Transaction ID" });
    expect(acc.parseBankDate("3/5/26")).toBe("2026-03-05"); expect(acc.parseBankDate("2026-03-05T10:00:00")).toBe("2026-03-05");
    expect(acc.parseBankDate("Mar 5, 2026")).toBe("2026-03-05"); expect(acc.parseBankDate("13/40/2026")).toBeNull();
  });
  it("acceptance: importing the same file twice imports zero the second time", async () => {
    const mapping = { date: "Posting Date", description: "Description", amount: "Amount" };
    const one = await t.asUser(owner, (tx) => acc.importBankCsv(tx, { account: "Checking", filename: "march.csv", text: csv, mapping, userId: owner }));
    expect(one).toMatchObject({ total: 8, imported: 6, duplicates: 0, failed: 2 });
    expect(one.errors.map((e) => e.line)).toEqual([8, 9]);
    const two = await t.asUser(owner, (tx) => acc.importBankCsv(tx, { account: "Checking", filename: "march-again.csv", text: csv, mapping, userId: owner }));
    expect(two).toMatchObject({ total: 8, imported: 0, duplicates: 6, failed: 2 });
    const rows = await t.asUser(owner, (tx) => tx`select description, amount_cents from bank_transactions order by posted_on, description`);
    expect(rows.length).toBe(6);
    expect(rows.filter((r) => r.description === "STARBUCKS").length).toBe(2); // two identical lines in one file are two real transactions
    const batches = await t.asUser(owner, (tx) => tx`select rows_total, rows_imported, rows_skipped_duplicate, rows_failed from import_batches where kind = 'bank_csv' order by created_at`);
    expect(batches).toEqual([{ rows_total: 8, rows_imported: 6, rows_skipped_duplicate: 0, rows_failed: 2 }, { rows_total: 8, rows_imported: 0, rows_skipped_duplicate: 6, rows_failed: 2 }]);
    // a longer statement that overlaps the first only adds the new line
    const three = await t.asUser(owner, (tx) => acc.importBankCsv(tx, { account: "Checking", text: csv + "03/28/2026,CANVA,-15.00,x\n", mapping, userId: owner }));
    expect(three).toMatchObject({ imported: 1, duplicates: 6 });
  });
  it("handles money-out/money-in columns, bank-provided ids and card files that show spending as positive", async () => {
    const split = "Date,Payee,Debit,Credit,Transaction ID\n2026-03-07,POSTAGE,8.25,,T-1\n2026-03-08,REFUND FROM VENDOR,,3.00,T-2\n";
    const r1 = await t.asUser(owner, (tx) => acc.importBankCsv(tx, { account: "Card", text: split, mapping: acc.detectMapping(acc.parseCsv(split).headers) as never, userId: owner }));
    expect(r1).toMatchObject({ imported: 2, failed: 0 });
    // same ids with a reworded description are still recognized
    const r2 = await t.asUser(owner, (tx) => acc.importBankCsv(tx, { account: "Card", text: split.replace("POSTAGE", "USPS POSTAGE"), mapping: acc.detectMapping(acc.parseCsv(split).headers) as never, userId: owner }));
    expect(r2).toMatchObject({ imported: 0, duplicates: 2 });
    const rows = await t.asUser(owner, (tx) => tx`select amount_cents, external_key from bank_transactions where account = 'Card' order by posted_on`);
    expect(rows).toEqual([{ amount_cents: -825, external_key: "id:T-1" }, { amount_cents: 300, external_key: "id:T-2" }]);
    const flipped = acc.normalizeBankRows([{ d: "2026-03-09", n: "TARGET", a: "20.00" }], { date: "d", description: "n", amount: "a", flip: true }, "Card");
    expect(flipped[0]).toMatchObject({ ok: true, amountCents: -2000 });
    await expect(t.asUser(owner, (tx) => acc.importBankCsv(tx, { text: split, mapping: { date: "Nope", description: "Payee", amount: "Debit" } }))).rejects.toThrow(/no column called/i);
  });
  it("suggests matches by amount and date, and matches in one step", async () => {
    await t.asUser(owner, async (tx) => {
      const before = await reports.summary(tx, MARCH);
      expect(await acc.unreconciledCount(tx)).toBe(9);
      const txns = await acc.unmatchedTransactions(tx, 50);
      const by = (d: string) => txns.find((x) => x.description === d)!;
      // the $100.00 charge on 3/1 lines up with the $100.00 purchase dated 3/1
      expect(by("NORDSTROM RACK #123").suggestions[0]).toMatchObject({ kind: "purchase_lot", id: lotId, daysApart: 0 });
      await acc.matchTransaction(tx, by("NORDSTROM RACK #123").id, "purchase_lot", lotId);
      const exp = await acc.createExpenseFromTransaction(tx, by("ULINE SHIP SUPPLIES").id, "shipping_supplies", owner);
      expect((await tx`select spent_on::text as d, category, amount_cents, vendor from expenses where id = ${exp}`)[0]).toEqual({ d: "2026-03-05", category: "shipping_supplies", amount_cents: 1234, vendor: "ULINE SHIP SUPPLIES" });
      const pay = await acc.createPayoutFromTransaction(tx, by("WHATNOT PAYOUT").id, whatnot);
      expect((await tx`select amount_cents, channel_id from payouts where id = ${pay}`)[0]).toEqual({ amount_cents: 8000, channel_id: whatnot });
      const own = await acc.createOwnerEntryFromTransaction(tx, by("TRANSFER FROM SAVINGS").id);
      expect((await tx`select kind, amount_cents from owner_equity where id = ${own}`)[0]).toEqual({ kind: "contribution", amount_cents: 50000 });
      const coffees = txns.filter((x) => x.description === "STARBUCKS");
      await acc.matchTransaction(tx, coffees[0].id, "ignored");
      await expect(acc.matchTransaction(tx, coffees[0].id, "ignored")).rejects.toThrow(/already matched/i);
      await expect(acc.createExpenseFromTransaction(tx, by("REFUND FROM VENDOR").id, "other", owner)).rejects.toThrow(/money coming in/i);
      await expect(acc.createPayoutFromTransaction(tx, coffees[1].id, null)).rejects.toThrow(/money going out/i);
      expect(await acc.unreconciledCount(tx)).toBe(4);
      // once the purchase is matched it is no longer suggested for another line
      expect((await acc.unmatchedTransactions(tx)).flatMap((x) => x.suggestions).some((s) => s.id === lotId)).toBe(false);
      await acc.unmatchTransaction(tx, coffees[0].id);
      expect(await acc.unreconciledCount(tx)).toBe(5);
      // deleting a matched expense frees its bank line again instead of leaving it pointing at nothing
      const tmp = await acc.createExpenseFromTransaction(tx, coffees[0].id, "other", owner);
      await acc.deleteExpense(tx, tmp);
      expect((await tx`select matched_kind from bank_transactions where id = ${coffees[0].id}`)[0].matched_kind).toBeNull();
      // acceptance: the payout and the expense did not change revenue
      const after = await reports.summary(tx, MARCH);
      expect(after.revenueCents).toBe(before.revenueCents); expect(after.grossProfitCents).toBe(before.grossProfitCents); expect(after.contributionCents).toBe(before.contributionCents);
      expect(after.expensesCents).toBe(before.expensesCents + 1234); expect(after.operatingProfitCents).toBe(before.operatingProfitCents - 1234);
    });
  });
});

describe("expenses, payouts and owner money", () => {
  it("acceptance: recording an expense or a payout does not change revenue", async () => {
    await t.asUser(owner, async (tx) => {
      const before = await reports.summary(tx, MARCH); const cashBefore = await reports.cashSummary(tx, MARCH);
      const e = await acc.createExpense(tx, { spentOn: "2026-03-09", category: "packaging", amountCents: 2599, vendor: "Uline" }, owner);
      const p = await acc.createPayout(tx, { paidOn: "2026-03-25", amountCents: 4000, channelId: ebay, externalRef: "PO-1" });
      await acc.createOwnerEntry(tx, { happenedOn: "2026-03-26", kind: "withdrawal", amountCents: 10000 });
      const after = await reports.summary(tx, MARCH); const cashAfter = await reports.cashSummary(tx, MARCH);
      expect(after.revenueCents).toBe(before.revenueCents); expect(after.salesCount).toBe(before.salesCount); expect(after.contributionCents).toBe(before.contributionCents);
      expect(after.expensesCents - before.expensesCents).toBe(2599);
      expect(cashAfter.payoutsCents - cashBefore.payoutsCents).toBe(4000);
      expect(cashAfter.netCashCents - cashBefore.netCashCents).toBe(4000 - 2599 - 10000);
      await expect(acc.createPayout(tx, { paidOn: "2026-03-26", amountCents: 4000, channelId: ebay, externalRef: "PO-1" })).rejects.toThrow(/already recorded/i);
      await acc.updateExpense(tx, e, { spentOn: "2026-03-09", category: "advertising", amountCents: 2600 });
      expect((await acc.expensesByCategory(tx, MARCH)).find((c) => c.key === "advertising")).toMatchObject({ cents: 2600, count: 1, label: "Advertising" });
      await acc.updatePayout(tx, p, { paidOn: "2026-03-25", amountCents: 4100, channelId: ebay, externalRef: "PO-1" });
      expect((await acc.listPayouts(tx)).find((x) => x.id === p)).toMatchObject({ amount_cents: 4100, channel_name: "eBay", paid_on: "2026-03-25" });
      expect(await acc.ownerTotals(tx)).toEqual({ putInCents: 50000, takenOutCents: 10000, netCents: 40000 });
      await expect(acc.createExpense(tx, { spentOn: "2026-03-09", category: "snacks", amountCents: 1 })).rejects.toThrow(/kind of expense/i);
      await expect(acc.createExpense(tx, { spentOn: "2026-03-09", category: "other", amountCents: null })).rejects.toThrow(/amount/i);
      await expect(acc.createOwnerEntry(tx, { happenedOn: "2026-03-09", kind: "contribution", amountCents: 0 })).rejects.toThrow(/greater than zero/i);
    });
  });
  it("the accountant reads but cannot add or change money records", async () => {
    expect((await t.asUser(accountant, (tx) => acc.listExpenses(tx))).length).toBeGreaterThan(0);
    await expect(t.asUser(accountant, (tx) => acc.createExpense(tx, { spentOn: "2026-03-09", category: "other", amountCents: 100 }, accountant))).rejects.toThrow();
    await expect(t.asUser(accountant, (tx) => acc.createPayout(tx, { paidOn: "2026-03-09", amountCents: 100 }))).rejects.toThrow();
    await expect(t.asUser(accountant, (tx) => acc.importBankCsv(tx, { text: "Date,Description,Amount\n2026-01-01,x,1.00\n", mapping: { date: "Date", description: "Description", amount: "Amount" } }))).rejects.toThrow();
  });
});

describe("acceptance: reports agree with the one definition of profit", () => {
  it("profit by where sold, supplier, brand, category and live show each add up to reports.summary", async () => {
    await t.asUser(owner, async (tx) => {
      for (const period of [MARCH, ALL]) {
        const s = await reports.summary(tx, period);
        for (const dim of ["channel", "supplier", "brand", "category", "show"] as const) {
          const rows = await acc.profitBy(tx, dim, period);
          const sum = (k: keyof (typeof rows)[number]) => rows.reduce((a, r) => a + (r[k] as number), 0);
          expect(sum("salesCount"), dim).toBe(s.salesCount);
          expect(sum("revenueCents"), dim).toBe(s.revenueCents);
          expect(sum("cogsKnownCents"), dim).toBe(s.cogsKnownCents);
          expect(sum("feesCents"), dim).toBe(s.feesCents);
          expect(sum("shippingCostCents"), dim).toBe(s.shippingCostCents);
          expect(sum("unknownCostSales"), dim).toBe(s.unknownCostSales);
          expect(sum("grossProfitCents"), dim).toBe(s.grossProfitCents);
          expect(sum("contributionCents"), dim).toBe(s.contributionCents);
        }
      }
      // spot-check the controlled March numbers by hand
      const s = await reports.summary(tx, MARCH);
      expect(s).toMatchObject({ salesCount: 4, grossSalesCents: 15000, discountsCents: 500, shippingChargedCents: 600, refundsCents: 4100, revenueCents: 11000, cogsKnownCents: 5000, unknownCostSales: 1, provisional: true });
      const ch = await acc.profitBy(tx, "channel", MARCH);
      const w = ch.find((r) => r.key === whatnot)!, e = ch.find((r) => r.key === ebay)!, none = ch.find((r) => r.key === null)!;
      // Whatnot: sale 1 kept 6000-500+600-1100 = 5000; sale 3 fully refunded and restocked = 0 revenue, 0 cost
      expect(w).toMatchObject({ salesCount: 2, revenueCents: 5000, cogsKnownCents: 2500, feesCents: 488 + 207 - 88 + 240 + 117 - 240, shippingCostCents: 550 + 500, grossProfitCents: 2500 });
      expect(w.contributionCents).toBe(5000 - 2500 - 724 - 1050);
      expect(e).toMatchObject({ salesCount: 1, revenueCents: 4000, cogsKnownCents: 2500, feesCents: 466, contributionCents: 4000 - 2500 - 466 });
      expect(none).toMatchObject({ label: "Not recorded", salesCount: 1, revenueCents: 2000, cogsKnownCents: 0, unknownCostSales: 1 });
      expect((await acc.profitBy(tx, "show", MARCH)).find((r) => r.label === "Friday night show")).toMatchObject({ salesCount: 1, revenueCents: 5000 });
      expect((await acc.profitBy(tx, "supplier", MARCH)).map((r) => r.label).sort()).toEqual(["Estate sale", "Nordstrom Rack"]);
    });
  });
  it("the management report, trend and month table are built from the same numbers", async () => {
    await t.asUser(owner, async (tx) => {
      const rep = await acc.managementReport(tx, MARCH);
      expect(rep.expenses.reduce((a, c) => a + c.cents, 0)).toBe(rep.summary.expensesCents);
      expect(rep.summary.operatingProfitCents).toBe(rep.summary.contributionCents - rep.summary.expensesCents);
      const now = new Date(2026, 3, 10);
      const tr = await acc.trend(tx, MARCH, now);
      expect(tr.unit).toBe("week");
      expect(tr.points.reduce((a, p) => a + p.revenueCents, 0)).toBe(rep.summary.revenueCents);
      expect(tr.points.reduce((a, p) => a + p.profitCents, 0)).toBe(rep.summary.contributionCents);
      expect(tr.points.reduce((a, p) => a + p.unknownCostSales, 0)).toBe(1);
      const all = await reports.summary(tx, ALL);
      const months = await acc.purchasesVsSales(tx, ALL, now);
      expect(months.map((m) => m.label)).toEqual(["Mar 2026", "Apr 2026"]);
      expect(months.reduce((a, m) => a + m.revenueCents, 0)).toBe(all.revenueCents);
      expect(months[0]).toMatchObject({ purchasesCents: 10000, purchasesUnknown: 1, revenueCents: 11000 });
      const dash = await acc.dashboard(tx, MARCH);
      expect(dash.summary).toEqual(rep.summary);
      expect(dash.inventory.unitsCostUnknown).toBe(1); // one unsold mystery scarf: counted, not valued at zero
      expect(dash.inventory.costKnownCents).toBe(2500); // the restocked dress
      expect(dash.settings).toEqual({ method: "specific_identification", reviewed_with_accountant: false });
      const val = await acc.inventoryValuation(tx);
      expect(val).toMatchObject({ knownCents: 2500, unitsUnknown: 1, units: 2 });
      expect(val.rows.find((r) => r.cost_status === "unknown")!.cost_cents).toBeNull();
    });
  });
  it("reads the period from page parameters", () => {
    const now = new Date(2026, 2, 15, 9);
    expect(acc.resolvePeriod({}, now)).toMatchObject({ kind: "month", from: "2026-03-01", to: "2026-03-15" });
    const c = acc.resolvePeriod({ period: "custom", from: "2026-01-01", to: "2026-01-31" }, now);
    // custom dates are whole days in the business time zone (Central by default), wherever the server runs
    expect(c.kind).toBe("custom"); expect(c.period.from).toEqual(new Date("2026-01-01T06:00:00Z")); expect(c.period.to).toEqual(new Date("2026-02-01T06:00:00Z"));
    expect(acc.resolvePeriod({ period: "custom", from: "2026-02-01", to: "2026-01-01" }, now).kind).toBe("month"); // backwards dates fall back
    expect(acc.resolvePeriod({ period: "all" }, now).label).toBe("All time");
  });
});

describe("sales screens", () => {
  it("lists sales with profit or 'cost unknown', filters and finds by item number", async () => {
    await t.asUser(owner, async (tx) => {
      const all = await acc.listSales(tx);
      expect(all.length).toBe(5);
      const unknown = all.find((s) => s.display_name === "mystery scarf")!;
      expect(unknown.profit_cents).toBeNull(); expect(unknown.cogs_known).toBe(false);
      expect((await acc.listSales(tx, { channelId: ebay })).length).toBe(2);
      expect((await acc.listSales(tx, { channelId: "none" })).length).toBe(1);
      expect((await acc.listSales(tx, { from: "2026-04-01", to: "2026-04-30" })).length).toBe(1);
      expect((await acc.listSales(tx, { q: "free people" })).length).toBe(2);
      expect((await acc.listSales(tx, { q: unknown.item_code! })).map((s) => s.sale_id)).toEqual([unknown.sale_id]);
      const one = (await acc.getSale(tx, all.find((s) => s.status === "partially_refunded")!.sale_id))!;
      expect(one.refunds.length).toBe(1);
      expect(Number(one.sale.profit_cents)).toBe(5000 - (488 + 207 - 88) - 550 - 2500);
      const look = await acc.saleItemLookup(tx, unknown.item_code!);
      expect(look.blocked).toMatch(/already sold/i);
      const free = (await tx`select item_code from items where status = 'in_stock' and quick_name = 'mystery scarf'`)[0].item_code as string;
      expect(await acc.saleItemLookup(tx, free.replace("ITM-", "").replace(/^0+/, ""))).toMatchObject({ item_code: free, cost_cents: null, cost_status: "unknown", blocked: null });
      await expect(acc.saleItemLookup(tx, "hello")).rejects.toThrow(/item number/i);
    });
  });
});

describe("acceptance: exports and the audit trail", () => {
  it("an accountant can read every export; an inventory assistant gets nothing", async () => {
    const today = new Date(2026, 3, 10);
    // the newer files need something in them: a fee adjustment, a write-off, sales tax sent in and a review item, all dated
    // in 2025 so the hand-checked March 2026 figures elsewhere in this file are untouched
    await t.asUser(owner, async (tx) => {
      await core.recordAdjustment(tx, { kind: "fee_adjustment", amountCents: -1, channelId: ebay, happenedAt: new Date(2025, 0, 15, 12), externalRef: "ADJ-EXPORT", note: "export test" });
      const [junk] = await core.createItems(tx, { count: 1, quickName: "stained tee" });
      await core.setItemCost(tx, junk.id, 300, "verified", owner);
      await core.writeOffItem(tx, junk.id, "disposed", { date: "2025-01-20", note: "stained", userId: owner });
      await acc.createTaxRemittance(tx, { paidOn: "2025-01-31", amountCents: 100, periodNote: "test" }, owner);
      const ex = await core.raiseException(tx, { source: "manual", kind: "other", summary: "export test row", dedupeKey: "export-test" });
      await acc.dismissException(tx, ex, "only here so the export has a row", owner);
    });
    for (const name of acc.EXPORT_NAMES) {
      const d = await t.asUser(accountant, (tx) => acc.exportDataset(tx, name, today));
      expect(d.rows.length, name).toBeGreaterThan(0);
      expect(d.rows.every((r) => r.length === d.headers.length), name).toBe(true);
      const none = await t.asUser(assistant, (tx) => acc.exportDataset(tx, name, today)).then((x) => x.rows, () => []);
      expect(none.length, name).toBe(0);
    }
    expect(await denied(t.asUser(assistant, (tx) => acc.listSales(tx)))).toBe(true);
    expect(await denied(t.asUser(assistant, (tx) => acc.listAudit(tx)))).toBe(true);
    expect(await denied(t.asUser(assistant, (tx) => acc.unmatchedTransactions(tx)))).toBe(true);
    expect((await t.asUser(assistant, (tx) => reports.summary(tx, ALL))).revenueCents).toBe(0);
  });
  it("sales export matches the report and leaves unknown cost blank, not zero", async () => {
    const d = await t.asUser(accountant, (tx) => acc.exportDataset(tx, "sales"));
    const col = (h: string) => d.headers.indexOf(h);
    const all = await t.asUser(accountant, (tx) => reports.summary(tx, ALL));
    const cents = (s: unknown) => Math.round(Number(s) * 100);
    expect(d.rows.reduce((a, r) => a + cents(r[col("net_revenue")]), 0)).toBe(all.revenueCents);
    expect(d.rows.reduce((a, r) => a + cents(r[col("cost_of_goods_sold")] || 0), 0)).toBe(all.cogsKnownCents);
    const scarf = d.rows.find((r) => r[col("item")] === "mystery scarf")!;
    expect(scarf[col("cost_of_goods_sold")]).toBe(""); expect(scarf[col("profit")]).toBe(""); expect(scarf[col("cost_certainty")]).toBe("unknown");
    const inv = await t.asUser(accountant, (tx) => acc.exportDataset(tx, "inventory"));
    expect(inv.rows.map((r) => r[inv.headers.indexOf("cost")]).sort()).toEqual(["", "25.00"]);
    const pur2 = await t.asUser(accountant, (tx) => acc.exportDataset(tx, "purchases"));
    const estate = pur2.rows.find((r) => r[2] === "Estate sale")!;
    expect(estate[pur2.headers.indexOf("total_paid")]).toBe(""); expect(estate[pur2.headers.indexOf("shipping")]).toBe("");
    const bank = await t.asUser(accountant, (tx) => acc.exportDataset(tx, "bank"));
    expect(new Set(bank.rows.map((r) => r[bank.headers.indexOf("match_status")]))).toEqual(new Set(["matched", "not matched yet"]));
    const csv = acc.toCsv({ headers: ["a", "b"], rows: [["=SUM(A1)", "-12.50"], ["-oops", 'say "hi", ok']] });
    expect(csv).toBe("﻿a,b\r\n'=SUM(A1),-12.50\r\n'-oops,\"say \"\"hi\"\", ok\"");
    expect([acc.dollars(123450), acc.dollars(-5), acc.dollars(0), acc.dollars(null)]).toEqual(["1234.50", "-0.05", "0.00", ""]);
  });
  it("builds one zip with every file and a plain-language note", async () => {
    const z = await t.asUser(accountant, (tx) => acc.exportEverything(tx, new Date(2026, 3, 10)));
    expect(z.filename).toBe("resale-studio-for-accountant-2026-04-10.zip");
    const files = unzipSync(z.bytes);
    expect(Object.keys(files).sort()).toEqual(["READ-ME-FIRST.txt", ...acc.EXPORT_NAMES.map((n) => `${n}-2026-04-10.csv`)].sort());
    const note = strFromU8(files["READ-ME-FIRST.txt"]);
    expect(note).toMatch(/NOT REVIEWED BY AN ACCOUNTANT/); expect(note).toMatch(/specific identification/i); expect(note).toMatch(/1 item\(s\) on hand and 1 sale\(s\) have no known cost/);
    expect(strFromU8(files["expenses-2026-04-10.csv"])).toMatch(/Shipping supplies,12\.34,ULINE SHIP SUPPLIES/);
  });
  it("only the owner side can mark the method as reviewed, and the label follows it", async () => {
    await expect(t.asUser(accountant, (tx) => acc.setAccountantReviewed(tx, true))).rejects.toThrow();
    await t.asUser(owner, (tx) => acc.setAccountantReviewed(tx, true));
    expect(await t.asUser(accountant, (tx) => acc.accountingSettings(tx))).toEqual({ method: "specific_identification", reviewed_with_accountant: true });
    const z = await t.asUser(owner, (tx) => acc.exportEverything(tx));
    expect(strFromU8(unzipSync(z.bytes)["READ-ME-FIRST.txt"])).not.toMatch(/NOT REVIEWED/);
    await t.asUser(owner, (tx) => acc.setAccountantReviewed(tx, false));
  });
  it("shows the audit trail in plain words with before and after", async () => {
    expect(acc.describeAudit({ action: "update", entity: "purchase_lots", before: { shipping_cents: 1000, merchandise_cents: null, updated_at: "a", cost_basis: "unknown" }, after: { shipping_cents: 1200, merchandise_cents: 5000, updated_at: "b", cost_basis: "verified" } }))
      .toEqual({ title: "Changed a purchase", changes: [{ field: "shipping", before: "$10.00", after: "$12.00" }, { field: "items cost", before: "unknown", after: "$50.00" }, { field: "cost certainty", before: "unknown", after: "verified" }] });
    expect(acc.describeAudit({ action: "insert", entity: "expenses", before: null, after: { amount_cents: 1234, category: "shipping_supplies", vendor: "Uline" } }).title).toBe("Added an expense");
    await t.asUser(owner, async (tx) => {
      const e = await acc.createExpense(tx, { spentOn: "2026-03-30", category: "software", amountCents: 1500, vendor: "Canva" }, owner);
      await acc.updateExpense(tx, e, { spentOn: "2026-03-30", category: "software", amountCents: 1700, vendor: "Canva" });
      const log = await acc.listAudit(tx, { entity: "expenses", limit: 2 });
      expect(log[0]).toMatchObject({ title: "Changed an expense", who: "owner", changes: [{ field: "amount", before: "$15.00", after: "$17.00" }] });
      expect(log[1].title).toBe("Added an expense");
      await acc.deleteExpense(tx, e);
      expect((await acc.listAudit(tx, { entity: "expenses", limit: 1 }))[0].title).toBe("Deleted an expense");
      expect((await acc.listAudit(tx, { limit: 500 })).length).toBeGreaterThan(30);
    });
  });
});

describe("screens, form actions and downloads (rendered on the server against the real database; not a browser test)", () => {
  const as = (userId: string | null, role = "owner", canFin = true) => { who.ctx = userId ? { userId, profile: { role, display_name: role }, canFin, isAdmin: role === "owner", db: <T,>(fn: (tx: never) => Promise<T>) => t.asUser(userId, fn as never) } : null; };
  const html = async (node: unknown) => renderToStaticMarkup((await node) as never);
  const sp = <T,>(v: T) => Promise.resolve(v);
  const redirected = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { const d = String((e as { digest?: string }).digest ?? ""); if (!d.startsWith("NEXT_REDIRECT")) throw e; return d.split(";")[2]; } };
  const form = (o: Record<string, string>) => { const fd = new FormData(); for (const [k, v] of Object.entries(o)) fd.set(k, v); return fd; };

  it("renders the money dashboard with the provisional notice, the report label and unknown costs kept apart", async () => {
    as(owner);
    const Money = (await import("@/app/(app)/money/page")).default;
    const page = await html(Money({ searchParams: sp({ period: "custom", from: "2026-03-01", to: "2026-03-31" }) }));
    expect(page).toContain("These numbers are provisional"); expect(page).toContain("1 sold item has no known cost yet");
    expect(page).toContain("Management report, not reviewed by an accountant");
    expect(page).toContain("$110.00"); // March revenue from the controlled dataset
    expect(page).toContain("Items with cost unknown"); expect(page).toContain("They are not counted as $0");
    expect(page).toContain("<svg"); expect(page).toContain("Marketplaces still owe me"); expect(page).toContain("Bank lines to match");
    for (const period of ["today", "week", "month", "year", "all"]) expect(await html(Money({ searchParams: sp({ period }) }))).toContain("Cash in and out");
  });

  it("renders reports, expenses, payouts, owner money, bank, matching, change history and method", async () => {
    as(owner);
    const rep = await html((await import("@/app/(app)/money/reports/page")).default({ searchParams: sp({ period: "custom", from: "2026-03-01", to: "2026-03-31" }) }));
    for (const text of ["Profit and loss", "By where it sold", "By supplier", "By brand", "By category", "By live show", "Friday night show", "Inventory value today", "Buying compared with selling", "/api/money/export/everything", "Not valued at $0"]) expect(rep, text).toContain(text);
    expect(await html((await import("@/app/(app)/money/expenses/page")).default())).toContain("ULINE SHIP SUPPLIES");
    const pay = await html((await import("@/app/(app)/money/payouts/page")).default());
    expect(pay).toContain("A payout isn&#x27;t new income"); expect(pay).toContain("$80.00");
    expect(await html((await import("@/app/(app)/money/owner/page")).default())).toContain("Still in the business");
    const bank = await html((await import("@/app/(app)/money/bank/page")).default());
    expect(bank).toContain("Lines waiting to be matched"); expect(bank).toContain("march.csv"); expect(bank).toContain("Import a bank or card file");
    const match = await html((await import("@/app/(app)/money/bank/match/page")).default());
    expect(match).toContain("STARBUCKS"); expect(match).toContain("Recently matched"); expect(match).toContain("Not business. Ignore this line");
    const audit = await html((await import("@/app/(app)/money/audit/page")).default({ searchParams: sp({ what: "expenses" }) }));
    expect(audit).toContain("Added an expense"); expect(audit).toContain("By owner");
    const everything = await html((await import("@/app/(app)/money/audit/page")).default({ searchParams: sp({}) }));
    expect(everything.includes("Added a sale")).toBe(true); expect(/[0-9a-f]{8}-[0-9a-f]{4}-/.test(everything.replace(/href="[^"]*"/g, ""))).toBe(false); // no raw ids shown to her
    const method = await html((await import("@/app/(app)/money/method/page")).default());
    expect(method).toContain("specific identification"); expect(method).toContain("My accountant has reviewed this");
  });

  it("records a sale and a refund through the form actions and shows the breakdown from v_sale_profit", async () => {
    as(owner);
    const S = await import("@/app/(app)/sales/actions");
    const scarf = (await t.asUser(owner, (tx) => tx`select id, item_code from items where status = 'in_stock' and quick_name = 'mystery scarf'`))[0];
    const looked = await S.lookupItemAction(scarf.item_code);
    expect(looked).toMatchObject({ ok: true, data: { id: scarf.id, cost_cents: null, blocked: null } });
    await t.asUser(owner, (tx) => core.setItemCost(tx, scarf.id, 400, "estimated", owner));
    expect(await S.recordSaleAction(form({ item_id: scarf.id, price: "" }))).toMatchObject({ ok: false, error: expect.stringMatching(/price/i) });
    // fees left as the prefilled estimate: recorded as estimated
    const to = await redirected(S.recordSaleAction(form({ item_id: scarf.id, price: "30.00", discount: "5.00", shipping_charged: "4.00", shipping_cost: "4.50", channel_id: ebay, buyer: "pat", order_number: "EB-9" })));
    expect(to).toMatch(/^\/sales\/[0-9a-f-]{36}\?recorded=1$/);
    const saleId = to!.split("/")[2].split("?")[0];
    const v = (await t.asUser(owner, (tx) => tx`select net_revenue_cents::int, fees_cents::int, shipping_cost_cents::int, cogs_cents::int, profit_cents::int, fees_estimated from v_sale_profit where sale_id = ${saleId}`))[0];
    expect(v).toEqual({ net_revenue_cents: 2900, fees_cents: 0, shipping_cost_cents: 450, cogs_cents: 400, profit_cents: 2050, fees_estimated: true });
    expect(await S.recordSaleAction(form({ item_id: scarf.id, price: "30.00" }))).toMatchObject({ ok: false, error: expect.stringMatching(/already sold/i) });
    const Sale = (await import("@/app/(app)/sales/[id]/page")).default;
    const page = await html(Sale({ params: sp({ id: saleId }), searchParams: sp({ recorded: "1" }) }));
    for (const text of ["Sale recorded", "Where the money went", "$20.50", "Estimate", "Buyer: pat", "Order EB-9", "How refunds work here", "Best guess"]) expect(page, text).toContain(text);
    expect(await S.recordRefundAction(saleId, form({ amount: "50.00" }))).toMatchObject({ ok: false, error: expect.stringMatching(/more than the buyer paid/) });
    expect(await S.recordRefundAction(saleId, form({ amount: "10.00", item_returned: "on", restock: "on" }))).toMatchObject({ ok: false, error: expect.stringMatching(/in full/) });
    expect(await S.recordRefundAction(saleId, form({ amount: "29.00", return_shipping: "5.00", item_returned: "on", restock: "on", reason: "too small" }))).toMatchObject({ ok: true, data: { message: expect.stringMatching(/back in stock/) } });
    const after = await html(Sale({ params: sp({ id: saleId }), searchParams: sp({}) }));
    expect(after).toContain("Refunded"); expect(after).toContain("too small"); expect(after).not.toContain("Record refund");
    // in person with typed actual fees
    const dest = await redirected(S.recordSaleAction(form({ item_id: scarf.id, price: "12.00", in_person: "on", fees_actual: "1", marketplace_fee: "0", processing_fee: "0.65", shipping_cost: "9.99" })));
    const s2 = (await t.asUser(owner, (tx) => tx`select order_id, shipping_cost_cents, processing_fee_cents, fees_estimated from sales where id = ${dest!.split("/")[2].split("?")[0]}`))[0];
    expect(s2).toEqual({ order_id: null, shipping_cost_cents: 0, processing_fee_cents: 65, fees_estimated: false });
    const list = await html((await import("@/app/(app)/sales/page")).default({ searchParams: sp({}) }));
    expect(list).toContain("Record a sale"); expect(list).toContain("mystery scarf"); expect(list).toContain("Cost unknown");
    expect(await html((await import("@/app/(app)/sales/page")).default({ searchParams: sp({ q: "no-such-thing" }) }))).toContain("No sales match");
    expect(await html((await import("@/app/(app)/sales/new/page")).default({ searchParams: sp({ item: scarf.item_code }) }))).toContain("already sold");
  });

  it("previews and imports a bank file and matches a line through the form actions", async () => {
    as(owner);
    const M = await import("@/app/(app)/money/actions");
    const text = "Date,Description,Amount\n04/02/2026,POLY MAILERS,-19.99\n04/03/2026,???,abc\n";
    const pre = await M.previewBankAction(text, null, "Checking");
    expect(pre).toMatchObject({ ok: true, data: { total: 2, ok: 1, failed: 1, ready: true, moneyOutCents: 1999, mapping: { date: "Date", description: "Description", amount: "Amount" } } });
    const before = (await t.asUser(owner, (tx) => tx`select count(*)::int as n from bank_transactions`))[0].n;
    const fd = { text, filename: "april.csv", account: "Checking", col_date: "Date", col_description: "Description", col_amount: "Amount", amount_style: "single" };
    expect(await M.importBankAction(form(fd))).toMatchObject({ ok: true, data: { imported: 1, duplicates: 0, failed: 1 } });
    expect(await M.importBankAction(form(fd))).toMatchObject({ ok: true, data: { imported: 0, duplicates: 1, failed: 1 } });
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from bank_transactions`))[0].n).toBe(before + 1);
    const line = (await t.asUser(owner, (tx) => tx`select id from bank_transactions where description = 'POLY MAILERS'`))[0].id;
    expect(await M.matchBankAction(line, form({ intent: "expense", category: "packaging" }))).toMatchObject({ ok: true });
    expect((await t.asUser(owner, (tx) => tx`select e.category, e.amount_cents from expenses e join bank_transactions b on b.matched_id = e.id where b.id = ${line}`))[0]).toEqual({ category: "packaging", amount_cents: 1999 });
    expect(await M.saveExpenseAction(null, form({ spent_on: "2026-04-04", category: "software", amount: "nope" }))).toMatchObject({ ok: false });
    expect(await M.savePayoutAction(null, form({ paid_on: "2026-04-04", amount: "25.00", channel_id: whatnot }))).toMatchObject({ ok: true });
    expect(await M.saveOwnerEntryAction(null, form({ happened_on: "2026-04-04", kind: "withdrawal", amount: "5.00" }))).toMatchObject({ ok: true });
    as(accountant, "accountant");
    expect(await M.saveExpenseAction(null, form({ spent_on: "2026-04-04", category: "software", amount: "1.00" }))).toMatchObject({ ok: false, error: expect.stringMatching(/can't change/) });
    expect(await M.setReviewedAction(form({ reviewed: "yes" }))).toMatchObject({ ok: false });
    expect(await html((await import("@/app/(app)/money/expenses/page")).default())).not.toContain("Add an expense");
  });

  it("acceptance: the download route serves the accountant and refuses floor staff and signed-out visitors", async () => {
    const { GET } = await import("@/app/api/money/export/[name]/route");
    const get = (name: string) => GET(new Request(`http://test/api/money/export/${name}`), { params: Promise.resolve({ name }) });
    as(accountant, "accountant");
    for (const name of acc.EXPORT_NAMES) {
      const res = await get(name);
      expect(res.status, name).toBe(200); expect(res.headers.get("content-type")).toMatch(/text\/csv/); expect(res.headers.get("content-disposition")).toMatch(new RegExp(`attachment; filename="${name}-\\d{4}-\\d{2}-\\d{2}\\.csv"`));
      expect((await res.text()).split("\r\n").length, name).toBeGreaterThan(1);
    }
    const zip = await get("everything");
    expect(zip.status).toBe(200); expect(zip.headers.get("content-type")).toBe("application/zip");
    expect(Object.keys(unzipSync(new Uint8Array(await zip.arrayBuffer()))).length).toBe(acc.EXPORT_NAMES.length + 1);
    expect((await get("passwords")).status).toBe(404);
    as(assistant, "inventory_assistant", false);
    for (const name of [...acc.EXPORT_NAMES, "everything"]) { const res = await get(name); expect(res.status, name).toBe(403); expect(await res.text()).toBe("Not allowed"); }
    as(null);
    expect((await get("sales")).status).toBe(401);
  });
});
