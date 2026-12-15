import { beforeAll, describe, expect, it } from "vitest";
import Papa from "papaparse";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let wn: typeof import("@/server/whatnot");
let api: typeof import("@/server/whatnot-api");
let owner: string, assistant: string;
let whatnot: string;
let ooak: { id: string; item_code: string }[];
let batch: { id: string; item_code: string }[];
let productCode: string;

const TRICKY_TITLE = 'Vintage "Levi\'s" jacket, denim';
const TRICKY_NOTES = "Small mark on cuff,\nsee photo 3";

beforeAll(async () => {
  delete process.env.WHATNOT_API_TOKEN; delete process.env.WHATNOT_LIVE_SYNC; // this environment has no Whatnot token: the client must say so
  t = await testDb("whatnot");
  core = await import("@/server/core"); wn = await import("@/server/whatnot"); api = await import("@/server/whatnot-api");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  await t.asUser(owner, async (tx) => {
    whatnot = (await tx`update channels set fee_percent_bp = 800, processing_percent_bp = 290, processing_fixed_cents = 30, enabled = true where key = 'whatnot' returning id`)[0].id;
    // three one-of-a-kind pieces
    ooak = await core.createItems(tx, { count: 3, quickName: "placeholder", condition: "good", userId: owner });
    await tx`update items set quick_name = ${TRICKY_TITLE}, defects = ${TRICKY_NOTES} where id = ${ooak[0].id}`;
    await tx`update items set quick_name = 'Silk scarf', condition = 'new_with_tags' where id = ${ooak[1].id}`;
    await tx`update items set quick_name = 'Leather belt' where id = ${ooak[2].id}`;
    await tx`insert into listings (item_id, channel_id, status, title, description, price_cents) values (${ooak[1].id}, ${whatnot}, 'ready', 'Hermès-style silk scarf', 'Hand rolled edges', 4500)`;
    // one product in four sizes, several of each
    const productId = (await tx`insert into products (name, brand, description, suggested_price_cents) values ('Wrap Dress', 'Lulus', 'Flowy wrap dress', 3800) returning id, product_code`)[0];
    productCode = productId.product_code;
    const qty = { S: 2, M: 1, L: 3, XL: 1 } as const;
    const lines = [];
    for (const [size, n] of Object.entries(qty)) lines.push({ variantId: (await tx`insert into variants (product_id, size, color) values (${productId.id}, ${size}, 'Sage') returning id`)[0].id as string, qty: n });
    batch = await core.createBatch(tx, { productId: productId.id, lines, condition: "new_with_tags", userId: owner });
    for (const i of [...ooak, ...batch]) await core.setItemCost(tx, i.id, 1000, "verified", owner);
  });
});

const col = (r: { headers: string[]; rows: string[][] }, name: string) => r.rows.map((row) => row[r.headers.indexOf(name)]);

