import { beforeAll, describe, expect, it } from "vitest";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let imp: typeof import("@/server/imports");
let core: typeof import("@/server/core");
let owner: string, assistant: string;

const csv = (rows: (string | number)[][]) => rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(",")).join("\n");

beforeAll(async () => {
  t = await testDb("imports");
  imp = await import("@/server/imports"); core = await import("@/server/core");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  await t.asUser(owner, (tx) => tx`insert into locations(code, kind) values ('A-01-01','bin'), ('A-01-02','bin')`);
});

describe("reading spreadsheets", () => {
  it("handles a byte order mark, quoted fields, blank lines and spreadsheet row numbers", () => {
    const p = imp.parseCsv('﻿Name,Notes,Cost\r\n"Dress, wrap","She said ""wow""\nsecond line","$1,234.50"\r\n\r\n,,\r\nTop,,\r\n');
    expect(p.headers).toEqual(["Name", "Notes", "Cost"]);
    expect(p.rows.map((r) => r.row)).toEqual([2, 5]);
    expect(p.rows[0].cells).toEqual({ Name: "Dress, wrap", Notes: 'She said "wow"\nsecond line', Cost: "$1,234.50" });
    expect(imp.parseMoney("$1,234.50", "Cost")).toEqual({ ok: true, cents: 123450 });
    expect(imp.parseMoney("", "Cost")).toEqual({ ok: true, cents: null });
    expect(imp.parseMoney("abc", "Cost").ok).toBe(false);
    expect(imp.parseMoney("-5", "Cost").ok).toBe(false);
  });
  it("reads dates without guessing day/month order", () => {
    expect(imp.parseDate("2026-03-04")).toEqual({ ok: true, ymd: "2026-03-04" });
    expect(imp.parseDate("3/4/2026")).toEqual({ ok: true, ymd: "2026-03-04" });          // US month first by default
    expect(imp.parseDate("3/4/26")).toEqual({ ok: true, ymd: "2026-03-04" });
    expect(imp.parseDate("3/4/2026", "dmy")).toEqual({ ok: true, ymd: "2026-04-03" });   // only when the person says so
    const r = imp.parseDate("25/3/2026");                                                // impossible month first: an error, never swapped
    expect(r.ok).toBe(false); expect(!r.ok && r.error).toMatch(/Day first/);
    expect(imp.parseDate("25/3/2026", "dmy")).toEqual({ ok: true, ymd: "2026-03-25" });
    expect(imp.parseDate("2/30/2026").ok).toBe(false);
    expect(imp.parseDate("March 4").ok).toBe(false);
    expect(imp.dateColumnCheck(["3/4/2026", "25/3/2026", "3/25/26", "2026-01-01"])).toEqual({ total: 3, ambiguous: 1, onlyMonthFirst: 1, onlyDayFirst: 1, twoDigitYears: 1 });
  });
  it("auto-detects columns from header synonyms", () => {
    const m = imp.autoMap("inventory", ["SKU", "Title", "Designer", "Colour", "Qty", "Bin", "Unit Cost", "Something else"]);
    expect(m).toMatchObject({ item_number: "SKU", name: "Title", brand: "Designer", color: "Colour", quantity: "Qty", shelf: "Bin", cost: "Unit Cost" });
    expect(imp.autoMap("inventory", ["Name", "Cost"], false).cost).toBeUndefined();
    expect(imp.autoMap("sales", ["Item Number", "Date Sold", "Sold Price", "Marketplace", "Order ID", "Shipping Cost", "Fees"]))
      .toMatchObject({ item_number: "Item Number", sold_date: "Date Sold", price: "Sold Price", where_sold: "Marketplace", order_number: "Order ID", shipping_cost: "Shipping Cost", marketplace_fee: "Fees" });
  });
});

