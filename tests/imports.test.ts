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
      expect(Object.keys(mapping).sort(), kind).toEqual(imp.FIELDS[kind].map((f) => f.key).sort());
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
    expect(blocked).toEqual({ done: false, blockers: [{ what: codes[1], why: "its sale has a refund recorded" }] });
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