describe("Whatnot listing file", () => {
  it("quotes commas, quotes and line breaks correctly", () => {
    expect(wn.csvCell("plain")).toBe("plain");
    expect(wn.csvCell("a,b")).toBe('"a,b"');
    expect(wn.csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(wn.csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(wn.csvCell(null)).toBe("");
    expect(wn.toCsv(["A", "B"], [["1", "x,y"]])).toBe('A,B\r\n1,"x,y"\r\n');
    expect(wn.parseCsv("\uFEFFA,B\r\n1,\"x,y\"\r\n\r\n")).toEqual({ headers: ["A", "B"], rows: [{ A: "1", B: "x,y" }] }); // invisible start-of-file marker and blank lines are ignored
    expect(wn.plainMoney(1200)).toBe("12"); expect(wn.plainMoney(1250)).toBe("12.50"); expect(wn.plainMoney(5)).toBe("0.05");
  });

  it("ships with the column names of Whatnot's own template", () => {
    expect(wn.DEFAULT_PROFILE.columns.map((c) => c.header)).toEqual(["Category", "Sub Category", "Title", "Description", "Quantity", "Type", "Price", "Shipping Profile", "Offerable", "Hazmat", "Condition", "Cost Per Item", "SKU",
      "Image URL 1", "Image URL 2", "Image URL 3", "Image URL 4", "Image URL 5", "Image URL 6", "Image URL 7", "Image URL 8"]);
    expect(wn.DEFAULT_PROFILE.columns.every((c) => c.field)).toBe(true);
    expect(wn.DEFAULT_PROFILE.typeValues).toEqual({ auction: "Auction", buy_it_now: "Buy it Now" });
    expect(wn.DEFAULT_PROFILE.verified.official).toBe(true);
    expect(wn.DEFAULT_PROFILE.values.categories).toContain("Women's Fashion");
    expect(wn.DEFAULT_PROFILE.values.hazmat).toEqual(["Not Hazmat", "Hazmat - Standard", "Hazmat - Lithium Battery"]);
  });

  it("exports 3 one-of-a-kind items as one row each with the item number as SKU", async () => {
    const r = await t.asUser(owner, (tx) => wn.buildExport(tx, { itemIds: ooak.map((i) => i.id), type: "auction", startBidCents: 500, category: "Women's Fashion", subCategory: "Women's Contemporary", shippingProfile: "8-11 oz" }));
    expect(r.headers).toEqual(wn.DEFAULT_PROFILE.columns.map((c) => c.header));
    expect(r.rows.length).toBe(3);
    expect(col(r, "SKU")).toEqual(ooak.map((i) => i.item_code));
    expect(col(r, "Quantity")).toEqual(["1", "1", "1"]);
    expect(col(r, "Type")).toEqual(["Auction", "Auction", "Auction"]);
    expect(col(r, "Price")).toEqual(["5", "5", "5"]);
    expect(col(r, "Category")).toEqual(Array(3).fill("Women's Fashion"));
    expect(col(r, "Shipping Profile")).toEqual(Array(3).fill("8-11 oz"));
    expect(col(r, "Hazmat")).toEqual(Array(3).fill("Not Hazmat"));
    expect(col(r, "Condition")).toEqual(["Pre-owned - Good", "New With Tags", "Pre-owned - Good"]);
    expect(col(r, "Cost Per Item")).toEqual(["", "", ""]); // costs never leave the app
    expect(col(r, "Title")).toEqual([TRICKY_TITLE, "Hermès-style silk scarf", "Leather belt"]);
    // the file itself: quoted where needed, and it reads back to exactly the same cells
    expect(r.csv).toContain('"Vintage ""Levi\'s"" jacket, denim"');
    expect(r.csv.split("\r\n")[0]).toBe(r.headers.join(","));
    const back = Papa.parse<string[]>(r.csv, { skipEmptyLines: true }).data;
    expect(back.length).toBe(4);
    expect(back.slice(1)).toEqual(r.rows);
    expect(back[1][r.headers.indexOf("Description")]).toContain("Small mark on cuff,\nsee photo 3");
    expect(r.warnings.join(" ")).toMatch(/Photo links are blank/);
  });

  it("exports a 4-variant product as one quantity row per size", async () => {
    const r = await t.asUser(owner, (tx) => wn.buildExport(tx, { itemIds: batch.map((i) => i.id), type: "buy_it_now", mode: "grouped", category: "Women's Fashion", shippingProfile: "8-11 oz", offerable: true }));
    expect(r.rows.length).toBe(4);
    expect(r.itemCount).toBe(7);
    expect(col(r, "SKU")).toEqual([`${productCode}-S-SAGE`, `${productCode}-M-SAGE`, `${productCode}-L-SAGE`, `${productCode}-XL-SAGE`]);
    expect(col(r, "Quantity")).toEqual(["2", "1", "3", "1"]);
    expect(col(r, "Type")).toEqual(Array(4).fill("Buy it Now"));
    expect(col(r, "Price")).toEqual(Array(4).fill("38")); // the product's own suggested price, not invented
    expect(col(r, "Offerable")).toEqual(Array(4).fill("TRUE"));
    expect(col(r, "Title")).toEqual(["Lulus Wrap Dress S Sage", "Lulus Wrap Dress M Sage", "Lulus Wrap Dress L Sage", "Lulus Wrap Dress XL Sage"]);
    expect(col(r, "Condition")).toEqual(Array(4).fill("New With Tags"));
  });

  it("mixes individual pieces and quantity rows in one file, and in individual mode every unit keeps its own number", async () => {
    const ids = [...ooak, ...batch].map((i) => i.id);
    const grouped = await t.asUser(owner, (tx) => wn.buildExport(tx, { itemIds: ids, type: "buy_it_now", mode: "grouped", priceCents: 2000, category: "Women's Fashion", shippingProfile: "8-11 oz" }));
    expect(grouped.rows.length).toBe(7); // 3 single pieces + 4 sizes
    expect(col(grouped, "Price").slice(0, 3)).toEqual(["20", "45", "20"]); // default only where the item has no price of its own
    const single = await t.asUser(owner, (tx) => wn.buildExport(tx, { itemIds: ids, type: "buy_it_now", category: "Women's Fashion", shippingProfile: "8-11 oz" }));
    expect(single.rows.length).toBe(10);
    expect(new Set(col(single, "SKU")).size).toBe(10);
    expect(col(single, "SKU").every((s) => /^ITM-\d{6}$/.test(s))).toBe(true);
  });

  it("never invents a price", async () => {
    const r = await t.asUser(owner, (tx) => wn.buildExport(tx, { itemIds: [ooak[0].id], type: "auction", category: "Women's Fashion", shippingProfile: "8-11 oz" }));
    expect(col(r, "Price")).toEqual([""]);
    expect(r.warnings.join(" ")).toMatch(/no starting bid/);
  });

  it("follows a template the owner uploads, and stops calling it officially verified", async () => {
    const csv = "SKU,Title,Brand New Column,Type,Price,Quantity,Category\r\n";
    const read = wn.readTemplateFile("whatnot-template.csv", new TextEncoder().encode(csv));
    expect(read.headers).toEqual(["SKU", "Title", "Brand New Column", "Type", "Price", "Quantity", "Category"]);
    const profile = wn.profileFromTemplate(read, wn.DEFAULT_PROFILE, "whatnot-template.csv", "2026-12-15");
    expect(profile.verified.official).toBe(false);
    expect(profile.columns.find((c) => c.header === "Brand New Column")!.field).toBeNull();
    await t.asUser(owner, (tx) => wn.saveProfile(tx, profile));
    const r = await t.asUser(owner, (tx) => wn.buildExport(tx, { itemIds: [ooak[2].id], type: "auction", startBidCents: 700, category: "Women's Fashion", shippingProfile: "8-11 oz" }));
    expect(r.headers).toEqual(read.headers);
    expect(r.rows[0]).toEqual([ooak[2].item_code, "Leather belt", "", "Auction", "7", "1", "Women's Fashion"]);
    expect(r.warnings.join(" ")).toMatch(/Brand New Column/);
    expect(() => wn.profileFromTemplate({ headers: ["Foo", "Bar"] }, wn.DEFAULT_PROFILE, "x.csv", "2026-12-15")).toThrow(/Title/);
    // people who can't manage selling can't change the profile
    await expect(t.asUser(assistant, (tx) => wn.resetProfile(tx))).rejects.toThrow();
    const reset = await t.asUser(owner, (tx) => wn.resetProfile(tx));
    expect(reset.verified.official).toBe(true);
  });
});

// A file in the layout Whatnot documents for its Financial report (developers.whatnot.com/reports). Values are test data.
const REPORT_HEADER = wn_cols().join(",");
function wn_cols() {
  return ["transaction_completed_at_utc", "order_placed_at_utc", "seller_id", "transaction_type", "transaction_message", "order_id", "listing_title", "listing_description", "product_category", "buy_format", "sale_type",
    "quantity_sold", "sku", "cost_of_goods", "livestream_id", "livestream_title", "buyer_name", "buyer_state", "buyer_country", "shipment_id", "transaction_currency", "transaction_amount", "buyer_paid", "original_item_price",
    "coupon_cost", "post_coupon_price", "seller_shipping_charge", "commission_fee", "commission_tax", "processing_fee", "processing_fee_tax", "ledger_transaction_id"];
}
function reportRow(v: Record<string, string | number>) { return wn_cols().map((c) => String(v[c] ?? "")).map((s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)).join(","); }

describe("Whatnot sales file", () => {
  let file: string;
  const sales = () => t.asUser(owner, (tx) => tx`select s.*, i.item_code from sales s join items i on i.id = s.item_id where s.channel_id = ${whatnot} order by s.created_at, i.item_code`);

  it("recognizes Whatnot's Financial report columns", () => {
    const d = wn.detectSalesMapping(wn_cols());
    expect(d.format).toBe("whatnot_financial_report");
    expect(d.mapping).toMatchObject({ orderId: "order_id", sku: "sku", title: "listing_title", price: "original_item_price", discount: "coupon_cost", marketplaceFee: "commission_fee", marketplaceFeeTax: "commission_tax",
      processingFee: "processing_fee", processingFeeTax: "processing_fee_tax", shippingCost: "seller_shipping_charge", buyer: "buyer_name", soldAt: "order_placed_at_utc", kind: "transaction_type", quantity: "quantity_sold", lineId: "ledger_transaction_id", net: "transaction_amount" });
    expect(wn.detectSalesMapping(["Order #", "Item", "Amount"]).format).toBe("unknown");
    expect(wn.fileMoneyToCents("3.456")).toBe(346); expect(wn.fileMoneyToCents("-3.20")).toBe(-320); expect(wn.fileMoneyToCents("$1,234.50")).toBe(123450); expect(wn.fileMoneyToCents("")).toBeNull(); expect(wn.fileMoneyToCents("n/a")).toBeNull();
    expect(wn.lotFromTitle("#12 Wrap dress")).toBe(12); expect(wn.lotFromTitle("Lot 7 scarf")).toBe(7); expect(wn.lotFromTitle("3 - belt")).toBe(3); expect(wn.lotFromTitle("501 jeans")).toBeNull();
  });

  it("previews without changing anything", async () => {
    file = [REPORT_HEADER,
      reportRow({ order_placed_at_utc: "2026-12-01 18:30:00", transaction_type: "ORDER_EARNINGS", order_id: "900001", listing_title: TRICKY_TITLE, quantity_sold: 1, sku: ooak[0].item_code, buyer_name: "sam_b",
        transaction_amount: "35.34", original_item_price: "40", coupon_cost: "0", seller_shipping_charge: "0", commission_fee: "3.20", commission_tax: "0", processing_fee: "1.46", processing_fee_tax: "0", ledger_transaction_id: "L1" }),
      reportRow({ order_placed_at_utc: "2026-12-01 18:40:00", transaction_type: "ORDER_EARNINGS", order_id: "900002", listing_title: "Lulus Wrap Dress L Sage", quantity_sold: 2, sku: `${productCode}-L-SAGE`, buyer_name: "jo",
        transaction_amount: "66.44", original_item_price: "76.00", coupon_cost: "-2.00", seller_shipping_charge: "0", commission_fee: "5.92", commission_tax: "0.11", processing_fee: "1.53", processing_fee_tax: "0", ledger_transaction_id: "L2" }),
      reportRow({ transaction_type: "SHIPPING_CHARGE", order_id: "900002", transaction_amount: "-4.10", ledger_transaction_id: "L3" }),
      reportRow({ transaction_type: "ORDER_EARNINGS", order_id: "900003", listing_title: "Mystery thing", quantity_sold: 1, sku: "ITM-999999", original_item_price: "10", commission_fee: "0.80", processing_fee: "0.59", ledger_transaction_id: "L4" }),
      reportRow({ transaction_type: "ORDER_EARNINGS", order_id: "900004", listing_title: "Quick add item", quantity_sold: 1, original_item_price: "12", commission_fee: "0.96", processing_fee: "0.65", ledger_transaction_id: "L5" }),
    ].join("\r\n");
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: file }));
    expect(p.format).toBe("whatnot_financial_report");
    expect(p.rows.map((r) => r.state)).toEqual(["new_sale", "new_sale", "not_a_sale", "unmatched", "unmatched"]);
    expect(p.rows[0].matchedBy).toBe("item_number"); expect(p.rows[1].matchedBy).toBe("product_number");
    expect(p.rows[1].items.length).toBe(2);
    expect(p.counts).toMatchObject({ new_sale: 2, not_a_sale: 1, unmatched: 2 });
    expect((await sales()).length).toBe(0);
    expect((await t.asUser(owner, (tx) => tx`select 1 from import_batches`)).length).toBe(0);
  });

  it("creates sales with the real fees from the file and leaves unknown rows unmatched", async () => {
    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: file, filename: "report.csv", userId: owner }));
    expect(r).toMatchObject({ total: 5, created: 3, updated: 0, duplicates: 0, unmatched: 2, notSales: 1, failed: 0 });
    expect(r.unmatchedRows.map((u) => u.orderId)).toEqual(["900003", "900004"]);
    const s = await sales();
    expect(s.length).toBe(3);
    const first = s.find((x) => x.item_code === ooak[0].item_code)!;
    expect(first).toMatchObject({ gross_cents: 4000, discount_cents: 0, marketplace_fee_cents: 320, processing_fee_cents: 146, shipping_cost_cents: 0, fees_estimated: false, external_ref: "900001", cogs_cents: 1000 });
    expect(new Date(first.sold_at).toISOString()).toBe("2026-12-01T18:30:00.000Z");
    // the two dresses share one line: every amount is split so the parts add up exactly to the file
    const dresses = s.filter((x) => x.external_ref === "900002");
    expect(dresses.length).toBe(2);
    expect(dresses.reduce((n, x) => n + x.gross_cents, 0)).toBe(7600);
    expect(dresses.reduce((n, x) => n + x.discount_cents, 0)).toBe(200);
    expect(dresses.reduce((n, x) => n + x.marketplace_fee_cents, 0)).toBe(592 + 11);
    expect(dresses.reduce((n, x) => n + x.processing_fee_cents, 0)).toBe(153);
    expect(new Set(dresses.map((x) => x.order_id)).size).toBe(1); // one Whatnot order, one order to pack
    const profit = await t.asUser(owner, (tx) => tx`select profit_cents from v_sale_profit where sale_id = ${first.id}`);
    expect(Number(profit[0].profit_cents)).toBe(4000 - 320 - 146 - 1000);
    const items = await t.asUser(owner, (tx) => tx`select status from items where id = ${ooak[0].id}`);
    expect(items[0].status).toBe("sold");
    const o = await t.asUser(owner, (tx) => tx`select external_order_id, buyer from orders where id = ${first.order_id}`);
    expect(o[0]).toMatchObject({ external_order_id: "900001", buyer: "sam_b" });
    const b = await t.asUser(owner, (tx) => tx`select rows_total, rows_imported, rows_skipped_duplicate, rows_failed from import_batches where id = ${r.batchId}`);
    expect(b[0]).toMatchObject({ rows_total: 5, rows_imported: 3, rows_skipped_duplicate: 0, rows_failed: 2 });
  });

  it("is idempotent: importing the same file again creates nothing", async () => {
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: file }));
    expect(p.rows.map((r) => r.state)).toEqual(["duplicate", "duplicate", "not_a_sale", "unmatched", "unmatched"]);
    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: file, filename: "report.csv", userId: owner }));
    expect(r).toMatchObject({ created: 0, updated: 0, duplicates: 2, unmatched: 2 });
    expect((await sales()).length).toBe(3);
  });

  it("lets the owner match a leftover row by hand, once", async () => {
    const manual = { "5": ooak[2].item_code.toLowerCase() };
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: file, manual }));
    expect(p.rows[4]).toMatchObject({ state: "new_sale", matchedBy: "by_hand" });
    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: file, manual, userId: owner }));
    expect(r).toMatchObject({ created: 1, duplicates: 2, unmatched: 1 });
    const s = (await sales()).find((x) => x.item_code === ooak[2].item_code)!;
    expect(s).toMatchObject({ gross_cents: 1200, marketplace_fee_cents: 96, processing_fee_cents: 65, fees_estimated: false });
    const again = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: file, manual, userId: owner }));
    expect(again).toMatchObject({ created: 0, duplicates: 3 });
    expect((await sales()).length).toBe(4);
  });

  it("works with a file in another layout once columns are matched, and says fees are estimates when the file has none", async () => {
    const other = `Order #,Item,Amount,Code\r\nZ-1,Silk scarf,$45.00,${ooak[1].item_code}\r\n`;
    const p0 = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: other }));
    expect(p0.missing).toEqual(["price"]); expect(p0.rows).toEqual([]);
    const mapping = { price: "Amount", sku: "Code", title: "Item" };
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: other, mapping }));
    expect(p.missing).toEqual([]); expect(p.hasFees).toBe(false); expect(p.rows[0].state).toBe("new_sale");
    await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: other, mapping, userId: owner }));
    const s = (await sales()).find((x) => x.item_code === ooak[1].item_code)!;
    expect(s).toMatchObject({ gross_cents: 4500, fees_estimated: true, marketplace_fee_cents: 360, processing_fee_cents: 161 }); // 8% and 2.9% + 30c from the channel settings
  });

  it("can't be used by someone without access to money", async () => {
    await expect(t.asUser(assistant, (tx) => wn.commitSalesImport(tx, { text: file, userId: assistant }))).rejects.toThrow();
  });
});

