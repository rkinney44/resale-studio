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
    // it asks instead: every value Whatnot requires that the app can't work out is listed as "needs your choice"
    expect(r.needsChoice.map((n) => n.field)).toEqual(["subCategory", "price"]);
    const none = await t.asUser(owner, (tx) => wn.buildExport(tx, { itemIds: [ooak[0].id], type: "auction" }));
    expect(none.needsChoice.map((n) => n.field)).toEqual(["category", "shippingProfile", "price"]);
    // her choice for that row fills it
    const chosen = await t.asUser(owner, (tx) => wn.buildExport(tx, { itemIds: [ooak[0].id], type: "auction", category: "Women's Fashion", subCategory: "Women's Contemporary", shippingProfile: "8-11 oz",
      overrides: { [ooak[0].item_code]: { priceCents: 900, condition: "Pre-owned - Excellent" } } }));
    expect(chosen.needsChoice).toEqual([]);
    expect(col(chosen, "Price")).toEqual(["9"]); expect(col(chosen, "Condition")).toEqual(["Pre-owned - Excellent"]);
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

const R = (v: Record<string, string | number>) => reportRow(v);
describe("Whatnot report import", () => {
  let file: string;
  const sales = () => t.asUser(owner, (tx) => tx`select s.*, i.item_code from sales s left join items i on i.id = s.item_id where s.channel_id = ${whatnot} and s.status <> 'canceled' order by s.created_at, i.item_code nulls last`);
  const L = (size: string) => batch.filter((_, n) => n >= ({ S: 0, M: 2, L: 3, XL: 6 } as Record<string, number>)[size]).slice(0, ({ S: 2, M: 1, L: 3, XL: 1 } as Record<string, number>)[size]);

  it("recognizes Whatnot's Financial report and its Weekly Orders report", () => {
    const d = wn.detectSalesMapping(wn_cols());
    expect(d.format).toBe("whatnot_financial_report");
    expect(d.mapping).toMatchObject({ orderId: "order_id", sku: "sku", title: "listing_title", price: "original_item_price", discount: "coupon_cost", marketplaceFee: "commission_fee", marketplaceFeeTax: "commission_tax",
      processingFee: "processing_fee", processingFeeTax: "processing_fee_tax", shippingCost: "seller_shipping_charge", buyer: "buyer_name", soldAt: "order_placed_at_utc", kind: "transaction_type", quantity: "quantity_sold", lineId: "ledger_transaction_id", net: "transaction_amount", message: "transaction_message" });
    // column names from help.whatnot.com article 36772664621837 (Seller Weekly Orders Report), read 2026-12-15
    const weekly = wn.detectSalesMapping(["Report Start Date", "Order Placed At UTC", "Transaction Completed at UTC", "Transaction Type", "Transaction Amount", "Order ID", "Listing Title", "SKU", "Quantity Sold", "Buyer Name",
      "Original Item Price", "Coupon Cost", "Shipping Fee", "Commission Fee", "Payment Processing Fee", "Tax on Commission", "Tax on Payment Processing Fee", "Ledger Transaction ID"]);
    expect(weekly.format).toBe("whatnot_weekly_orders_report");
    expect(weekly.mapping).toMatchObject({ orderId: "Order ID", kind: "Transaction Type", net: "Transaction Amount", marketplaceFee: "Commission Fee", marketplaceFeeTax: "Tax on Commission", processingFee: "Payment Processing Fee", processingFeeTax: "Tax on Payment Processing Fee", shippingCost: "Shipping Fee", lineId: "Ledger Transaction ID" });
    expect(wn.rowTypeOf("Order Earnings")).toBe("sale"); expect(wn.rowTypeOf("ORDER_REFUND")).toBe("refund"); expect(wn.rowTypeOf("Tips")).toBe("tip"); expect(wn.rowTypeOf("ADS")).toBe("unknown");
    expect(wn.detectSalesMapping(["Order #", "Item", "Amount"]).format).toBe("unknown");
    expect(wn.fileMoneyToCents("3.456")).toBe(346); expect(wn.fileMoneyToCents("-3.20")).toBe(-320); expect(wn.fileMoneyToCents("$1,234.50")).toBe(123450); expect(wn.fileMoneyToCents("")).toBeNull(); expect(wn.fileMoneyToCents("n/a")).toBeNull();
    expect(wn.lotFromTitle("#12 Wrap dress")).toBe(12); expect(wn.lotFromTitle("Lot 7 scarf")).toBe(7); expect(wn.lotFromTitle("3 - belt")).toBe(3); expect(wn.lotFromTitle("501 jeans")).toBeNull();
  });

  it("previews every documented row type, an unknown type and an unmatched order, without changing anything", async () => {
    file = [REPORT_HEADER,
      R({ order_placed_at_utc: "2026-12-01 18:30:00", transaction_type: "ORDER_EARNINGS", order_id: "900001", listing_title: TRICKY_TITLE, quantity_sold: 1, sku: ooak[0].item_code, buyer_name: "sam_b",
        transaction_amount: "35.34", original_item_price: "40", coupon_cost: "0", seller_shipping_charge: "0", commission_fee: "3.20", commission_tax: "0", processing_fee: "1.46", processing_fee_tax: "0", ledger_transaction_id: "L1" }),
      R({ order_placed_at_utc: "2026-12-01 18:40:00", transaction_type: "ORDER_EARNINGS", order_id: "900002", listing_title: "Lulus Wrap Dress L Sage", quantity_sold: 2, sku: `${productCode}-L-SAGE`, buyer_name: "jo",
        transaction_amount: "66.44", original_item_price: "76.00", coupon_cost: "-2.00", seller_shipping_charge: "0", commission_fee: "5.92", commission_tax: "0.11", processing_fee: "1.53", processing_fee_tax: "0", ledger_transaction_id: "L2" }),
      R({ transaction_type: "SHIPPING_CHARGE", order_id: "900002", transaction_amount: "-4.10", ledger_transaction_id: "L3" }),
      R({ transaction_type: "ORDER_EARNINGS", order_id: "900003", listing_title: "Mystery thing", quantity_sold: 1, sku: "ITM-999999", original_item_price: "10", commission_fee: "0.80", processing_fee: "0.59", transaction_amount: "8.61", ledger_transaction_id: "L4" }),
      R({ transaction_type: "ORDER_EARNINGS", order_id: "900004", listing_title: "Quick add item", quantity_sold: 1, original_item_price: "12", commission_fee: "0.96", processing_fee: "0.65", transaction_amount: "10.39", ledger_transaction_id: "L5" }),
      R({ order_placed_at_utc: "2026-12-02 19:00:00", transaction_type: "ORDER_EARNINGS", order_id: "900005", listing_title: "Lulus Wrap Dress M Sage", quantity_sold: 1, sku: `${productCode}-M-SAGE`, buyer_name: "kim",
        transaction_amount: "26.43", original_item_price: "30", coupon_cost: "0", seller_shipping_charge: "0", commission_fee: "2.40", processing_fee: "1.17", ledger_transaction_id: "L6" }),
      R({ transaction_type: "TIP", order_id: "900001", buyer_name: "sam_b", transaction_amount: "2.00", ledger_transaction_id: "L7" }),
      R({ transaction_type: "CARRIER_ADJUSTMENT", order_id: "900001", transaction_amount: "-1.25", ledger_transaction_id: "L8" }),
      R({ transaction_type: "CARRIER_ADJUSTMENT_REFUND", order_id: "900005", transaction_amount: "0.50", ledger_transaction_id: "L9" }),
      R({ transaction_completed_at_utc: "2026-12-05 10:00:00", transaction_type: "ORDER_REFUND", order_id: "900005", transaction_amount: "-5.00", ledger_transaction_id: "L10" }),
      R({ transaction_type: "ORDER_REFUND_SHIPPING_COSTS", order_id: "900005", transaction_amount: "-1.00", ledger_transaction_id: "L11" }),
      R({ transaction_type: "APPEALED_ORDER_REFUND", order_id: "900001", transaction_amount: "5.00", ledger_transaction_id: "L12" }),
      R({ transaction_type: "PROMO_CREDIT", transaction_amount: "3.00", ledger_transaction_id: "L13" }),
      R({ transaction_type: "ORDER_REFUND", order_id: "900777", transaction_amount: "-3.00", ledger_transaction_id: "L14" }),
      R({ transaction_type: "APPEALED_ORDER_REFUND_SHIPPING_COSTS", order_id: "900001", transaction_amount: "1.00", ledger_transaction_id: "L15" }),
    ].join("\r\n");
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: file }));
    expect(p.format).toBe("whatnot_financial_report");
    expect(p.rows.map((r) => r.state)).toEqual(["new_sale", "new_sale", "adjustment", "unmatched", "unmatched", "new_sale", "adjustment", "adjustment", "adjustment", "refund", "adjustment", "review", "review", "review", "review"]);
    expect(p.rows.map((r) => r.rowType)).toEqual(["sale", "sale", "shipping_charge", "sale", "sale", "sale", "tip", "carrier_adjustment", "carrier_adjustment_refund", "refund", "refund_shipping", "appealed_refund", "unknown", "refund", "appealed_refund_shipping"]);
    // one physical item named by item number: bound. Two of a size with three on the shelf: no unit chosen. The only M: bound.
    expect(p.rows[0]).toMatchObject({ matchedBy: "item_number", unbound: null }); expect(p.rows[0].items.map((i) => i.code)).toEqual([ooak[0].item_code]);
    expect(p.rows[1].items).toEqual([]); expect(p.rows[1].unbound).toMatchObject({ available: 3 }); expect(p.rows[1].message).toMatch(/you'll scan the one you actually pick/);
    expect(p.rows[5].items.map((i) => i.code)).toEqual([L("M")[0].item_code]);
    // a refund row and the sale row of the same order have different keys
    expect(p.rows[9].key).not.toBe(p.rows[5].key); expect(p.rows[9].key).toMatch(/^refund:900005\|L10$/);
    // signs: transaction_amount is from her side; the effect on revenue, fees and shipping is shown per row and in total
    expect(p.rows[2].effect).toEqual({ revenueCents: 0, feesCents: 0, shippingCents: 410 });
    expect(p.rows[6].effect).toEqual({ revenueCents: 200, feesCents: 0, shippingCents: 0 });
    expect(p.rows[7].effect.shippingCents).toBe(125); expect(p.rows[8].effect.shippingCents).toBe(-50);
    expect(p.rows[9].effect.revenueCents).toBe(-500);
    expect(p.net).toEqual({ revenueCents: 4000 + 7400 + 3000 + 200 - 500, feesCents: 466 + 756 + 357, shippingCents: 410 + 125 - 50 + 100 });
    // rows whose reading isn't settled by the documentation need her OK; rows checked against their own total don't
    expect(p.rows[0]).toMatchObject({ needsConfirm: false }); expect(p.rows[0].interpretation).toMatch(/Checked against Whatnot's own total/);
    expect(p.rows.filter((r) => r.needsConfirm).map((r) => r.index)).toEqual([3, 10, 11]);
    expect(p.byType.find((b) => b.type === "sale")).toMatchObject({ rows: 5 });
    expect(p.byType.find((b) => b.type === "unknown")).toMatchObject({ rows: 1, amountCents: 300 });
    expect(p.rows[12].review).toMatchObject({ kind: "unknown_row_type" }); expect(p.rows[11].review).toMatchObject({ kind: "appealed_refund" }); expect(p.rows[13].review).toMatchObject({ kind: "unmatched_refund" });
    expect((await sales()).length).toBe(0);
    expect((await t.asUser(owner, (tx) => tx`select 1 from import_batches`)).length).toBe(0);
    expect((await t.asUser(owner, (tx) => tx`select 1 from finance_exceptions`)).length).toBe(0);
  });

  it("waits for her OK, then records sales, refunds and adjustments and sends the rest to Needs review", async () => {
    await expect(t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: file, filename: "report.csv", userId: owner }))).rejects.toThrow(/need your OK/);
    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: file, filename: "report.csv", userId: owner, confirmed: true }));
    expect(r).toMatchObject({ total: 15, created: 4, updated: 0, duplicates: 0, unmatched: 2, refunds: 1, adjustments: 5, reviewed: 4, failed: 0 });
    expect(r.net).toEqual({ revenueCents: 14100, feesCents: 1579, shippingCents: 585 });
    const s = await sales();
    expect(s.length).toBe(4);
    const first = s.find((x) => x.item_code === ooak[0].item_code)!;
    expect(first).toMatchObject({ gross_cents: 4000, discount_cents: 0, marketplace_fee_cents: 320, processing_fee_cents: 146, shipping_cost_cents: 0, fees_estimated: false, external_ref: "900001", cogs_cents: 1000 });
    expect(new Date(first.sold_at).toISOString()).toBe("2026-12-01T18:30:00.000Z");
    // the two dresses: two sales with no unit chosen yet; amounts split so the parts add up exactly to the file
    const dresses = s.filter((x) => x.external_ref === "900002");
    expect(dresses.map((d) => d.item_id)).toEqual([null, null]);
    expect(dresses.reduce((n, x) => n + x.gross_cents, 0)).toBe(7600);
    expect(dresses.reduce((n, x) => n + x.discount_cents, 0)).toBe(200);
    expect(dresses.reduce((n, x) => n + x.marketplace_fee_cents, 0)).toBe(603);
    expect(new Set(dresses.map((x) => x.order_id)).size).toBe(1);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from items where id in ${tx(L("L").map((i) => i.id))} and status = 'in_stock'`))[0].n).toBe(3); // no unit was guessed
    // refund and sale of the same order both landed
    const m = s.find((x) => x.external_ref === "900005")!;
    expect(m.item_code).toBe(L("M")[0].item_code); expect(m.status).toBe("partially_refunded");
    const refunds = await t.asUser(owner, (tx) => tx`select amount_cents::int, external_ref from refunds where sale_id = ${m.id}`);
    expect(refunds).toEqual([{ amount_cents: 500, external_ref: "refund:900005|L10" }]);
    const adj = await t.asUser(owner, (tx) => tx`select kind, amount_cents::int, order_ref, sale_id from sale_adjustments where channel_id = ${whatnot} order by external_ref`);
    const byKind = (rows: unknown[][]) => rows.map((x) => JSON.stringify(x)).sort();
    expect(byKind(adj.map((a) => [a.kind, a.amount_cents, a.order_ref]))).toEqual(byKind([["tip", 200, "900001"], ["carrier_adjustment", -125, "900001"], ["carrier_adjustment", 50, "900005"], ["shipping_adjustment", -410, "900002"], ["shipping_adjustment", -100, "900005"]]));
    expect(adj.length).toBe(5);
    expect(adj.find((a) => a.kind === "tip")!.sale_id).toBe(first.id); // tied to the sale because the order has exactly one
    const ex = await t.asUser(owner, (tx) => tx`select kind, source, dedupe_key, raw from finance_exceptions where status = 'open' order by dedupe_key`);
    expect(ex.map((e) => e.kind).sort()).toEqual(["appealed_refund", "appealed_refund", "unknown_row_type", "unmatched_order", "unmatched_order", "unmatched_refund"].sort());
    expect(ex.every((e) => e.source === "whatnot_report" && e.dedupe_key.startsWith("whatnot:") && e.raw.values)).toBe(true);
    const review = await t.asUser(owner, (tx) => wn.needsReview(tx, { fin: true }));
    expect(review.filter((x) => x.source === "exception").length).toBe(6);
    expect(await t.asUser(owner, (tx) => wn.needsReviewCount(tx, { fin: true }))).toBe(review.length);
  });

  it("is idempotent: importing the same file again adds nothing anywhere", async () => {
    const count = () => t.asUser(owner, async (tx) => ({ s: (await sales()).length, f: (await tx`select count(*)::int as n from refunds`)[0].n, a: (await tx`select count(*)::int as n from sale_adjustments`)[0].n, e: (await tx`select count(*)::int as n from finance_exceptions`)[0].n }));
    const before = await count();
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: file }));
    expect(p.rows.filter((r) => r.state === "duplicate").length).toBe(9);
    expect(p.rows.filter((r) => r.review).every((r) => r.review!.alreadyThere)).toBe(true);
    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: file, filename: "report.csv", userId: owner, confirmed: true }));
    expect(r).toMatchObject({ created: 0, refunds: 0, adjustments: 0, duplicates: 9 });
    expect(await count()).toEqual(before);
  });

  it("lets the owner match a leftover row from Needs review, once", async () => {
    const item = (await t.asUser(owner, (tx) => wn.needsReview(tx, { fin: true }))).find((x) => x.kind === "unmatched_order" && /900004/.test(x.detail))!;
    expect(item.actions).toContain("match_item");
    await t.asUser(owner, (tx) => wn.resolveMatchItem(tx, item.exceptionId!, ooak[2].item_code.toLowerCase(), owner));
    const s = (await sales()).find((x) => x.item_code === ooak[2].item_code)!;
    expect(s).toMatchObject({ gross_cents: 1200, marketplace_fee_cents: 96, processing_fee_cents: 65, fees_estimated: false, external_ref: "900004" });
    expect((await t.asUser(owner, (tx) => tx`select status from finance_exceptions where id = ${item.exceptionId}`))[0].status).toBe("resolved");
    const again = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: file, userId: owner, confirmed: true }));
    expect(again).toMatchObject({ created: 0, duplicates: 10 });
  });

  it("resolves other review items: a refund onto a chosen sale, an adjustment, and 'expected' with a reason", async () => {
    const list = () => t.asUser(owner, (tx) => wn.needsReview(tx, { fin: true }));
    const refund = (await list()).find((x) => x.kind === "unmatched_refund")!;
    const first = (await sales()).find((x) => x.item_code === ooak[0].item_code)!;
    await t.asUser(owner, (tx) => wn.resolveMatchSale(tx, refund.exceptionId!, first.id, owner));
    expect((await t.asUser(owner, (tx) => tx`select amount_cents::int from refunds where sale_id = ${first.id}`))[0].amount_cents).toBe(300);
    const unknown = (await list()).find((x) => x.kind === "unknown_row_type")!;
    await t.asUser(owner, (tx) => wn.resolveAsAdjustment(tx, unknown.exceptionId!, { kind: "fee_adjustment" }, owner));
    expect((await t.asUser(owner, (tx) => tx`select kind, amount_cents::int from sale_adjustments where exception_id = ${unknown.exceptionId}`))[0]).toEqual({ kind: "fee_adjustment", amount_cents: 300 });
    const appeal = (await list()).find((x) => x.kind === "appealed_refund")!;
    await expect(t.asUser(owner, (tx) => wn.markExpected(tx, appeal.key, "", owner))).rejects.toThrow(/why/);
    await t.asUser(owner, (tx) => wn.markExpected(tx, appeal.key, "Checked in Whatnot: appeal was denied", owner));
    expect((await t.asUser(owner, (tx) => tx`select status, resolution from finance_exceptions where id = ${appeal.exceptionId}`))[0]).toEqual({ status: "dismissed", resolution: "Expected: Checked in Whatnot: appeal was denied" });
  });

  it("works with a file in another layout once columns are matched, and says fees are estimates when the file has none", async () => {
    const other = `Order #,Item,Amount,Code\r\nZ-1,Silk scarf,$45.00,${ooak[1].item_code}\r\n`;
    const p0 = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: other }));
    expect(p0.missing).toEqual(["price"]); expect(p0.rows).toEqual([]);
    const mapping = { price: "Amount", sku: "Code", title: "Item" };
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: other, mapping }));
    expect(p.missing).toEqual([]); expect(p.hasFees).toBe(false); expect(p.rows[0].state).toBe("new_sale"); expect(p.rows[0].needsConfirm).toBe(false);
    await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: other, mapping, userId: owner }));
    const s = (await sales()).find((x) => x.item_code === ooak[1].item_code)!;
    expect(s).toMatchObject({ gross_cents: 4500, fees_estimated: true, marketplace_fee_cents: 360, processing_fee_cents: 161 });
  });

  it("refuses a row whose numbers don't add up instead of guessing, and sends it to review", async () => {
    const bad = [REPORT_HEADER, R({ transaction_type: "ORDER_EARNINGS", order_id: "900099", sku: batch[0].item_code, quantity_sold: 1, original_item_price: "20", commission_fee: "1.60", processing_fee: "0.88", transaction_amount: "25.00", ledger_transaction_id: "B1" })].join("\r\n");
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: bad }));
    expect(p.rows[0]).toMatchObject({ state: "problem" }); expect(p.rows[0].review!.kind).toBe("numbers_dont_add_up");
    await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: bad, userId: owner }));
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${batch[0].id}`))[0].status).toBe("in_stock");
  });

  it("can't be used by someone without access to money", async () => {
    await expect(t.asUser(assistant, (tx) => wn.commitSalesImport(tx, { text: file, userId: assistant, confirmed: true }))).rejects.toThrow();
  });
});

describe("rolling back a Whatnot import", () => {
  // everything a rollback must put back, without the history tables (which keep the record of what happened on purpose)
  const snapshot = () => t.asUser(owner, async (tx) => ({
    items: await tx`select id, status, sold_at from items order by id`,
    sales: await tx`select id, item_id, order_id, gross_cents, discount_cents, marketplace_fee_cents, processing_fee_cents, shipping_cost_cents, fees_estimated, external_ref, status from sales where status <> 'canceled' order by id`,
    orders: await tx`select id, status, external_order_id, buyer, tracking from orders where status <> 'canceled' order by id`,
    refunds: await tx`select id, amount_cents from refunds order by id`,
    adjustments: await tx`select id, amount_cents from sale_adjustments order by id`,
    exceptions: await tx`select id from finance_exceptions where status = 'open' order by id`,
    listings: await tx`select id, status from listings order by id`,
    tasks: await tx`select id from tasks where status = 'open' order by id`,
    shows: await tx`select id, result, sold_price_cents, external_order_ref, buyer from show_items order by id`,
    keys: await tx`select kind, key from import_keys order by kind, key`,
  }));
  let fresh: { id: string; item_code: string }[];
  let text: string;

  it("restores exactly what was there before", async () => {
    fresh = await t.asUser(owner, (tx) => core.createItems(tx, { count: 2, quickName: "Rollback piece", condition: "good", userId: owner }));
    await t.asUser(owner, async (tx) => {
      // one is also listed on eBay, so the sale raises a take-down to-do that the rollback must withdraw
      const ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
      await tx`insert into listings (item_id, channel_id, status, title, price_cents) values (${fresh[0].id}, ${ebay}, 'active', 'Rollback piece', 2000)`;
      await tx`update items set status = 'listed' where id = ${fresh[0].id}`;
    });
    text = [REPORT_HEADER,
      R({ transaction_type: "ORDER_EARNINGS", order_id: "950001", sku: fresh[0].item_code, quantity_sold: 1, original_item_price: "20", commission_fee: "1.60", processing_fee: "0.88", transaction_amount: "17.52", ledger_transaction_id: "RB1" }),
      R({ transaction_type: "ORDER_EARNINGS", order_id: "950002", sku: fresh[1].item_code, quantity_sold: 1, original_item_price: "15", commission_fee: "1.20", processing_fee: "0.74", transaction_amount: "13.06", ledger_transaction_id: "RB2" }),
      R({ transaction_type: "ORDER_REFUND", order_id: "950002", transaction_amount: "-15.00", ledger_transaction_id: "RB3" }),
      R({ transaction_type: "TIP", order_id: "950001", transaction_amount: "1.00", ledger_transaction_id: "RB4" }),
      R({ transaction_type: "SOMETHING_NEW", order_id: "950001", transaction_amount: "1.00", ledger_transaction_id: "RB5" }),
    ].join("\r\n");
    const before = await snapshot();
    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text, userId: owner, confirmed: true }));
    expect(r).toMatchObject({ created: 2, refunds: 1, adjustments: 1, reviewed: 1 });
    expect(await snapshot()).not.toEqual(before);
    const plan = await t.asUser(owner, (tx) => wn.previewRollback(tx, r.batchId));
    expect(plan.lines.map((l) => l.action)).toEqual(["exception", "adjustment", "refund", "sale_created", "sale_created"]);
    expect(plan.lines.filter((l) => !l.ok)).toEqual([]);
    const done = await t.asUser(owner, (tx) => wn.rollbackImport(tx, r.batchId, { userId: owner }));
    expect(done).toEqual({ undone: 5, blocked: [] });
    expect(await snapshot()).toEqual(before); // the diff is empty
    expect((await t.asUser(owner, (tx) => tx`select status from import_batches where id = ${r.batchId}`))[0].status).toBe("rolled_back");
    // the keys were released, so the same file can be imported again
    const again = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text }));
    expect(again.rows.map((x) => x.state)).toEqual(["new_sale", "new_sale", "refund", "adjustment", "review"]);
  });

  it("refuses to undo a row that is no longer safe, with the reason, and undoes the rest", async () => {
    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text, userId: owner, confirmed: true }));
    const s = await t.asUser(owner, (tx) => tx`select order_id from sales where item_id = ${fresh[0].id} and status = 'completed'`);
    await t.asUser(owner, (tx) => tx`update orders set status = 'shipped', shipped_at = now() where id = ${s[0].order_id}`);
    const done = await t.asUser(owner, (tx) => wn.rollbackImport(tx, r.batchId, { userId: owner }));
    expect(done.undone).toBe(4);
    expect(done.blocked.map((b) => [b.action, b.reason])).toEqual([["sale_created", expect.stringMatching(/already shipped/)]]);
    expect((await t.asUser(owner, (tx) => tx`select status from sales where item_id = ${fresh[0].id} and status <> 'canceled'`))[0].status).toBe("completed");
    expect((await t.asUser(owner, (tx) => tx`select status from import_batches where id = ${r.batchId}`))[0].status).toBe("committed");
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

// The client against a local fake HTTP server started here, answering the way Whatnot's documentation describes
// (developers.whatnot.com, read 2026-12-15). This proves only that the client matches the documentation.
describe("Whatnot API client against a local fake server (documentation only)", () => {
  type Hit = { method: string; url: string; auth: string | undefined; body: string };
  let server: import("http").Server, base: string;
  const hits: Hit[] = [];
  let script: (h: Hit) => { status: number; body?: unknown; headers?: Record<string, string> };
  beforeAll(async () => {
    const http = await import("http");
    server = http.createServer((req, res) => {
      let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
        const h = { method: req.method!, url: req.url!, auth: req.headers.authorization, body };
        hits.push(h);
        const r = script(h);
        res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) }); res.end(r.body === undefined ? "" : JSON.stringify(r.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return () => new Promise<void>((r) => server.close(() => r()));
  });
  // a clock that only moves when the client sleeps, so throttling is measured exactly and the test doesn't wait
  const fakeTime = () => { let t0 = 0; const sleeps: number[] = []; return { now: () => t0, sleep: async (ms: number) => { sleeps.push(ms); t0 += ms; }, sleeps }; };

  it("sends the bearer token, follows next_cursor across pages and keeps to 10 requests a second", async () => {
    hits.length = 0;
    script = (h) => {
      const u = new URL(h.url, base);
      const c = u.searchParams.get("cursor");
      return { status: 200, body: c === null ? { data: [{ id: "o1" }, { id: "o2" }], next_cursor: "p2" } : c === "p2" ? { data: [{ id: "o3" }], next_cursor: "p3" } : { data: [{ id: "o4" }], next_cursor: null } };
    };
    const clock = fakeTime();
    const c = api.createClient({ token: "wn_pat_tk_fake", baseUrl: base, ...clock });
    const r = await c.listAll<{ id: string }>("/orders", { limit: 2 });
    expect(r).toEqual({ ok: true, data: { items: [{ id: "o1" }, { id: "o2" }, { id: "o3" }, { id: "o4" }], truncated: false, pages: 3 } });
    expect(hits.map((h) => h.url)).toEqual(["/orders?limit=2", "/orders?limit=2&cursor=p2", "/orders?limit=2&cursor=p3"]);
    expect(hits.every((h) => h.auth === "Bearer wn_pat_tk_fake" && h.method === "GET")).toBe(true);
    expect(clock.sleeps).toEqual([100, 100]); // request starts 100 ms apart
    const capped = await c.listAll("/orders", { limit: 2, maxPages: 2 });
    expect(capped.ok && capped.data).toMatchObject({ truncated: true, pages: 2 });
  });

  it("waits Retry-After on 429, backs off, and stops after the retries with a plain message", async () => {
    hits.length = 0;
    let n = 0;
    script = () => (++n <= 2 ? { status: 429, headers: { "retry-after": "2" }, body: { type: "rate-limited", title: "Rate limited", status: 429, detail: "Rate limit exceeded" } } : { status: 200, body: { id: "u1", username: "kait" } });
    const clock = fakeTime();
    const c = api.createClient({ token: "t", baseUrl: base, ...clock, random: () => 1 });
    const r = await c.call<{ username: string }>("GET", "/users/me");
    expect(r).toEqual({ ok: true, data: { id: "u1", username: "kait" } });
    expect(hits.length).toBe(3);
    expect(clock.sleeps.filter((s) => s >= 1000)).toEqual([2000, 2000]); // Retry-After (2 s) beats the 1 s and 2 s backoff
    script = () => ({ status: 429, headers: { "retry-after": "1" }, body: { type: "rate-limited", status: 429, detail: "Rate limit exceeded" } });
    const c2 = api.createClient({ token: "t", baseUrl: base, ...fakeTime(), random: () => 1, maxRetries: 3 });
    const f = await c2.call("GET", "/users/me");
    expect(f).toMatchObject({ ok: false, reason: "rate_limited", retryAfterSeconds: 1 });
    expect(api.explainFailure(f as never)).toMatch(/slow down/);
    expect(api.backoffMs(0, () => 1)).toBe(1000); expect(api.backoffMs(3, () => 1)).toBe(8000); expect(api.backoffMs(9, () => 1)).toBe(8000); expect(api.backoffMs(1, () => 0)).toBe(1000);
  });

  it("slows down when RateLimit-Remaining reaches zero", async () => {
    script = () => ({ status: 200, headers: { "ratelimit-remaining": "0", "ratelimit-reset": "1" }, body: { ok: 1 } });
    const clock = fakeTime();
    const c = api.createClient({ token: "t", baseUrl: base, ...clock });
    await c.call("GET", "/"); await c.call("GET", "/");
    expect(clock.sleeps).toEqual([1000]);
  });

  it("puts documented errors into plain words", async () => {
    const cases: [number, unknown, RegExp][] = [
      [403, { type: "seller-not-approved", status: 403, detail: "The seller isn't approved" }, /isn't approved/],
      [403, { type: "product-creation-disabled", status: 403 }, /creation turned off/],
      [403, { type: "inventory-writes-disabled", status: 403 }, /quantity changes turned off/],
      [403, { type: "missing-scope", status: 403, required_scopes: ["write:inventory"] }, /needs write:inventory/],
      [401, { type: "unauthenticated", status: 401 }, /didn't accept the token/],
      [422, { detail: [{ loc: ["body", "title"], msg: "Field required", type: "missing" }] }, /body\.title: Field required/],
    ];
    for (const [status, body, re] of cases) {
      script = () => ({ status, body });
      const r = await api.createClient({ token: "t", baseUrl: base, ...fakeTime() }).call("POST", "/products", { body: {} });
      expect(r.ok).toBe(false);
      expect(api.explainFailure(r as never)).toMatch(re);
    }
    expect((await api.createClient({ token: "", baseUrl: base }).call("GET", "/users/me"))).toEqual({ ok: false, reason: "not_connected" });
  });

  it("a push needs live sync and the owner's OK on the exact plan", async () => {
    const plan = { steps: [{ kind: "set_quantity" as const, label: "x", whatnotProductId: "p", whatnotVariantId: "v", remote: 3, local: 2 }], hash: "", createdAt: "" };
    plan.hash = api.planHash(plan.steps);
    hits.length = 0;
    script = () => ({ status: 200, body: { results: [{ variant_id: "v", idempotency_key: "k", status: "applied", previous_quantity: 3, new_quantity: 2, warnings: [] }] } });
    const c = api.createClient({ token: "t", baseUrl: base, ...fakeTime() });
    expect(await t.asUser(owner, (tx) => api.executePush(tx, c, plan, { confirmHash: plan.hash }))).toMatchObject({ ok: false, reason: "live_sync_off" });
    expect(await t.asUser(owner, (tx) => api.executePush(tx, c, plan, { confirmHash: "other", liveSync: true }))).toMatchObject({ ok: false, reason: "not_confirmed" });
    expect(hits.length).toBe(0);
    const ok = await t.asUser(owner, (tx) => api.executePush(tx, c, plan, { confirmHash: plan.hash, liveSync: true }));
    expect(ok).toEqual({ ok: true, data: { applied: 1, results: ["v: applied"] } });
    expect(JSON.parse(hits[0].body)).toEqual({ items: [{ variant_id: "v", quantity: 2, idempotency_key: `rs-${plan.hash}-v` }] });
  });

  it("orders pulled through the API and the same order in the report file are counted once", async () => {
    const [piece] = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "API piece", condition: "good", userId: owner }));
    script = (h) => h.url.startsWith("/orders/A-77/items")
      ? { status: 200, body: { data: [{ id: "it1", order_id: "A-77", product_id: null, variant_id: null, product_external_id: null, variant_external_id: null, purchased_item: { title: "API piece", description: null, sku: piece.item_code }, quantity: 1, unit_price: { amount: "25", currency: "USD" }, price_includes_tax: false, shipment_id: null }], next_cursor: null } }
      : { status: 200, body: { data: [{ id: "A-77", url: null, status: "pending_fulfillment", show_id: null, transaction_type: "buy_it_now", buyer: { id: "b", username: "ann", display_name: null }, amounts: { subtotal: { amount: "25", currency: "USD" }, shipping: { amount: "5", currency: "USD" }, tax: { amount: "0", currency: "USD" }, total: { amount: "30", currency: "USD" } }, created_at: "2026-12-10T12:00:00Z", updated_at: null }], next_cursor: null } };
    const c = api.createClient({ token: "t", baseUrl: base, ...fakeTime() });
    const pulled = await c.listAll("/orders");
    expect(pulled.ok).toBe(true);
    const got = await api.pullOrders(c);
    if (!got.ok) throw new Error("pull failed");
    const a = await t.asUser(owner, (tx) => wn.ingestApiOrders(tx, got.data.orders, { userId: owner }));
    expect(a).toMatchObject({ created: 1, duplicates: 0 });
    const again = await t.asUser(owner, (tx) => wn.ingestApiOrders(tx, got.data.orders, { userId: owner }));
    expect(again).toMatchObject({ created: 0, duplicates: 1 });
    const one = () => t.asUser(owner, (tx) => tx`select id, gross_cents::int, marketplace_fee_cents::int, fees_estimated from sales where external_ref = 'A-77' and status <> 'canceled'`);
    expect((await one()).length).toBe(1); expect((await one())[0].fees_estimated).toBe(true);
    // the Financial report for the same order fills in the real fees on that one sale
    const report = [REPORT_HEADER, reportRow({ transaction_type: "ORDER_EARNINGS", order_id: "A-77", sku: piece.item_code, listing_title: "API piece", quantity_sold: 1, original_item_price: "25", commission_fee: "2.00", processing_fee: "1.03", transaction_amount: "21.97", ledger_transaction_id: "AX1" })].join("\r\n");
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: report }));
    expect(p.rows[0].state).toBe("update_sale");
    await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: report, userId: owner }));
    const after = await one();
    expect(after.length).toBe(1);
    expect(after[0]).toMatchObject({ gross_cents: 2500, marketplace_fee_cents: 200, fees_estimated: false });
    // and the API pull after the file changes nothing
    expect(await t.asUser(owner, (tx) => wn.ingestApiOrders(tx, got.data.orders, { userId: owner }))).toMatchObject({ created: 0, duplicates: 1 });
    expect((await one()).length).toBe(1);
  });
});