describe("templates", () => {
  it("every downloadable template reads cleanly and every column is recognized", async () => {
    const { readFileSync } = await import("fs"); const path = await import("path");
    for (const kind of imp.IMPORT_KINDS) {
      const parsed = imp.parseCsv(readFileSync(path.resolve(__dirname, `../public/templates/${kind}-template.csv`), "utf8"));
      expect(parsed.problems, kind).toEqual([]);
      const mapping = imp.autoMap(kind, parsed.headers);
      // "kind of row" is an optional extra for files that mix sales with other things; the simple template leaves it out
      expect(Object.keys(mapping).sort(), kind).toEqual(imp.FIELDS[kind].map((f) => f.key).filter((k) => k !== "row_type").sort());
      expect(new Set(Object.values(mapping)).size, kind).toBe(parsed.headers.length);
      expect(parsed.rows.length, kind).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("inventory import", () => {
  const header = ["Product Name", "Brand", "Size", "Color", "Condition", "Shelf", "Quantity", "Cost", "Notes"];
  const rows: (string | number)[][] = [];
  for (let i = 0; i < 50; i++) rows.push([`Style ${i % 10}`, i % 2 ? "Lulus" : "Free People", ["S", "M", "L"][i % 3], i % 2 ? "Sage" : "Ivory", "NWT", i % 2 ? "A-01-01" : "a-01-02", (i % 4) + 1, i % 5 === 0 ? "" : "12.50", `row ${i}`]);
  const text = csv([header, ...rows]);
  const expected = rows.reduce((s, r) => s + Number(r[6]), 0);
  let batchId: string, codes: string[];

  it("previews without changing anything", async () => {
    const parsed = imp.parseCsv(text);
    const mapping = imp.autoMap("inventory", parsed.headers);
    const before = await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from items`)[0].n);
    const v = await t.asUser(owner, (tx) => imp.validateImport(tx, "inventory", parsed, mapping, { allowCost: true }));
    expect(v).toMatchObject({ total: 50, ready: 50, duplicates: 0, failed: 0, willCreate: `${expected} items` });
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from items`)[0].n)).toBe(before);
  });
  it("imports 50 rows with quantities into the right number of items, each with its own ID", async () => {
    const parsed = imp.parseCsv(text);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping: imp.autoMap("inventory", parsed.headers), opts: { allowCost: true }, filename: "inv.csv", sha256: imp.sha256(text), userId: owner }));
    batchId = r.batchId;
    expect(r).toMatchObject({ total: 50, imported: 50, duplicates: 0, failed: 0 });
    expect(r.created.item).toBe(expected);
    const items = await t.asUser(owner, (tx) => tx`select i.item_code, i.status, i.condition, l.code, c.cost_cents, c.cost_status, i.notes from items i join item_costs c on c.item_id = i.id left join locations l on l.id = i.location_id`);
    codes = items.map((i) => i.item_code);
    expect(items.length).toBe(expected);
    expect(new Set(codes).size).toBe(expected);
    expect(items.every((i) => i.status === "in_stock" && i.condition === "new_with_tags" && ["A-01-01", "A-01-02"].includes(i.code))).toBe(true);
    // blank cost stays unknown (null), never zero
    const blank = items.filter((i) => /^row (0|5|10|15|20|25|30|35|40|45)$/.test(i.notes));
    expect(blank.length).toBeGreaterThan(0);
    expect(blank.every((i) => i.cost_cents === null && i.cost_status === "unknown")).toBe(true);
    expect(items.filter((i) => !blank.includes(i)).every((i) => i.cost_cents === 1250 && i.cost_status === "verified")).toBe(true);
    // products and sizes are found or created once, not once per row
    const counts = await t.asUser(owner, async (tx) => (await tx`select (select count(*)::int from products) as p, (select count(*)::int from variants) as v, (select count(*)::int from import_batch_entities where batch_id = ${batchId} and entity = 'item') as e`)[0]);
    expect(counts.p).toBe(10); expect(counts.e).toBe(expected); expect(counts.v).toBeLessThanOrEqual(30);
  });
  it("importing the same file again warns and creates nothing", async () => {
    const same = await t.asUser(owner, (tx) => imp.findSameFile(tx, "inventory", imp.sha256(text)));
    expect(same.map((s) => s.id)).toEqual([batchId]);
    const parsed = imp.parseCsv(text);
    const v = await t.asUser(owner, (tx) => imp.validateImport(tx, "inventory", parsed, imp.autoMap("inventory", parsed.headers), { allowCost: true }));
    expect(v).toMatchObject({ ready: 0, duplicates: 50 });
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping: imp.autoMap("inventory", parsed.headers), opts: { allowCost: true }, sha256: imp.sha256(text), userId: owner }));
    expect(r).toMatchObject({ imported: 0, duplicates: 50, failed: 0 });
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from items`)[0].n)).toBe(expected);
  });
  it("rejects a zero cost unless 'zero means free' is ticked, and reports bad rows by row number while good rows import", async () => {
    const file = csv([["Name", "Cost", "Qty", "Shelf", "Condition"],
      ["Free scarf", "0", 1, "", ""],          // row 2: zero cost
      ["Good belt", "$4.00", 2, "", "good"],   // row 3: fine
      ["", "3", 1, "", ""],                    // row 4: no name
      ["Hat", "3", "two", "", ""],             // row 5: bad quantity
      ["Bag", "3", 1, "Z-99-99", ""],          // row 6: unknown shelf
      ["Coat", "abc", 1, "", "sparkly"]]);     // row 7: bad cost and bad condition
    const parsed = imp.parseCsv(file); const mapping = imp.autoMap("inventory", parsed.headers);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping, opts: { allowCost: true }, userId: owner }));
    expect(r).toMatchObject({ total: 6, imported: 1, failed: 5 });
    expect(r.errors.map((e) => e.row)).toEqual([2, 4, 5, 6, 7]);
    expect(r.errors[0].message).toMatch(/Zero means free/);
    expect(r.errors[3].message).toMatch(/Z-99-99/);
    expect((await t.asUser(owner, (tx) => tx`select errors from import_batches where id = ${r.batchId}`))[0].errors.length).toBe(5);
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from items i join products p on p.id = i.product_id where p.name = 'Good belt'`)[0].n)).toBe(2);
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from products where name in ('Free scarf','Hat','Bag','Coat')`)[0].n)).toBe(0);
    // now with the checkbox, and with "create missing shelves"
    const r2 = await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping, opts: { allowCost: true, zeroMeansFree: true, createShelves: true }, userId: owner }));
    expect(r2).toMatchObject({ imported: 2, duplicates: 1, failed: 3 });
    const scarf = (await t.asUser(owner, (tx) => tx`select c.cost_cents, c.cost_status from item_costs c join items i on i.id = c.item_id join products p on p.id = i.product_id where p.name = 'Free scarf'`))[0];
    expect(scarf).toEqual({ cost_cents: 0, cost_status: "verified" });
    expect((await t.asUser(owner, (tx) => tx`select 1 from locations where code = 'Z-99-99'`)).length).toBe(1);
  });
  it("honors item numbers: attaches reserved labels, claims unused numbers, never duplicates or reuses", async () => {
    const labels = await t.asUser(owner, (tx) => core.reserveLabels(tx, 2, owner));
    const last = Number((await t.asUser(owner, (tx) => tx`select app.item_seq_last() as n`))[0].n);
    const inUse = codes[0], free = `ITM-${String(last + 40).padStart(6, "0")}`;
    const file = csv([["Item Number", "Name", "Qty"],
      [labels[0].item_code, "Labeled skirt", 1],   // row 2: reserved label
      [inUse, "Clash", 1],                         // row 3: already a real item
      [free, "Hand numbered", 1],                  // row 4: unused number above the counter
      [free, "Twice", 1],                          // row 5: same number again in the file
      [labels[1].item_code, "Two of them", 2],     // row 6: a numbered row can't have quantity 2
      ["ITM-99999999", "Typo", 1]]);               // row 7: far beyond the newest number
    const parsed = imp.parseCsv(file);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping: imp.autoMap("inventory", parsed.headers), userId: owner }));
    expect(r).toMatchObject({ imported: 2, failed: 4 });
    expect(r.errors.map((e) => e.row)).toEqual([3, 5, 6, 7]);
    expect(r.errors[0].message).toMatch(/already in use/);
    const got = await t.asUser(owner, (tx) => tx`select i.item_code, i.status, p.name from items i join products p on p.id = i.product_id where i.item_code in ${tx([labels[0].item_code, free])} order by i.item_seq`);
    expect(got).toEqual([{ item_code: labels[0].item_code, status: "in_stock", name: "Labeled skirt" }, { item_code: free, status: "in_stock", name: "Hand numbered" }]);
    // the counter moved past the claimed number, so the app can never hand it out again
    const next = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "next" }));
    expect(next[0].item_seq).toBe(last + 41);
    const dup = (await t.asUser(owner, (tx) => tx`select count(*)::int as n, count(distinct item_code)::int as d from items`))[0];
    expect(dup.n).toBe(dup.d);
  });
  it("lets an inventory assistant import, without costs", async () => {
    const file = csv([["Name", "Brand", "Cost", "Qty"], ["Assistant tee", "Madewell", "9.99", 3]]);
    const parsed = imp.parseCsv(file); const mapping = imp.autoMap("inventory", parsed.headers);
    expect(mapping.cost).toBe("Cost");
    const v = await t.asUser(assistant, (tx) => imp.validateImport(tx, "inventory", parsed, mapping, { allowCost: false }));
    expect(v.notes.join(" ")).toMatch(/cost column was left out/);
    const r = await t.asUser(assistant, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping, opts: { allowCost: false }, userId: assistant }));
    expect(r).toMatchObject({ imported: 1, failed: 0 }); expect(r.created.item).toBe(3);
    const costs = await t.asUser(owner, (tx) => tx`select c.cost_cents from item_costs c join items i on i.id = c.item_id join products p on p.id = i.product_id where p.name = 'Assistant tee'`);
    expect(costs.length).toBe(3); expect(costs.every((c) => c.cost_cents === null)).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select mapping from import_batches where id = ${r.batchId}`))[0].mapping.columns.cost).toBeUndefined();
    // the assistant sees inventory imports only, and still can't run a purchases import or roll back
    expect((await t.asUser(assistant, (tx) => imp.importHistory(tx))).every((b) => b.kind === "inventory")).toBe(true);
    const pur = imp.parseCsv(csv([["Supplier", "Merchandise"], ["X", "5"]]));
    await expect(t.asUser(assistant, (tx) => imp.commitImport(tx, "purchases", { parsed: pur, mapping: imp.autoMap("purchases", pur.headers), userId: assistant }))).rejects.toThrow();
    await expect(t.asUser(assistant, (tx) => imp.rollbackImport(tx, r.batchId))).rejects.toThrow(/owner or a partner/);
  });
  it("rolls back: items are marked removed, numbers are never reused, and the file can be imported again", async () => {
    const before = Number((await t.asUser(owner, (tx) => tx`select app.item_seq_last() as n`))[0].n);
    // one item got a photo since the import, so nothing is rolled back and the blocker is named
    const first = await t.asUser(owner, async (tx) => (await tx`select id, item_code from items where item_code = ${codes[0]}`)[0]);
    await t.asUser(owner, (tx) => tx`insert into photos(item_id, storage_path) values (${first.id}, 'photos/x/1.jpg')`);
    const blocked = await t.asUser(owner, (tx) => imp.rollbackImport(tx, batchId));
    expect(blocked).toEqual({ done: false, blockers: [{ what: first.item_code, why: "it has 1 photo" }] });
    expect((await t.asUser(owner, (tx) => tx`select status from import_batches where id = ${batchId}`))[0].status).toBe("committed");
    await t.asService((tx) => tx`delete from photos where item_id = ${first.id}`);
    const done = await t.asUser(owner, (tx) => imp.rollbackImport(tx, batchId));
    expect(done.done).toBe(true);
    const after = await t.asUser(owner, (tx) => tx`select status, location_id from items where item_code in ${tx(codes)}`);
    expect(after.length).toBe(expected);                                   // still there: items are never deleted
    expect(after.every((i) => i.status === "removed" && i.location_id === null)).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select status from import_batches where id = ${batchId}`))[0].status).toBe("rolled_back");
    expect((await t.asUser(owner, (tx) => tx`select 1 from import_keys where batch_id = ${batchId}`)).length).toBe(0);
    await expect(t.asUser(owner, (tx) => imp.rollbackImport(tx, batchId))).rejects.toThrow(/already rolled back/);
    // importing the file again now works and every new item gets a brand new number
    const parsed = imp.parseCsv(text);
    const again = await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping: imp.autoMap("inventory", parsed.headers), opts: { allowCost: true }, userId: owner }));
    expect(again).toMatchObject({ imported: 50, duplicates: 0 });
    const fresh = await t.asUser(owner, (tx) => tx`select item_seq, item_code from items i join import_batch_entities e on e.entity_id = i.id and e.entity = 'item' where e.batch_id = ${again.batchId}`);
    expect(fresh.length).toBe(expected);
    expect(fresh.every((f) => Number(f.item_seq) > before && !codes.includes(f.item_code))).toBe(true);
  });
});

describe("purchase import", () => {
  const text = csv([["Supplier", "Date", "Merchandise", "Shipping", "Tax", "Discounts", "Quantity", "Payment Method", "Notes", "Order Number"],
    ["Via Trading", "3/4/2026", "$1,500.00", "45.67", "90", "20", 100, "Visa", "spring pallet", "VT-1001"],
    ["via trading", "2026-03-10", "", "", "", "", 40, "", "cost not known yet", "VT-1002"],
    ["Estate sale", "25/3/2026", "80", "", "", "", "", "Cash", "", ""],
    ["Estate sale", "3/26/2026", "0", "", "", "", "", "Cash", "", "ES-2"]]);
  let batchId: string;
  it("imports purchases, keeps blank merchandise as unknown, and reports bad dates and unconfirmed zeros", async () => {
    const parsed = imp.parseCsv(text);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "purchases", { parsed, mapping: imp.autoMap("purchases", parsed.headers), sha256: imp.sha256(text), userId: owner }));
    batchId = r.batchId;
    expect(r).toMatchObject({ total: 4, imported: 2, failed: 2 });
    expect(r.errors.map((e) => e.row)).toEqual([4, 5]);
    expect(r.errors[0].message).toMatch(/Day first/); expect(r.errors[1].message).toMatch(/Zero means free/);
    const lots = await t.asUser(owner, (tx) => tx`select to_char(l.purchase_date,'YYYY-MM-DD') as d, l.merchandise_cents, l.total_landed_cents, l.cost_basis, l.qty_purchased, l.notes, s.name from purchase_lots l join suppliers s on s.id = l.supplier_id order by l.lot_seq`);
    expect(lots).toEqual([
      { d: "2026-03-04", merchandise_cents: 150000, total_landed_cents: 150000 + 4567 + 9000 - 2000, cost_basis: "verified", qty_purchased: 100, notes: "spring pallet\nOrder number: VT-1001", name: "Via Trading" },
      { d: "2026-03-10", merchandise_cents: null, total_landed_cents: null, cost_basis: "unknown", qty_purchased: 40, notes: "cost not known yet\nOrder number: VT-1002", name: "Via Trading" }]);
  });
  it("is idempotent by order number and rolls back empty purchases only", async () => {
    const parsed = imp.parseCsv(text);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "purchases", { parsed, mapping: imp.autoMap("purchases", parsed.headers), userId: owner }));
    expect(r).toMatchObject({ imported: 0, duplicates: 2, failed: 2 });
    const lot = (await t.asUser(owner, (tx) => tx`select id, lot_code from purchase_lots order by lot_seq limit 1`))[0];
    const item = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, lotId: lot.id, quickName: "from pallet" }));
    expect(await t.asUser(owner, (tx) => imp.rollbackImport(tx, batchId))).toEqual({ done: false, blockers: [{ what: lot.lot_code, why: "1 item is attached to it" }] });
    await t.asUser(owner, (tx) => tx`update items set lot_id = null where id = ${item[0].id}`);
    expect((await t.asUser(owner, (tx) => imp.rollbackImport(tx, batchId))).done).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select 1 from purchase_lots`)).length).toBe(0);
  });
});