describe("Whatnot payouts file", () => {
  const csv = "Payout ID,Date,Amount,Status\r\nPO-1,2026-12-02,101.78,paid\r\nPO-2,12/09/2026,\"1,250.00\",paid\r\nPO-3,not a date,5,paid\r\n";
  it("imports payouts once", async () => {
    const p = await t.asUser(owner, (tx) => wn.previewPayoutImport(tx, { text: csv }));
    expect(p.mapping).toMatchObject({ ref: "Payout ID", date: "Date", amount: "Amount" });
    expect(p.rows.map((r) => r.state)).toEqual(["new", "new", "problem"]);
    const r = await t.asUser(owner, (tx) => wn.commitPayoutImport(tx, { text: csv, userId: owner }));
    expect(r).toMatchObject({ imported: 2, duplicates: 0, failed: 1, totalCents: 10178 + 125000 });
    const again = await t.asUser(owner, (tx) => wn.commitPayoutImport(tx, { text: csv, userId: owner }));
    expect(again).toMatchObject({ imported: 0, duplicates: 2, failed: 1 });
    const rows = await t.asUser(owner, (tx) => tx`select external_ref, paid_on::text as paid_on, amount_cents from payouts where channel_id = ${whatnot} order by paid_on`);
    expect(rows).toEqual([{ external_ref: "PO-1", paid_on: "2026-12-02", amount_cents: 10178 }, { external_ref: "PO-2", paid_on: "2026-12-09", amount_cents: 125000 }]);
  });
  it("still dedupes when the file has no payout number", async () => {
    const bare = "Date,Amount\r\n2026-12-16,50.00\r\n2026-12-16,50.00\r\n";
    const a = await t.asUser(owner, (tx) => wn.commitPayoutImport(tx, { text: bare }));
    const b = await t.asUser(owner, (tx) => wn.commitPayoutImport(tx, { text: bare }));
    expect([a.imported, b.imported, b.duplicates]).toEqual([2, 0, 2]);
  });
});

// The API client can't be run against Whatnot here (no token). These check only the pure request builders and
// response readers, using the example payloads published in Whatnot's API description on 2026-12-15.
describe("Whatnot API client (pure parts only)", () => {
  const ORDER_EXAMPLE = { amounts: { applied_discount: { amount: { amount: "2", currency: "USD" }, type: "fixed_price" }, shipping: { amount: "5.99", currency: "USD" }, subtotal: { amount: "42", currency: "USD" }, tax: { amount: "3.78", currency: "USD" }, total: { amount: "49.77", currency: "USD" } },
    buyer: { display_name: "Card Collector", id: "6789", username: "cardcollector" }, created_at: "2026-09-21T12:00:00.000Z", id: "123456", show_id: "0b6f3c1e-8a52-4d2e-9f7a-3c5d1e2f4a6b", status: "pending_fulfillment", transaction_type: "auction",
    updated_at: "2026-09-21T13:00:00.000Z", url: "https://www.whatnot.com/dashboard/orders/5f0c2b7e-1d3a-4c6b-9e8f-7a6b5c4d3e2f" };
  const ITEM_EXAMPLE = { id: "987654", order_id: "123456", price_includes_tax: false, product_external_id: "shopify-product-1", product_id: "4321", purchased_item: { description: "Near mint, graded PSA 9.", sku: "CHAR-BS-PSA9", title: "Charizard Holo - Base Set" },
    quantity: 1, shipment_id: "55555", unit_price: { amount: "42", currency: "USD" }, variant_external_id: "shopify-variant-1", variant_id: "0f5e1c9a-2b7d-4e3f-8a6b-1c2d3e4f5a6b" };

  it("says not connected when there is no token, for reads and writes", async () => {
    expect(api.connectionState()).toBe("not_connected");
    expect(await api.getMe()).toEqual({ ok: false, reason: "not_connected" });
    expect(await api.listProducts({ limit: 1 })).toEqual({ ok: false, reason: "not_connected" });
    expect(await api.testConnection()).toEqual({ ok: false, reason: "not_connected" });
    expect(await api.pullRecentOrders()).toEqual({ ok: false, reason: "not_connected" });
    expect(await api.setInventory([{ variantId: "v", quantity: 1, idempotencyKey: "k" }], true)).toEqual({ ok: false, reason: "not_connected" });
    expect(api.liveSyncEnabled()).toBe(false);
  });
  it("builds requests the way the docs describe", () => {
    const r = api.buildRequest("wn_pat_tk_test", "GET", "/products", { query: api.pageQuery({ limit: 500, cursor: "abc=", reverse: false }) });
    expect(r.url).toBe("https://api.whatnot.com/seller-api/rest/v2/products?limit=50&cursor=abc%3D&reverse=false");
    expect(r.init).toEqual({ method: "GET", headers: { Authorization: "Bearer wn_pat_tk_test", Accept: "application/json" } });
    const w = api.buildRequest("t", "POST", "/inventory/set", { body: api.buildSetInventory([{ variantId: "v1", quantity: 3, idempotencyKey: "k1" }]) });
    expect(w.init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(w.init.body!)).toEqual({ items: [{ variant_id: "v1", quantity: 3, idempotency_key: "k1" }] });
    expect(() => api.buildSetInventory(Array.from({ length: 11 }, (_, i) => ({ variantId: `v${i}`, quantity: 1, idempotencyKey: `k${i}` })))).toThrow(/1 to 10/);
    expect(api.buildMerchandise({ saleType: "auction", shows: { strategy: "ADD", showIds: ["s1"] } })).toEqual({ transaction_type: "auction", shows: { strategy: "ADD", show_ids: ["s1"] } });
    expect(() => api.buildMerchandise({ saleType: "auction", reserveForLive: false })).toThrow();
    expect(api.buildVariantPatch([{ id: "v1", sku: "ITM-000001", priceCents: 1250 }])).toEqual({ variants: [{ id: "v1", sku: "ITM-000001", price: { amount: "12.5", currency: "USD" } }], allow_partial_updates: false });
    expect(api.buildFinancialReport({ start: new Date("2026-12-01T00:00:00.000Z") })).toEqual({ report_parameters: { report_type: "seller_financial_report", start_date: "2026-12-01T00:00:00.000Z" } });
  });
  it("reads money, orders and order items from the documented examples", () => {
    expect(api.moneyToCents({ amount: "42", currency: "USD" })).toBe(4200);
    expect(api.moneyToCents({ amount: "12.5", currency: "USD" })).toBe(1250);
    expect(api.moneyToCents({ amount: "5.99", currency: "USD" })).toBe(599);
    expect(api.moneyToCents(null)).toBeNull(); expect(api.moneyToCents({ amount: "abc", currency: "USD" })).toBeNull();
    expect(api.centsToMoney(4200)).toEqual({ amount: "42", currency: "USD" }); expect(api.centsToMoney(1205)).toEqual({ amount: "12.05", currency: "USD" });
    expect(api.mapOrder(ORDER_EXAMPLE as never)).toEqual({ externalOrderId: "123456", status: "pending_fulfillment", showExternalId: "0b6f3c1e-8a52-4d2e-9f7a-3c5d1e2f4a6b", saleType: "auction", buyer: "cardcollector", orderedAt: "2026-09-21T12:00:00.000Z",
      subtotalCents: 4200, shippingChargedCents: 599, taxCents: 378, totalCents: 4977, url: ORDER_EXAMPLE.url });
    expect(api.mapOrderItem(ITEM_EXAMPLE as never)).toEqual({ externalItemId: "987654", externalOrderId: "123456", sku: "CHAR-BS-PSA9", title: "Charizard Holo - Base Set", quantity: 1, unitPriceCents: 4200, productExternalId: "shopify-product-1", variantExternalId: "shopify-variant-1" });
    expect(api.mapPage({ data: [ORDER_EXAMPLE], next_cursor: "n1" })).toEqual({ data: [ORDER_EXAMPLE], nextCursor: "n1" });
    expect(api.mapPage(null)).toEqual({ data: [], nextCursor: null });
  });
  it("reads the documented error shapes", () => {
    expect(api.mapFailure(429, { type: "rate-limited", title: "Rate limited", status: 429, detail: "Rate limit exceeded" }, "1")).toEqual({ ok: false, reason: "rate_limited", status: 429, type: "rate-limited", detail: "Rate limit exceeded", retryAfterSeconds: 1 });
    expect(api.mapFailure(422, { detail: [{ loc: ["body", "items", 0, "quantity"], msg: "Input should be greater than or equal to 0", type: "greater_than_equal" }] })).toMatchObject({ reason: "invalid", detail: "body.items.0.quantity: Input should be greater than or equal to 0" });
    expect(api.mapFailure(401, null).reason).toBe("unauthorized");
    expect(api.mapFailure(403, { type: "missing-scope", status: 403, detail: "Needs read:orders" })).toMatchObject({ reason: "forbidden", type: "missing-scope" });
    expect(api.explainFailure({ ok: false, reason: "not_connected" })).toMatch(/Not connected yet/);
  });
  it("lists what the API covers without claiming payouts", () => {
    expect(api.API_SUPPORT.find((s) => s.area === "Payouts")!.level).toBe("not_supported");
    expect(api.API_SUPPORT.map((s) => s.area)).toEqual(["Products", "Sizes and colors", "Item numbers (SKUs)", "Quantities", "Buy It Now listings", "Auctions", "Draft listings", "Live shows", "Orders", "Shipments", "Sales reporting", "Marketplace fees", "Payouts"]);
  });
});