describe("sales import", () => {
  let codes: string[], batchId: string, text: string;
  it("records sales through core.recordSale and reports unknown and double-sold items as row errors", async () => {
    const items = await t.asUser(owner, async (tx) => {
      const made = await core.createItems(tx, { count: 4, quickName: "vintage tee" });
      await core.setItemCost(tx, made[0].id, 500, "verified", owner);
      return made;
    });
    codes = items.map((i) => i.item_code);
    text = csv([["Item Number", "Sold Date", "Price", "Discount", "Shipping Charged", "Marketplace Fee", "Processing Fee", "Shipping Cost", "Where Sold", "Order Number", "Buyer"],
      [codes[0], "3/4/2026", "$40.00", "2", "5", "3.20", "1.61", "4.50", "ebay", "EB-1", "sam"],      // row 2: fine
      [codes[1], "2026-03-05", "25", "", "", "", "", "", "Vinted", "V-9", "ana"],                    // row 3: historical Vinted, matched by name
      ["ITM-777777", "3/5/2026", "10", "", "", "", "", "", "ebay", "EB-2", ""],                      // row 4: unknown item
      [codes[0], "3/6/2026", "45", "", "", "", "", "", "ebay", "EB-3", ""],                          // row 5: same item again = double sell
      [codes[2], "3/6/2026", "", "", "", "", "", "", "ebay", "EB-4", ""],                            // row 6: no price
      [codes[3], "3/6/2026", "30", "", "", "", "", "", "Etsy", "ET-1", ""]]);                        // row 7: not a place she sells
    const parsed = imp.parseCsv(text); const mapping = imp.autoMap("sales", parsed.headers);
    const v = await t.asUser(owner, (tx) => imp.validateImport(tx, "sales", parsed, mapping, {}));
    expect(v).toMatchObject({ total: 6, ready: 2, failed: 4 });
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping, sha256: imp.sha256(text), userId: owner }));
    batchId = r.batchId;
    expect(r).toMatchObject({ total: 6, imported: 2, duplicates: 0, failed: 4 });
    expect(r.errors.map((e) => e.row)).toEqual([4, 5, 6, 7]);
    expect(r.errors[0].message).toMatch(/isn't in the system/); expect(r.errors[1].message).toMatch(/once/); expect(r.errors[3].message).toMatch(/Etsy/);
    const p = (await t.asUser(owner, (tx) => tx`select p.*, c.key, o.external_order_id, o.buyer, s.external_ref, s.fees_estimated, to_char(s.sold_at at time zone 'UTC', 'YYYY-MM-DD') as d
      from v_sale_profit p join sales s on s.id = p.sale_id join channels c on c.id = s.channel_id join orders o on o.id = s.order_id join items i on i.id = s.item_id where i.item_code = ${codes[0]}`))[0];
    expect(p).toMatchObject({ key: "ebay", external_order_id: "EB-1", buyer: "sam", external_ref: "EB-1", fees_estimated: false, d: "2026-03-04" });
    expect(Number(p.profit_cents)).toBe(4000 - 200 + 500 - 320 - 161 - 450 - 500);
    expect((await t.asUser(owner, (tx) => tx`select status from items where item_code in ${tx(codes)} order by item_seq`)).map((i) => i.status)).toEqual(["sold", "sold", "in_stock", "in_stock"]);
  });
  it("a row for an item that was sold before the import is an error, not a crash", async () => {
    const file = csv([["Item Number", "Sold Date", "Price", "Order Number"], [codes[1], "3/9/2026", "20", "D-1"]]);
    const parsed = imp.parseCsv(file); const direct = (await t.asUser(owner, (tx) => tx`select id from channels where key = 'direct'`))[0].id;
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: imp.autoMap("sales", parsed.headers), opts: { defaultChannelId: direct }, userId: owner }));
    expect(r).toMatchObject({ imported: 0, failed: 1 }); expect(r.errors[0]).toMatchObject({ row: 2 }); expect(r.errors[0].message).toMatch(/already sold/);
  });
  it("is idempotent: the same file again adds no sales", async () => {
    const parsed = imp.parseCsv(text);
    const n = async () => (await t.asUser(owner, (tx) => tx`select count(*)::int as n from sales`))[0].n;
    const before = await n();
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: imp.autoMap("sales", parsed.headers), userId: owner }));
    expect(r).toMatchObject({ imported: 0, duplicates: 2 });
    expect(await n()).toBe(before);
  });
  it("rolls back: sales canceled, items back in stock, empty orders removed, and a refunded sale blocks it", async () => {
    const sale = (await t.asUser(owner, (tx) => tx`select s.id from sales s join items i on i.id = s.item_id where i.item_code = ${codes[1]}`))[0].id;
    const blocked = await t.asUser(owner, async (tx) => { await core.recordRefund(tx, { saleId: sale, amountCents: 100 }); return imp.rollbackImport(tx, batchId); });
    // wave 2: blockers now name the spreadsheet row and say what to do instead
    expect(blocked).toMatchObject({ done: false, blockers: [{ what: `Row 3: ${codes[1]}` }] });
    expect((blocked as { blockers: { why: string }[] }).blockers[0].why).toMatch(/refund recorded/);
    await t.asService((tx) => tx`delete from refunds where sale_id = ${sale}`);
    await t.asService((tx) => tx`update sales set status = 'completed' where id = ${sale}`);
    const done = await t.asUser(owner, (tx) => imp.rollbackImport(tx, batchId));
    expect(done.done).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select status, sold_at from items where item_code in ${tx(codes.slice(0, 2))}`)).every((i) => i.status === "in_stock" && i.sold_at === null)).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select status from sales where id in (select entity_id from import_batch_entities where batch_id = ${batchId} and entity = 'sale')`)).every((s) => s.status === "canceled")).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select 1 from orders where external_order_id in ('EB-1','V-9')`)).length).toBe(0);
    expect((await t.asUser(owner, (tx) => tx`select 1 from v_sale_profit`)).length).toBe(0);
    // and the file can be imported again
    const parsed = imp.parseCsv(text);
    const again = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: imp.autoMap("sales", parsed.headers), opts: { alreadyShipped: true }, userId: owner }));
    expect(again).toMatchObject({ imported: 2, duplicates: 0 });
    expect((await t.asUser(owner, (tx) => tx`select i.status as item, o.status as ord from sales s join items i on i.id = s.item_id join orders o on o.id = s.order_id where s.status = 'completed'`)).every((x) => x.item === "shipped" && x.ord === "shipped")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Wave 2: accurate rollback, review queue, look-alike rows, large files, the item-number race
// ---------------------------------------------------------------------------------------------------------------------

/** Everything a sales import may touch, as plain comparable rows. "updated_at" is left out: touching a row changes it by design. */
async function snapshot(itemIds: string[]) {
  return t.asService(async (tx) => {
    const strip = (rows: Record<string, unknown>[]) => rows.map((r) => { const { updated_at: _u, ...rest } = r; void _u; return rest; });
    const listingIds = (await tx`select distinct l.id from listings l where l.item_id = any(${itemIds}::uuid[]) or l.id in (select listing_id from listing_items where item_id = any(${itemIds}::uuid[]))`).map((l) => l.id);
    return {
      items: strip(await tx`select * from items where id = any(${itemIds}::uuid[]) order by item_seq`),
      listings: strip(await tx`select * from listings where id = any(${listingIds}::uuid[]) order by id`),
      listing_items: await tx`select * from listing_items where listing_id = any(${listingIds}::uuid[]) order by listing_id, item_id`,
      orders: strip(await tx`select * from orders order by id`),
      tasks: await tx`select * from tasks order by id`,
      notifications: await tx`select * from notifications order by id`,
      live_sales: await tx`select * from sales where status <> 'canceled' order by id`,
      open_exceptions: (await tx`select count(*)::int as n from finance_exceptions where status = 'open'`)[0].n,
    };
  });
}
/** Table by table, the rows that differ between two snapshots (empty when they are equivalent). */
function snapshotDiff(a: Awaited<ReturnType<typeof snapshot>>, b: Awaited<ReturnType<typeof snapshot>>): string[] {
  const out: string[] = [];
  for (const k of Object.keys(a) as (keyof typeof a)[]) {
    const x = JSON.stringify(a[k]), y = JSON.stringify(b[k]);
    if (x === y) continue;
    const ax = a[k] as unknown as Record<string, unknown>[], bx = b[k] as unknown as Record<string, unknown>[];
    if (!Array.isArray(ax)) { out.push(`${k}: ${x} -> ${y}`); continue; }
    if (ax.length !== bx.length) out.push(`${k}: ${ax.length} rows before, ${bx.length} after`);
    ax.forEach((row, i) => { for (const f of Object.keys(row)) if (JSON.stringify(row[f]) !== JSON.stringify(bx[i]?.[f])) out.push(`${k}[${i}].${f}: ${JSON.stringify(row[f])} -> ${JSON.stringify(bx[i]?.[f])}`); });
  }
  return out;
}

describe("sales import rollback puts listings, orders and to-dos back exactly", () => {
  let ch: Record<string, string>, items: { id: string; item_code: string }[], multi: string, file: string;
  it("with single listings, a multi-item listing, take-down and lower-the-quantity to-dos: after rollback nothing differs", async () => {
    ch = Object.fromEntries((await t.asUser(owner, (tx) => tx`select key, id from channels`)).map((c) => [c.key, c.id]));
    items = await t.asUser(owner, async (tx) => {
      const p = (await tx`insert into products(name, brand) values ('Rollback dress', 'Lulus') returning id`)[0].id;
      const made = await core.createItems(tx, { count: 6, productId: p, userId: owner });
      // item 0: active on eBay AND active on Poshmark, sells on eBay -> Poshmark needs a take-down to-do
      await tx`insert into listings(item_id, channel_id, status, title, price_cents) values (${made[0].id}, ${ch.ebay}, 'active', 'on ebay', 4000), (${made[0].id}, ${ch.poshmark}, 'active', 'on posh', 4200)`;
      await tx`update items set status = 'listed', listed_at = now() where id = ${made[0].id}`;
      // item 1: a ready draft for eBay and a channel-neutral draft, sells on Whatnot -> both drafts get ended
      await tx`insert into listings(item_id, channel_id, status, title) values (${made[1].id}, ${ch.ebay}, 'ready', 'ready for ebay'), (${made[1].id}, null, 'draft', 'neutral draft')`;
      // items 2,3,4: one quantity listing on Poshmark covering three identical units; two sell on eBay -> lower quantity twice
      const ml = (await tx`insert into listings(product_id, channel_id, status, title, quantity, price_cents) values (${p}, ${ch.poshmark}, 'active', 'three of them', 3, 3000) returning id`)[0].id as string;
      for (const it of made.slice(2, 5)) await tx`insert into listing_items(listing_id, item_id) values (${ml}, ${it.id})`;
      await tx`update items set status = 'listed', listed_at = now() where id = any(${made.slice(2, 5).map((i) => i.id)}::uuid[])`;
      // item 5: on a shelf being processed (a status the import must hand back)
      await tx`update items set status = 'processing' where id = ${made[5].id}`;
      // an order that already exists and that the import adds a sale to
      await tx`insert into orders(channel_id, external_order_id, buyer, status) values (${ch.ebay}, 'EB-EXISTING', 'pat', 'awaiting_fulfillment')`;
      multi = ml;
      return made;
    });
    const before = await snapshot(items.map((i) => i.id));
    file = csv([["Item Number", "Sold Date", "Price", "Where Sold", "Order Number", "Buyer"],
      [items[0].item_code, "2026-04-01", "40", "ebay", "EB-EXISTING", "pat"],
      [items[1].item_code, "2026-04-01", "22", "whatnot", "WN-R1", "lee"],
      [items[2].item_code, "2026-04-02", "30", "ebay", "EB-R2", "kim"],
      [items[3].item_code, "2026-04-02", "30", "ebay", "EB-R2", "kim"],   // same order as the row above
      [items[5].item_code, "2026-04-03", "18", "ebay", "EB-R3", "jo"]]);
    const parsed = imp.parseCsv(file);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: imp.autoMap("sales", parsed.headers), userId: owner }));
    expect(r).toMatchObject({ imported: 5, failed: 0 });
    // the import really did change the surroundings (otherwise this test would prove nothing)
    const mid = await t.asService(async (tx) => ({
      posh: (await tx`select status from listings where item_id = ${items[0].id} and channel_id = ${ch.poshmark}`)[0].status,
      ebay: (await tx`select status from listings where item_id = ${items[0].id} and channel_id = ${ch.ebay}`)[0].status,
      drafts: (await tx`select status from listings where item_id = ${items[1].id} order by title`).map((l) => l.status),
      kinds: (await tx`select kind, count(*)::int as n from tasks where status = 'open' and item_id = any(${items.map((i) => i.id)}::uuid[]) group by kind order by kind`).map((k) => `${k.kind}:${k.n}`),
      existing: (await tx`select status from orders where external_order_id = 'EB-EXISTING'`)[0].status,
    }));
    expect(mid).toEqual({ posh: "delist_needed", ebay: "sold", drafts: ["ended", "ended"], kinds: ["delist:1", "update_quantity:2"], existing: "awaiting_fulfillment" });
    expect(snapshotDiff(before, await snapshot(items.map((i) => i.id))).length).toBeGreaterThan(5);

    const done = await t.asUser(owner, (tx) => imp.rollbackImport(tx, r.batchId));
    expect(done.done).toBe(true);
    const after = await snapshot(items.map((i) => i.id));
    expect(snapshotDiff(before, after)).toEqual([]);
    expect((done as { summary: string }).summary).toMatch(/5 sales canceled/);
    // and the quantity listing is still active with its three units
    expect((await t.asService((tx) => tx`select status, quantity from listings where id = ${multi}`))[0]).toEqual({ status: "active", quantity: 3 });
  });

  it("when the last unit of a multi-item listing sold, rollback takes the listing off 'take down' again", async () => {
    const before = await snapshot(items.map((i) => i.id));
    const text = csv([["Item Number", "Sold Date", "Price", "Where Sold", "Order Number"],
      [items[2].item_code, "2026-04-05", "30", "ebay", "L-1"], [items[3].item_code, "2026-04-05", "30", "ebay", "L-2"], [items[4].item_code, "2026-04-05", "30", "ebay", "L-3"]]);
    const parsed = imp.parseCsv(text);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: imp.autoMap("sales", parsed.headers), userId: owner }));
    expect(r.imported).toBe(3);
    expect((await t.asService((tx) => tx`select status from listings where id = ${multi}`))[0].status).toBe("delist_needed");
    expect((await t.asUser(owner, (tx) => imp.rollbackImport(tx, r.batchId))).done).toBe(true);
    expect(snapshotDiff(before, await snapshot(items.map((i) => i.id)))).toEqual([]);
  });

  it("blocks with a reason per row when a sale has shipped, has a refund, or the item sold again; nothing changes", async () => {
    const text = csv([["Item Number", "Sold Date", "Price", "Where Sold", "Order Number"],
      [items[1].item_code, "2026-04-08", "20", "ebay", "B-1"], [items[2].item_code, "2026-04-08", "21", "ebay", "B-2"], [items[5].item_code, "2026-04-08", "22", "ebay", "B-3"]]);
    const parsed = imp.parseCsv(text);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: imp.autoMap("sales", parsed.headers), userId: owner }));
    const sale = async (code: string) => (await t.asService((tx) => tx`select s.id, s.order_id from sales s join items i on i.id = s.item_id where i.item_code = ${code} and s.status <> 'canceled'`))[0];
    const s1 = await sale(items[1].item_code), s2 = await sale(items[2].item_code), s3 = await sale(items[5].item_code);
    await t.asUser(owner, async (tx) => {
      await tx`update orders set status = 'shipped', shipped_at = now() where id = ${s1.order_id}`;           // row 2 shipped
      await tx`update items set status = 'shipped' where id = ${items[1].id}`;
      await core.recordRefund(tx, { saleId: s2.id, amountCents: 500 });                                       // row 3 part refunded
    });
    // row 4: refunded in full, put back on the shelf, and then sold again to someone else
    await t.asUser(owner, async (tx) => {
      await core.recordRefund(tx, { saleId: s3.id, amountCents: 2200, itemReturned: true, restock: true });
      await core.recordSale(tx, { itemId: items[5].id, channelId: ch.direct, grossCents: 1900, noOrder: true });
    });
    const state = await snapshot(items.map((i) => i.id));
    const res = await t.asUser(owner, (tx) => imp.rollbackImport(tx, r.batchId));
    expect(res.done).toBe(false);
    const b = (res as { blockers: { what: string; why: string }[] }).blockers;
    expect(b.map((x) => x.what)).toEqual([`Row 2: ${items[1].item_code}`, `Row 3: ${items[2].item_code}`, `Row 4: ${items[5].item_code}`]);
    expect(b[0].why).toMatch(/order \(B-1\) has shipped since the import/); expect(b[1].why).toMatch(/refund recorded/); expect(b[2].why).toMatch(/sold again/);
    expect(snapshotDiff(state, await snapshot(items.map((i) => i.id)))).toEqual([]);                          // all or nothing
    expect((await t.asUser(owner, (tx) => tx`select status from import_batches where id = ${r.batchId}`))[0].status).toBe("committed");
  });

  it("a take-down she already did on the marketplace stays down, and the summary says so", async () => {
    const one = await t.asUser(owner, async (tx) => {
      const made = await core.createItems(tx, { count: 1, quickName: "kept down" });
      await tx`insert into listings(item_id, channel_id, status, title) values (${made[0].id}, ${ch.poshmark}, 'active', 'posh')`;
      return made[0];
    });
    const parsed = imp.parseCsv(csv([["Item Number", "Sold Date", "Price", "Where Sold", "Order Number"], [one.item_code, "2026-04-09", "15", "ebay", "K-1"]]));
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: imp.autoMap("sales", parsed.headers), userId: owner }));
    await t.asUser(owner, async (tx) => {                                                                        // she removed it on Poshmark and ticked the to-do
      await tx`update tasks set status = 'done', done_at = now() where item_id = ${one.id} and kind = 'delist'`;
      await tx`update listings set status = 'ended' where item_id = ${one.id}`;
    });
    const res = await t.asUser(owner, (tx) => imp.rollbackImport(tx, r.batchId));
    expect(res.done).toBe(true); expect((res as { summary: string }).summary).toMatch(/already taken down on the marketplace and stays down/);
    expect((await t.asService((tx) => tx`select l.status as listing, i.status as item from listings l join items i on i.id = l.item_id where i.id = ${one.id}`))[0]).toEqual({ listing: "ended", item: "in_stock" });
  });
});

describe("inventory import rollback and blank labels", () => {
  it("returns an untouched blank label to the label pool, and retires one that was printed or counted since", async () => {
    const labels = await t.asUser(owner, (tx) => core.reserveLabels(tx, 3, owner));
    const before = await t.asService((tx) => tx`select i.id, i.status, i.product_id, i.location_id, i.received_at, c.cost_cents, c.cost_status from items i join item_costs c on c.item_id = i.id where i.id = any(${labels.map((l) => l.id)}::uuid[]) order by i.item_seq`);
    const parsed = imp.parseCsv(csv([["Item Number", "Name", "Shelf", "Cost"], [labels[0].item_code, "Pool skirt", "A-01-01", "5"], [labels[1].item_code, "Printed skirt", "A-01-01", "5"], [labels[2].item_code, "Counted skirt", "A-01-02", "5"]]));
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping: imp.autoMap("inventory", parsed.headers), opts: { allowCost: true }, userId: owner }));
    expect(r.imported).toBe(3);
    await t.asService(async (tx) => {
      await tx`update items set label_printed_at = now() + interval '1 minute' where id = ${labels[1].id}`;   // printed again after the import
      await tx`update items set last_audited_at = now() + interval '1 minute' where id = ${labels[2].id}`;    // counted in a shelf check after the import
    });
    const done = await t.asUser(owner, (tx) => imp.rollbackImport(tx, r.batchId));
    expect(done.done).toBe(true);
    expect((done as { summary: string }).summary).toMatch(/2 items marked removed.*1 blank label is back in the label pool/);
    const after = await t.asService((tx) => tx`select i.id, i.status, i.product_id, i.location_id, i.received_at, c.cost_cents, c.cost_status from items i join item_costs c on c.item_id = i.id where i.id = any(${labels.map((l) => l.id)}::uuid[]) order by i.item_seq`);
    expect(after[0]).toEqual(before[0]);                                                                       // exactly as it was: a blank label again
    expect(after[1].status).toBe("removed"); expect(after[2].status).toBe("removed");
    // and the returned label can be attached again, by a new import or a scan
    const again = imp.parseCsv(csv([["Item Number", "Name"], [labels[0].item_code, "Second try"]]));
    expect((await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed: again, mapping: imp.autoMap("inventory", again.headers), userId: owner }))).imported).toBe(1);
  });
});

describe("rows a money import can't record go to Needs review, never dropped", () => {
  it("sales: refunds, tips, unmatched items and unreadable rows are listed in the preview and queued on import, once", async () => {
    const it0 = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "review tee" }));
    const text = csv([["Type", "Item Number", "Sold Date", "Price", "Where Sold", "Order Number"],
      ["Sale", it0[0].item_code, "2026-05-01", "30", "ebay", "RV-1"],        // row 2: fine
      ["Refund", it0[0].item_code, "2026-05-03", "30", "ebay", "RV-1"],      // row 3: a refund row
      ["Tip", "", "2026-05-03", "2.00", "ebay", "RV-1"],                     // row 4: a tip
      ["Sale", "ITM-888888", "2026-05-04", "12", "ebay", "RV-2"],            // row 5: no such item
      ["Sale", it0[0].item_code, "2026-05-05", "-9.00", "ebay", "RV-3"],     // row 6: negative amount (and the item repeats)
      ["", "ITM-888889", "not a date", "x", "ebay", ""]]);                   // row 7: unreadable
    const parsed = imp.parseCsv(text); const mapping = imp.autoMap("sales", parsed.headers);
    expect(mapping.row_type).toBe("Type");
    const v = await t.asUser(owner, (tx) => imp.validateImport(tx, "sales", parsed, mapping, {}));
    expect(v).toMatchObject({ total: 6, ready: 1, failed: 5, review: 5 });
    expect(v.preview.filter((p) => p.status === "review").map((p) => p.row)).toEqual([3, 4, 5, 6, 7]);
    expect(v.preview[1].message).toMatch(/"Refund", not a sale.*Needs review/);
    const open = async () => t.asService((tx) => tx`select kind, source, amount_cents, external_ref, summary, raw from finance_exceptions where source = 'sales_import' and status = 'open' and raw ->> 'file' like 'mixed%' order by (raw ->> 'row')::int`);
    expect((await open()).length).toBe(0);                                                                      // the preview queued nothing
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping, filename: "mixed.csv", sha256: imp.sha256(text), userId: owner }));
    expect(r).toMatchObject({ imported: 1, failed: 5, review: 5 });
    expect(r.errors.every((e) => e.needs_review && e.exception_id)).toBe(true);
    const q = await open();
    expect(q.map((x) => x.kind)).toEqual(["not_a_sale:refund", "not_a_sale:tip", "unmatched_item", "negative_amount", "unmatched_item"]);
    expect(q[0]).toMatchObject({ amount_cents: 3000, external_ref: "RV-1" }); expect(q[1].amount_cents).toBe(200);
    expect(q[0].summary).toMatch(/Sales import, row 3 of mixed.csv/); expect(q[0].raw.cells.Type).toBe("Refund");
    expect(q[3].amount_cents).toBe(-900);                                                                       // the amount is kept as written, sign and all
    // the same rows again (a re-export under another name) do not queue twice
    const r2 = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping, filename: "mixed (1).csv", userId: owner }));
    expect(r2).toMatchObject({ imported: 0, duplicates: 1, failed: 5 });
    expect((await open()).length).toBe(5);
    // rolling the first import back closes what it had queued (a person's own resolutions are left alone)
    await t.asUser(owner, (tx) => imp.rollbackImport(tx, r.batchId));
    expect((await open()).length).toBe(0);
  });
  it("purchases: a credit (negative amount) or unreadable row is queued too", async () => {
    const parsed = imp.parseCsv(csv([["Supplier", "Date", "Merchandise", "Order Number"], ["Bella", "2026-05-01", "100", "P-1"], ["Bella", "2026-05-02", "-25.00", "P-CREDIT"], ["Bella", "sometime", "40", "P-3"]]));
    const v = await t.asUser(owner, (tx) => imp.validateImport(tx, "purchases", parsed, imp.autoMap("purchases", parsed.headers), {}));
    expect(v).toMatchObject({ ready: 1, failed: 2, review: 2 });
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "purchases", { parsed, mapping: imp.autoMap("purchases", parsed.headers), userId: owner }));
    expect(r).toMatchObject({ imported: 1, failed: 2, review: 2 });
    const q = await t.asService((tx) => tx`select kind, amount_cents, external_ref from finance_exceptions where source = 'purchases_import' and external_ref in ('P-3', 'P-CREDIT') order by external_ref`);
    expect(q).toEqual([{ kind: "unreadable_row", amount_cents: 4000, external_ref: "P-3" }, { kind: "credit_or_refund", amount_cents: -2500, external_ref: "P-CREDIT" }]);
  });
  it("if the review list is not available, the row is kept with the import, flagged needs_review", async () => {
    const parsed = imp.parseCsv(csv([["Supplier", "Date", "Merchandise", "Order Number"], ["Bella", "2026-05-09", "-1.00", "P-FALLBACK"]]));
    // the accountant may read money imports' results but may not write to the review list: the insert is refused, the row must survive
    const r = await t.asService(async (tx) => {
      await tx`alter table finance_exceptions rename to finance_exceptions_hidden`;
      try { return await imp.commitImport(tx, "purchases", { parsed, mapping: imp.autoMap("purchases", parsed.headers), userId: owner }); }
      finally { await tx`alter table finance_exceptions_hidden rename to finance_exceptions`; }
    });
    expect(r.errors).toEqual([expect.objectContaining({ row: 2, needs_review: true, kind: "credit_or_refund", exception_id: null })]);
    expect((await t.asService((tx) => tx`select errors from import_batches where id = ${r.batchId}`))[0].errors[0].needs_review).toBe(true);
    expect(imp.errorsCsv(r.errors)).toMatch(/Needs review \(kept with this import\)/);
  });
});

describe("rows that look like ones already recorded", () => {
  it("purchases without an order number: a re-export with different notes is flagged, and needs a choice per row or for all", async () => {
    const first = imp.parseCsv(csv([["Supplier", "Date", "Merchandise", "Notes"], ["Thrift Barn", "2026-06-01", "55.00", "bag sale"], ["Thrift Barn", "2026-06-02", "20.00", ""]]));
    const m = imp.autoMap("purchases", first.headers);
    expect((await t.asUser(owner, (tx) => imp.commitImport(tx, "purchases", { parsed: first, mapping: m, userId: owner }))).imported).toBe(2);
    const n = async () => (await t.asService((tx) => tx`select count(*)::int as n from purchase_lots l join suppliers s on s.id = l.supplier_id where s.name = 'Thrift Barn'`))[0].n;
    // the same two purchases exported again: other file name, a notes column that changed, plus one new purchase
    const second = imp.parseCsv(csv([["Supplier", "Date", "Merchandise", "Notes"], ["thrift barn", "6/1/2026", "$55", "bag sale (June)"], ["Thrift Barn", "2026-06-02", "20", "second trip"], ["Thrift Barn", "2026-06-03", "31", "new"]]));
    const v = await t.asUser(owner, (tx) => imp.validateImport(tx, "purchases", second, m, {}));
    expect(v).toMatchObject({ total: 3, ready: 1, duplicates: 0 });
    expect(v.probable.map((p) => [p.row, p.choice])).toEqual([[2, null], [3, null]]);
    expect(v.probable[0].match).toMatch(/LOT-\d+: same supplier, date and merchandise amount/);
    expect(v.preview.filter((p) => p.status === "probable").length).toBe(2);
    await expect(t.asUser(owner, (tx) => imp.commitImport(tx, "purchases", { parsed: second, mapping: m, userId: owner }))).rejects.toThrow(/2 rows look like records you already have/);
    expect(await n()).toBe(2);                                                                                  // refused before anything was written
    // a choice per row: skip one, import the other anyway
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "purchases", { parsed: second, mapping: m, opts: { probable: { rows: { "2": "skip", "3": "import" } } }, userId: owner }));
    expect(r).toMatchObject({ imported: 2, duplicates: 1, failed: 0 });
    expect(await n()).toBe(4);
    // the skipped row is remembered: the same file again asks nothing and adds nothing
    const v2 = await t.asUser(owner, (tx) => imp.validateImport(tx, "purchases", second, m, {}));
    expect(v2).toMatchObject({ ready: 0, duplicates: 3 }); expect(v2.probable).toEqual([]);
    // one choice for all
    const third = imp.parseCsv(csv([["Supplier", "Date", "Merchandise", "Notes"], ["Thrift Barn", "2026-06-01", "55", "third export"], ["Thrift Barn", "2026-06-03", "31", "third export"]]));
    expect((await t.asUser(owner, (tx) => imp.commitImport(tx, "purchases", { parsed: third, mapping: m, opts: { probable: { all: "skip" } }, userId: owner })))).toMatchObject({ imported: 0, duplicates: 2 });
    expect(await n()).toBe(4);
  });
  it("sales without an order number: the same place, date, item and amount as a recorded sale is flagged, not silently treated either way", async () => {
    const one = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "twin tee" }));
    const direct = (await t.asUser(owner, (tx) => tx`select id from channels where key = 'direct'`))[0].id;
    // sold in person on June 10 (recorded by hand), refunded and put back on the shelf: the item is in stock again
    await t.asUser(owner, async (tx) => {
      const s = await core.recordSale(tx, { itemId: one[0].id, channelId: direct, grossCents: 2500, soldAt: new Date("2026-06-10T12:00:00Z"), noOrder: true });
      await core.recordRefund(tx, { saleId: s.saleId, amountCents: 2500, itemReturned: true, restock: true });
    });
    const parsed = imp.parseCsv(csv([["Item Number", "Sold Date", "Price"], [one[0].item_code, "6/10/2026", "25.00"]]));
    const m = imp.autoMap("sales", parsed.headers);
    const v = await t.asUser(owner, (tx) => imp.validateImport(tx, "sales", parsed, m, { defaultChannelId: direct }));
    expect(v).toMatchObject({ ready: 0, failed: 0 }); expect(v.probable.length).toBe(1); expect(v.probable[0].match).toMatch(/already has a sale on 2026-06-10 for the same amount.*refunded/);
    await expect(t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: m, opts: { defaultChannelId: direct }, userId: owner }))).rejects.toThrow(/One row looks like a record you already have/);
    const skipped = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping: m, opts: { defaultChannelId: direct, probable: { all: "skip" } }, userId: owner }));
    expect(skipped).toMatchObject({ imported: 0, duplicates: 1 });
    expect((await t.asService((tx) => tx`select status from items where id = ${one[0].id}`))[0].status).toBe("in_stock");
  });
});

describe("large files", () => {
  // About three and a half minutes. Always runs in CI; locally only with RUN_SLOW=1 (npm run test:slow).
  it.runIf(!!process.env.CI || process.env.RUN_SLOW === "1")("imports 25,000 rows in steps, each step its own transaction, and can be picked up where it stopped", async () => {
    const rows: (string | number)[][] = [["Product Name", "Brand", "Size", "Shelf", "Notes", "Row ID"]];
    for (let i = 0; i < 25000; i++) rows.push([`Bulk style ${i % 200}`, `Brand ${i % 20}`, ["XS", "S", "M", "L", "XL"][i % 5], i % 2 ? "A-01-01" : "A-01-02", `bulk ${i}`, `BULK-${i}`]);
    const text = csv(rows);
    expect(Buffer.byteLength(text)).toBeGreaterThan(1_000_000);
    const heap0 = process.memoryUsage().heapUsed, rss0 = process.memoryUsage().rss;
    const t0 = Date.now();
    const parsed = imp.parseCsv(text); const mapping = imp.autoMap("inventory", parsed.headers);
    const tParse = Date.now() - t0;
    const v = await t.asUser(owner, (tx) => imp.validateImport(tx, "inventory", parsed, mapping, {}));
    expect(v).toMatchObject({ total: 25000, ready: 25000, failed: 0 });
    const tCheck = Date.now() - t0 - tParse;
    const begun = await t.asUser(owner, (tx) => imp.beginImport(tx, "inventory", { parsed, mapping, filename: "bulk.csv", sha256: imp.sha256(text), userId: owner }));
    let steps = 0, last: Awaited<ReturnType<typeof imp.importChunk>> | null = null, slowest = 0, peak = 0;
    const count = async () => (await t.asService((tx) => tx`select count(*)::int as n from items i join import_batch_entities e on e.entity_id = i.id where e.batch_id = ${begun.batchId} and e.entity = 'item'`))[0].n;
    while (!last?.done) {
      const s0 = Date.now();
      last = await t.asUser(owner, (tx) => imp.importChunk(tx, "inventory", { batchId: begun.batchId, parsed, sha256: imp.sha256(text), userId: owner, maxRows: imp.CHUNK_ROWS }));
      slowest = Math.max(slowest, Date.now() - s0); peak = Math.max(peak, process.memoryUsage().heapUsed); steps++;
      if (steps === 3) {
        // partway: what has been saved so far is committed and counted, and the history shows it as in progress
        expect(await count()).toBe(3 * imp.CHUNK_ROWS);
        const h = (await t.asUser(owner, (tx) => imp.importHistory(tx, 5))).find((b) => b.id === begun.batchId)!;
        expect(h).toMatchObject({ in_progress: true, rows_done: 3 * imp.CHUNK_ROWS, rows_total: 25000 });
        // a step that fails (here: the wrong file) changes nothing and the import carries on afterwards
        await expect(t.asUser(owner, (tx) => imp.importChunk(tx, "inventory", { batchId: begun.batchId, parsed, sha256: "not-the-same-file", userId: owner }))).rejects.toThrow(/same file/);
      }
    }
    const total = Date.now() - t0;
    expect(steps).toBe(10);
    expect(last).toMatchObject({ done: true, imported: 25000, duplicates: 0, failed: 0 });
    expect(await count()).toBe(25000);
    expect((await t.asService((tx) => tx`select count(distinct i.item_seq)::int as n from items i join import_batch_entities e on e.entity_id = i.id where e.batch_id = ${begun.batchId}`))[0].n).toBe(25000);
    expect((await t.asUser(owner, (tx) => imp.getBatch(tx, begun.batchId)))).toMatchObject({ in_progress: false, rows_imported: 25000 });
    // asking again after it finished is harmless
    expect(await t.asUser(owner, (tx) => imp.importChunk(tx, "inventory", { batchId: begun.batchId, parsed, userId: owner }))).toMatchObject({ done: true, imported: 25000 });
    const line = `[25,000 row import] file ${(Buffer.byteLength(text) / 1e6).toFixed(2)} MB; parse ${tParse} ms; check ${tCheck} ms; import ${steps} steps of ${imp.CHUNK_ROWS} rows, slowest step ${slowest} ms; total ${(total / 1000).toFixed(1)} s; ` +
      `heap ${(heap0 / 1e6).toFixed(0)} MB -> peak ${(peak / 1e6).toFixed(0)} MB; rss ${(rss0 / 1e6).toFixed(0)} MB -> ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`;
    console.log(line);
    (await import("fs")).writeFileSync((await import("path")).join((await import("os")).tmpdir(), "rs-import-25k.txt"), line + "\n"); // kept for the notes file
    // a step must fit comfortably inside one request on the host (300 s there; this machine is the only one measured)
    expect(slowest).toBeLessThan(120_000);
    // the whole thing can still be undone as one import
    const undone = await t.asUser(owner, (tx) => imp.rollbackImport(tx, begun.batchId));
    expect(undone.done).toBe(true);
  }, 600_000);
});

describe("claiming a hand-written item number while other people add items", () => {
  it("never moves the counter backwards, so automatic numbers never collide (limitation 48)", async () => {
    const start = Number((await t.asService((tx) => tx`select app.item_seq_last() as n`))[0].n);
    const failures: string[] = [];
    let stop = false;
    // two people adding items as fast as they can
    const adders = [0, 1].map(async () => { let made = 0; while (!stop) { try { made += (await t.asUser(owner, (tx) => core.createItems(tx, { count: 3, quickName: "concurrent" }))).length; } catch (e) { failures.push(String((e as Error).message)); } } return made; });
    // meanwhile an import claims hand-written numbers a little ahead of the counter, again and again
    let claimed = 0, lost = 0;
    for (let k = 0; k < 40; k++) {
      const last = Number((await t.asService((tx) => tx`select app.item_seq_last() as n`))[0].n);
      const parsed = imp.parseCsv(csv([["Item Number", "Name"], [`ITM-${String(last + 200).padStart(6, "0")}`, `claimed ${k}`]]));
      const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping: imp.autoMap("inventory", parsed.headers), userId: owner }));
      if (r.imported) claimed++; else { lost++; expect(r.errors[0].message).toMatch(/already in use|just given to another|duplicate/); }
    }
    stop = true;
    const made = (await Promise.all(adders)).reduce((s, n) => s + n, 0);
    expect(failures).toEqual([]);                                                                               // no automatic insert ever failed
    expect(claimed + lost).toBe(40); expect(claimed).toBeGreaterThan(0); expect(made).toBeGreaterThan(20);
    const d = (await t.asService((tx) => tx`select count(*)::int as n, count(distinct item_seq)::int as d, max(item_seq)::int as top from items where item_seq > ${start}`))[0];
    expect(d.n).toBe(d.d);                                                                                      // no number used twice
    expect(Number((await t.asService((tx) => tx`select app.item_seq_last() as n`))[0].n)).toBeGreaterThanOrEqual(d.top);
  }, 120_000);
});
