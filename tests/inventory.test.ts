import { beforeAll, describe, expect, it } from "vitest";
import { testDb, denied } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let inv: typeof import("@/server/inventory");
let core: typeof import("@/server/core");
let owner: string, assistant: string, accountant: string, photographer: string;
const fin = { canFin: true }, noFin = { canFin: false };

let lulus: string, levis: string, binA: string;
const codes = (r: { items: { item_code: string }[] }) => r.items.map((i) => i.item_code);

beforeAll(async () => {
  t = await testDb("inventory");
  inv = await import("@/server/inventory"); core = await import("@/server/core");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  accountant = await t.makeUser("accountant"); photographer = await t.makeUser("photographer");
  await t.asUser(owner, async (tx) => {
    binA = (await tx`insert into locations(code, kind, capacity) values ('A-01-01','bin',50) returning id`)[0].id;
    await tx`insert into locations(code, kind) values ('B-02','shelf')`;
  });
});

describe("intake", () => {
  it("adds a single item with a new product, size, color, condition and bin", async () => {
    const r = await t.asUser(owner, (tx) => inv.intakeSingle(tx, {
      newProduct: { name: "Wrap Dress", brand: "Lulus", category: "Dress", upc: "012345678905", model: "WD-77" },
      size: "M", color: "Sage", condition: "new_with_tags", binCode: "LOC:A-01-01", userId: owner }));
    expect(r.item_code).toBe("ITM-000001"); expect(r.locationCode).toBe("A-01-01"); expect(r.variantId).toBeTruthy();
    lulus = r.productId;
    // "save and add another": same product and size/color reuses the variant, never a duplicate
    const again = await t.asUser(owner, (tx) => inv.intakeSingle(tx, { productId: lulus, size: "m", color: "sage", userId: owner }));
    expect(again.variantId).toBe(r.variantId); expect(again.item_code).toBe("ITM-000002");
    const row = await t.asUser(owner, async (tx) => (await tx`select status, condition, received_at, location_id from items where id = ${r.id}`)[0]);
    expect(row).toMatchObject({ status: "in_stock", condition: "new_with_tags", location_id: binA }); expect(row.received_at).toBeTruthy();
  });

  it("rejects bad input with a readable message", async () => {
    await expect(t.asUser(owner, (tx) => inv.intakeSingle(tx, { userId: owner }))).rejects.toThrow(/pick a product/i);
    await expect(t.asUser(owner, (tx) => inv.intakeSingle(tx, { productId: lulus, binCode: "Z-99-99", userId: owner }))).rejects.toThrow(/no bin called Z-99-99/i);
    await expect(t.asUser(owner, (tx) => inv.intakeSingle(tx, { productId: lulus, condition: "shiny", userId: owner }))).rejects.toThrow(/condition/i);
    await expect(t.asUser(owner, (tx) => inv.intakeSingle(tx, { newProduct: { name: "  " }, userId: owner }))).rejects.toThrow(/name/i);
    // a failed save leaves nothing behind
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from items`)[0].n)).toBe(2);
  });

  it("creates a batch of 100 from one size x color grid, each with its own number", async () => {
    const cells: { size: string; color: string; qty: number }[] = [];
    for (const size of ["S", "M", "L", "XL"]) for (const color of ["Black", "Denim"]) cells.push({ size, color, qty: size === "XL" ? 11 : 13 });
    // 3 sizes x 2 colors x 13 = 78, XL 2 x 11 = 22 -> 100
    const r = await t.asUser(owner, (tx) => inv.intakeBatch(tx, { newProduct: { name: "501 Original Jeans", brand: "Levi's", category: "Jeans" }, cells, condition: "like_new", userId: owner }));
    levis = r.productId;
    expect(r.count).toBe(100); expect(new Set(r.codes).size).toBe(100); expect(r.ids.length).toBe(100);
    expect(r.firstCode).toBe("ITM-000003"); expect(r.lastCode).toBe("ITM-000102"); expect(r.contiguous).toBe(true);
    const v = await t.asUser(owner, (tx) => tx`select count(*)::int as n from variants where product_id = ${levis}`);
    expect(v[0].n).toBe(8);
    // one master product, not one per unit
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from products`)[0].n)).toBe(2);
    // put them all in a bin in one go
    const m = await t.asUser(owner, (tx) => inv.moveToBin(tx, r.ids, "b-02", "batch"));
    expect(m).toMatchObject({ moved: 100, locationCode: "B-02" });
    const p = await t.asUser(owner, (tx) => inv.getProduct(tx, levis));
    expect(p!.totals.in_stock).toBe(100);
    expect(p!.variants.find((x) => x.size === "XL" && x.color === "Black")!.counts.in_stock).toBe(11);
  });

  it("merges repeated rows and refuses an empty or oversized batch", async () => {
    const r = await t.asUser(owner, (tx) => inv.intakeBatch(tx, { productId: levis, cells: [{ size: "S", color: "Black", qty: 1 }, { size: "s", color: "black", qty: 2 }, { size: "M", color: "Black", qty: 0 }], userId: owner }));
    expect(r.count).toBe(3);
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from variants where product_id = ${levis}`)[0].n)).toBe(8);
    await expect(t.asUser(owner, (tx) => inv.intakeBatch(tx, { productId: levis, cells: [{ size: "S", qty: 0 }], userId: owner }))).rejects.toThrow(/quantity/i);
    await expect(t.asUser(owner, (tx) => inv.intakeBatch(tx, { productId: levis, cells: [{ size: "S", qty: 5001 }], userId: owner }))).rejects.toThrow(/at a time/i);
    await expect(t.asUser(owner, (tx) => inv.intakeBatch(tx, { productId: levis, cells: [{ size: "S", qty: 1.5 }], userId: owner }))).rejects.toThrow(/whole numbers/i);
  });
});

describe("search", () => {
  it("finds items by brand", async () => {
    const r = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "lulus" }, noFin));
    expect(codes(r).sort()).toEqual(["ITM-000001", "ITM-000002"]);
    expect((await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "levi", limit: 200 }, noFin))).items.length).toBe(103);
  });
  it("finds items by size, exactly", async () => {
    const r = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "xl", limit: 200 }, noFin));
    expect(r.items.length).toBe(22); expect(r.items.every((i) => i.size === "XL")).toBe(true);
    // "L" must not also return XL
    const l = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "L", limit: 200 }, noFin));
    expect(l.items.length).toBe(26); expect(l.items.every((i) => i.size === "L")).toBe(true);
  });
  it("finds items by color", async () => {
    const r = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "denim", limit: 200 }, noFin));
    expect(r.items.length).toBe(50); expect(r.items.every((i) => i.color === "Denim")).toBe(true);
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "sage" }, noFin))).length).toBe(2);
  });
  it("finds items by product name and model", async () => {
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "wrap dress" }, noFin))).sort()).toEqual(["ITM-000001", "ITM-000002"]);
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "wd-77" }, noFin))).length).toBe(2);
    expect((await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "501", limit: 200 }, noFin))).items.length).toBe(103);
  });
  it("finds an item by its number, with or without the prefix", async () => {
    for (const q of ["ITM-000042", "itm42", "42"]) {
      const r = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q }, noFin));
      expect(r.exact?.item_code, q).toBe("ITM-000042"); expect(codes(r), q).toContain("ITM-000042");
    }
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "ITM-000042" }, noFin)))).toEqual(["ITM-000042"]);
  });
  it("finds items by product number and barcode, and combines words", async () => {
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "PRD-000001" }, noFin))).length).toBe(2);
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "012345678905" }, noFin))).length).toBe(2);
    const r = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "levi's black xl", limit: 200 }, noFin));
    expect(r.items.length).toBe(11); expect(r.items.every((i) => i.size === "XL" && i.color === "Black")).toBe(true);
    expect((await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "lulus denim" }, noFin))).items.length).toBe(0);
    // characters that mean something in a pattern are treated as plain text
    expect((await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "%%%" }, noFin))).items.length).toBe(0);
  });
  it("pages through results without loading everything", async () => {
    const p1 = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "levi", limit: 48 }, noFin));
    expect(p1.items.length).toBe(48); expect(p1.nextBefore).toBe(p1.items[47].item_seq);
    const p2 = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "levi", limit: 48, before: p1.nextBefore }, noFin));
    const p3 = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "levi", limit: 48, before: p2.nextBefore }, noFin));
    expect(p3.items.length).toBe(7); expect(p3.nextBefore).toBeNull();
    expect(new Set([...codes(p1), ...codes(p2), ...codes(p3)]).size).toBe(103);
  });
  it("filters by bin, no shelf, no photos and cost unknown", async () => {
    expect((await t.asUser(assistant, (tx) => inv.searchItems(tx, { locationId: binA }, noFin))).items.map((i) => i.item_code)).toEqual(["ITM-000001"]);
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { noShelf: true }, noFin))).sort()).toEqual(["ITM-000002", "ITM-000103", "ITM-000104", "ITM-000105"]);
    const id1 = await t.asUser(owner, async (tx) => (await tx`select id from items where item_code = 'ITM-000001'`)[0].id as string);
    await t.asUser(photographer, (tx) => inv.addPhoto(tx, { itemId: id1, storagePath: "photos/ITM-000001/a.jpg", bytes: 10, userId: photographer }));
    const noPhoto = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "lulus", noPhotos: true }, noFin));
    expect(codes(noPhoto)).toEqual(["ITM-000002"]);
    const withPhoto = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "ITM-000001" }, noFin));
    expect(withPhoto.items[0]).toMatchObject({ photo_path: "photos/ITM-000001/a.jpg", photo_count: 1 });
    await t.asUser(owner, (tx) => inv.saveItemCost(tx, id1, 1250, "verified", owner));
    expect(codes(await t.asUser(owner, (tx) => inv.searchItems(tx, { q: "lulus", costUnknown: true }, fin)))).toEqual(["ITM-000002"]);
    // someone without financial access asking for the cost filter gets the plain list, and no cost table is touched
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "lulus", costUnknown: true }, noFin))).length).toBe(2);
  });
});

describe("item detail", () => {
  it("locates a sold item's shelf without searching", async () => {
    const id = await t.asUser(owner, async (tx) => (await tx`select id from items where item_code = 'ITM-000050'`)[0].id as string);
    await t.asUser(owner, (tx) => core.recordSale(tx, { itemId: id, grossCents: 4200, order: { buyer: "sam" } }));
    const sold = await t.asUser(assistant, (tx) => inv.searchItems(tx, { status: "sold" }, noFin));
    expect(sold.items).toHaveLength(1); expect(sold.items[0]).toMatchObject({ item_code: "ITM-000050", status: "sold", location_code: "B-02" });
    // the floor view: where it is and that an order is waiting, with no money
    const d = await t.asUser(assistant, (tx) => inv.getItemDetail(tx, "itm-50", noFin));
    expect(d!.item).toMatchObject({ status: "sold", location_code: "B-02", location_kind: "shelf" });
    expect(d!.order).toMatchObject({ status: "awaiting_fulfillment", picked: false }); expect(d!.finance).toBeNull();
    expect(d!.movements[0]).toMatchObject({ to_code: "B-02", reason: "batch" });
    // the owner also sees the sale
    const o = await t.asUser(owner, (tx) => inv.getItemDetail(tx, "50", fin));
    expect(o!.finance!.sales).toHaveLength(1); expect(Number(o!.finance!.sales[0].net_revenue_cents)).toBe(4200);
    expect(o!.finance!.sales[0].profit_cents).toBeNull(); expect(o!.finance!.cost).toMatchObject({ cost_cents: null, cost_status: "unknown" });
    // a sold item can't be marked donated by hand
    await expect(t.asUser(owner, (tx) => inv.changeItemStatus(tx, id, "donated"))).rejects.toThrow(/sold/i);
    expect(await t.asUser(owner, (tx) => inv.getItemDetail(tx, "ITM-999999", fin))).toBeNull();
    expect(await t.asUser(owner, (tx) => inv.getItemDetail(tx, "nonsense", fin))).toBeNull();
  });

  it("edits condition, defects, measurements and notes", async () => {
    const id = await t.asUser(owner, async (tx) => (await tx`select id from items where item_code = 'ITM-000010'`)[0].id as string);
    await t.asUser(assistant, (tx) => inv.updateItemDetails(tx, id, { condition: "good", defects: "Small snag on hem", notes: " from the garage ", measurements: { Waist: "30 in", Inseam: " 32 in ", Empty: "" } }));
    const d = await t.asUser(assistant, (tx) => inv.getItemDetail(tx, "ITM-000010", noFin));
    expect(d!.item).toMatchObject({ condition: "good", defects: "Small snag on hem", notes: "from the garage", measurements: { Waist: "30 in", Inseam: "32 in" } });
    await expect(t.asUser(assistant, (tx) => inv.updateItemDetails(tx, id, { condition: "sparkly" }))).rejects.toThrow(/condition/i);
  });

  it("changes status without ever deleting, and flags live listings", async () => {
    const id = await t.asUser(owner, async (tx) => (await tx`select id from items where item_code = 'ITM-000011'`)[0].id as string);
    await t.asUser(owner, async (tx) => {
      const ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
      await tx`insert into listings(item_id, channel_id, status, price_cents) values (${id}, ${ebay}, 'active', 3000)`;
    });
    const r = await t.asUser(assistant, (tx) => inv.changeItemStatus(tx, id, "missing"));
    expect(r).toEqual({ status: "missing", delistTasks: 1 });
    // missing keeps its last known bin
    expect((await t.asUser(assistant, (tx) => inv.getItemDetail(tx, "11", noFin)))!.item).toMatchObject({ status: "missing", location_code: "B-02" });
    await t.asUser(assistant, (tx) => inv.changeItemStatus(tx, id, "in_stock"));
    const gone = await t.asUser(assistant, (tx) => inv.changeItemStatus(tx, id, "donated"));
    expect(gone.delistTasks).toBe(0); // the open task is not duplicated
    const d = await t.asUser(owner, (tx) => inv.getItemDetail(tx, "11", fin));
    expect(d!.item).toMatchObject({ status: "donated", location_code: null });
    expect(d!.movements[0]).toMatchObject({ from_code: "B-02", to_code: null, reason: "donated" });
    expect(d!.listings).toHaveLength(1);
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from audit_log where entity = 'items' and entity_id = ${id} and action = 'status'`)[0].n)).toBe(3);
    await expect(t.asUser(owner, (tx) => tx`delete from items where id = ${id}`)).rejects.toThrow(/permanent/i);
    await expect(t.asUser(owner, (tx) => inv.changeItemStatus(tx, id, "sold" as never))).rejects.toThrow(/by hand/i);
  });

  it("lets only the owner set a cost, and keeps unknown apart from zero", async () => {
    const id = await t.asUser(owner, async (tx) => (await tx`select id from items where item_code = 'ITM-000012'`)[0].id as string);
    await expect(t.asUser(assistant, (tx) => inv.saveItemCost(tx, id, 500, "verified", assistant))).rejects.toThrow(/owner/i);
    await expect(t.asUser(accountant, (tx) => inv.saveItemCost(tx, id, 500, "verified", accountant))).rejects.toThrow(/owner/i);
    await t.asUser(owner, (tx) => inv.saveItemCost(tx, id, 0, "estimated", owner));
    expect((await t.asUser(owner, (tx) => inv.getItemDetail(tx, "12", fin)))!.finance!.cost).toMatchObject({ cost_cents: 0, cost_status: "estimated" });
    await t.asUser(owner, (tx) => inv.saveItemCost(tx, id, 900, "unknown", owner));
    expect((await t.asUser(owner, (tx) => inv.getItemDetail(tx, "12", fin)))!.finance!.cost).toMatchObject({ cost_cents: null, cost_status: "unknown" });
  });
});

describe("scan to shelve", () => {
  it("scans an item, then a bin, and records the move", async () => {
    await t.asUser(assistant, async (tx) => {
      const item = await inv.scanLookup(tx, "ITM-000002");
      expect(item).toMatchObject({ kind: "item", status: "in_stock" }); expect(item.item).toMatchObject({ display_name: "Wrap Dress", brand: "Lulus", size: "M", location_code: null });
      const bin = await inv.scanLookup(tx, "LOC:A-01-01");
      expect(bin).toMatchObject({ kind: "location", code: "A-01-01" }); expect(bin.bin).toEqual({ item_count: 1, capacity: 50 });
      expect(await inv.moveToBin(tx, [item.id!], bin.code)).toMatchObject({ moved: 1, locationCode: "A-01-01" });
      expect((await inv.scanLookup(tx, "LOC:A-01-01")).bin!.item_count).toBe(2);
      expect((await inv.scanLookup(tx, "A-77-77")).kind).toBe("unknown");
      await expect(inv.moveToBin(tx, [item.id!], "ITM-000003")).rejects.toThrow(/not a shelf or bin/i);
    });
    // a photographer may move items too; an accountant may not
    const id = await t.asUser(owner, async (tx) => (await tx`select id from items where item_code = 'ITM-000002'`)[0].id as string);
    expect((await t.asUser(photographer, (tx) => inv.moveToBin(tx, [id], "B-02"))).moved).toBe(1);
    await expect(t.asUser(accountant, (tx) => inv.moveToBin(tx, [id], "A-01-01"))).rejects.toThrow(/can't move/i);
  });
});

describe("Get Organized: reserved labels", () => {
  let labels: { id: string; item_code: string }[];
  it("activates a preprinted label with basic info and a bin", async () => {
    labels = await t.asUser(owner, (tx) => core.reserveLabels(tx, 5, owner));
    // unused labels stay out of the normal inventory list, but typing the number finds it
    const before = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: labels[0].item_code }, noFin));
    expect(before.items).toHaveLength(0); expect(before.exact).toMatchObject({ status: "reserved_label" });
    expect(await t.asUser(assistant, (tx) => inv.recoveryCheckLabel(tx, labels[0].item_code))).toMatchObject({ state: "ready" });
    await expect(t.asUser(assistant, (tx) => inv.moveToBin(tx, [labels[0].id], "A-01-01"))).rejects.toThrow(/hasn't been put on anything/i);

    const r = await t.asUser(assistant, (tx) => inv.recoverySave(tx, { itemCode: labels[0].item_code.toLowerCase(), name: "floral maxi", brand: "Free People", category: "Dress", size: "S", binCode: "A-01-01", userId: assistant }));
    expect(r).toMatchObject({ item_code: labels[0].item_code, activated: true, locationCode: "A-01-01", quickName: "Free People floral maxi Dress size S" });
    const d = await t.asUser(assistant, (tx) => inv.getItemDetail(tx, labels[0].item_code, noFin));
    expect(d!.item).toMatchObject({ status: "in_stock", quick_name: "Free People floral maxi Dress size S", display_name: "Free People floral maxi Dress size S", location_code: "A-01-01", product_id: null });
    expect(d!.item.received_at).toBeTruthy(); expect(d!.item.quick_attrs).toEqual({ name: "floral maxi", brand: "Free People", category: "Dress", size: "S" });
    expect(d!.movements[0]).toMatchObject({ to_code: "A-01-01", reason: "recovery" });
    // found by the quick details, including the tapped size
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "free people" }, noFin)))).toEqual([labels[0].item_code]);
    expect(codes(await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "maxi s" }, noFin)))).toEqual([labels[0].item_code]);
  });
  it("won't activate the same label twice, or a label that was never printed", async () => {
    await expect(t.asUser(assistant, (tx) => inv.recoverySave(tx, { itemCode: labels[0].item_code, name: "other", userId: assistant }))).rejects.toThrow(/already on another item/i);
    await expect(t.asUser(assistant, (tx) => inv.recoverySave(tx, { itemCode: "ITM-900000", userId: assistant }))).rejects.toThrow(/isn't in the system/i);
    expect(await t.asUser(assistant, (tx) => inv.recoveryCheckLabel(tx, labels[0].item_code))).toMatchObject({ state: "in_use" });
    expect(await t.asUser(assistant, (tx) => inv.recoveryCheckLabel(tx, "ITM-900000"))).toMatchObject({ state: "unknown" });
    expect(await t.asUser(assistant, (tx) => inv.recoveryCheckLabel(tx, "LOC:A-01-01"))).toMatchObject({ state: "not_item" });
  });
  it("makes a new item number when there's no preprinted label, even with nothing typed", async () => {
    const r = await t.asUser(assistant, (tx) => inv.recoverySave(tx, { userId: assistant }));
    expect(r.activated).toBe(false); expect(r.item_code).toMatch(/^ITM-\d{6}$/);
    const d = await t.asUser(assistant, (tx) => inv.getItemDetail(tx, r.item_code, noFin));
    expect(d!.item).toMatchObject({ status: "in_stock", display_name: "Unidentified item", location_code: null });
  });
  it("links a quick-name item to a real product later", async () => {
    const r = await t.asUser(assistant, (tx) => inv.linkItemToProduct(tx, labels[0].id, { productId: lulus, size: "S", color: "Floral" }));
    const d = await t.asUser(assistant, (tx) => inv.getItemDetail(tx, labels[0].item_code, noFin));
    expect(d!.item).toMatchObject({ product_id: lulus, variant_id: r.variantId, display_name: "Wrap Dress", size: "S", color: "Floral", location_code: "A-01-01" });
  });
  it("reports progress, with the money numbers only for financial viewers", async () => {
    await t.asUser(owner, (tx) => tx`insert into documents(kind, storage_path) values ('receipt', 'documents/2026/x.jpg'), ('bank_csv', 'documents/2026/y.csv')`);
    const a = await t.asUser(assistant, (tx) => inv.recoveryProgress(tx, noFin));
    expect(a).toMatchObject({ inventoried: 107, labelsUnused: 4, withPhotos: 1, withListings: 0, verifiedCost: null, unmatchedReceipts: null, binCount: 2, capacityTotal: 50, capacityUsed: 2 });
    // 107 minus one donated = 106 on hand (the sold one is still on its shelf); 3 never got a bin
    expect(a.onHand).toBe(106); expect(a.withShelf).toBe(102);
    const o = await t.asUser(owner, (tx) => inv.recoveryProgress(tx, fin));
    expect(o).toMatchObject({ inventoried: 107, verifiedCost: 1, unmatchedReceipts: 1 });
  });
});

describe("who can do what", () => {
  it("an inventory assistant can do intake and recovery without seeing money", async () => {
    const single = await t.asUser(assistant, (tx) => inv.intakeSingle(tx, { newProduct: { name: "Canvas Tote", brand: "Baggu" }, color: "Natural", binCode: "A-01-01", userId: assistant }));
    expect(single.item_code).toMatch(/^ITM-/);
    const batch = await t.asUser(assistant, (tx) => inv.intakeBatch(tx, { productId: single.productId, cells: [{ color: "Natural", qty: 4 }, { color: "Black", qty: 4 }], userId: assistant }));
    expect(batch.count).toBe(8);
    // a purchase can be picked from the money-free list
    const lot = await t.asUser(owner, async (tx) => (await tx`insert into purchase_lots(merchandise_cents, qty_purchased) values (10000, 10) returning id`)[0].id as string);
    const lots = await t.asUser(assistant, (tx) => inv.listPurchases(tx));
    expect(lots.map((l) => l.id)).toContain(lot); expect(Object.keys(lots[0])).not.toContain("merchandise_cents");
    const tied = await t.asUser(assistant, (tx) => inv.intakeSingle(tx, { productId: single.productId, lotId: lot, userId: assistant }));
    expect((await t.asUser(assistant, (tx) => inv.getItemDetail(tx, tied.item_code, noFin)))!.item.lot_code).toBe("LOT-000001");
    expect((await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "LOT-000001" }, noFin))).items).toHaveLength(1);
    // still no money for them, whatever they ask for
    expect(await denied(t.asUser(assistant, (tx) => tx`select * from item_costs`))).toBe(true);
    await expect(t.asUser(assistant, (tx) => inv.getItemDetail(tx, tied.item_code, fin))).resolves.toMatchObject({ finance: { sales: [], refunds: [] } });
    expect((await t.asUser(assistant, (tx) => inv.getItemDetail(tx, tied.item_code, fin)))!.finance!.cost).toMatchObject({ cost_cents: null, cost_status: "unknown" });
    await expect(t.asUser(assistant, (tx) => inv.createProduct(tx, { name: "Scarf" }))).resolves.toMatchObject({ name: "Scarf" });
  });

  it("an accountant can look but cannot write anything in inventory", async () => {
    const before = await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from items`)[0].n as number);
    const id = await t.asUser(owner, async (tx) => (await tx`select id from items where item_code = 'ITM-000020'`)[0].id as string);
    const no = /can look at inventory/i;
    await expect(t.asUser(accountant, (tx) => inv.intakeSingle(tx, { productId: lulus, userId: accountant }))).rejects.toThrow(no);
    await expect(t.asUser(accountant, (tx) => inv.intakeBatch(tx, { productId: lulus, cells: [{ size: "M", qty: 3 }], userId: accountant }))).rejects.toThrow(no);
    await expect(t.asUser(accountant, (tx) => inv.recoverySave(tx, { name: "thing", userId: accountant }))).rejects.toThrow(no);
    await expect(t.asUser(accountant, (tx) => inv.updateItemDetails(tx, id, { condition: "poor" }))).rejects.toThrow(no);
    await expect(t.asUser(accountant, (tx) => inv.changeItemStatus(tx, id, "disposed"))).rejects.toThrow(no);
    await expect(t.asUser(accountant, (tx) => inv.createProduct(tx, { name: "Nope" }))).rejects.toThrow(no);
    await expect(t.asUser(accountant, (tx) => inv.updateProduct(tx, lulus, { name: "Renamed" }))).rejects.toThrow(no);
    await expect(t.asUser(accountant, (tx) => inv.linkItemToProduct(tx, id, { productId: lulus }))).rejects.toThrow(no);
    // and the database itself refuses, not just the friendly check
    await expect(t.asUser(accountant, (tx) => core.createItems(tx, { count: 1, quickName: "sneaky" }))).rejects.toThrow(/row-level security/i);
    expect(await denied(t.asUser(accountant, (tx) => tx`update items set notes = 'x' where id = ${id}`))).toBe(true);
    await expect(t.asUser(accountant, (tx) => inv.addPhoto(tx, { itemId: id, storagePath: "photos/x/y.jpg" }))).rejects.toThrow(/row-level security/i);
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from items`)[0].n)).toBe(before);
    // reading is fine, including money
    const d = await t.asUser(accountant, (tx) => inv.getItemDetail(tx, "ITM-000050", fin));
    expect(d!.finance!.sales).toHaveLength(1);
    expect((await t.asUser(accountant, (tx) => inv.searchItems(tx, { q: "lulus" }, fin))).items.length).toBeGreaterThan(0);
  });
});

describe("the fast search and progress functions keep the same rules as the tables", () => {
  it("refuse people who aren't on the team, and anyone not signed in", async () => {
    const off = await t.makeUser("inventory_assistant", { active: false });
    const stranger = await t.asService(async (tx) => (await tx`insert into auth.users(email) values ('nobody-inv@example.test') returning id`)[0].id as string);
    for (const u of [off, stranger]) {
      await expect(t.asUser(u, (tx) => inv.searchItems(tx, { q: "lulus" }, noFin))).rejects.toThrow(/not allowed/i);
      await expect(t.asUser(u, (tx) => inv.recoveryProgress(tx, noFin))).rejects.toThrow(/not allowed/i);
    }
    await expect(t.asService(async (tx) => { await tx`set local role anon`; return tx`select * from app.inv_search_page('{}'::jsonb)`; })).rejects.toThrow(/permission denied/i);
    await expect(t.asService(async (tx) => { await tx`set local role anon`; return tx`select app.inv_progress()`; })).rejects.toThrow(/permission denied/i);
  });
  it("never answer cost questions for someone without financial access, even if asked directly", async () => {
    const all = await t.asUser(assistant, (tx) => tx`select id from app.inv_search_page(${tx.json({ words: ["lulus"], cost_unknown: false })})`);
    const sneaky = await t.asUser(assistant, (tx) => tx`select id from app.inv_search_page(${tx.json({ words: ["lulus"], cost_unknown: true })})`);
    expect(sneaky.length).toBe(all.length); // the cost filter is ignored, so nothing about cost can be inferred
    const p = (await t.asUser(assistant, (tx) => tx`select app.inv_progress() as p`))[0].p;
    expect(p.verified_cost).toBeNull(); expect(p.unmatched_receipts).toBeNull();
    const owned = await t.asUser(owner, (tx) => tx`select id from app.inv_search_page(${tx.json({ words: ["lulus"], cost_unknown: true })})`);
    expect(owned.length).toBeLessThan(all.length);
  });
  it("treat odd input as plain text", async () => {
    for (const q of ["'; drop table items; --", "100% _cotton_", "\\", "a'b\"c", "ITM-99999999999999999999", "((("]) {
      const r = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q }, noFin));
      expect(Array.isArray(r.items), q).toBe(true);
    }
    expect(await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from items`)[0].n)).toBeGreaterThan(100);
    await expect(t.asUser(assistant, (tx) => inv.searchItems(tx, { locationId: "not-a-uuid", variantId: "x" }, noFin))).resolves.toBeTruthy();
  });
});

describe("products", () => {
  it("lists, edits and archives products and manages sizes and colors", async () => {
    const list = await t.asUser(assistant, (tx) => inv.listProducts(tx, { q: "levi" }));
    expect(list.products).toHaveLength(1); expect(list.products[0]).toMatchObject({ name: "501 Original Jeans", variant_count: 8, total: 103 });
    expect(list.products[0].on_hand).toBe(101); // one sold, one donated
    await t.asUser(owner, (tx) => inv.updateProduct(tx, levis, { name: "501 Original Jeans", brand: "Levi's", category: "Jeans", retailCents: 9800, suggestedPriceCents: 4500, photoTemplate: "apparel", material: "Cotton" }));
    const p = await t.asUser(owner, (tx) => inv.getProduct(tx, levis));
    expect(p!.product).toMatchObject({ retail_cents: 9800, suggested_price_cents: 4500, material: "Cotton", upc: null });
    expect(Object.keys(p!.product)).not.toContain("default_cost_cents");
    await expect(t.asUser(owner, (tx) => inv.updateProduct(tx, levis, { name: "x", upc: "abc" }))).rejects.toThrow(/barcode/i);
    await expect(t.asUser(owner, (tx) => inv.updateProduct(tx, levis, { name: "x", photoTemplate: "hats" }))).rejects.toThrow(/photo style/i);

    const xl = p!.variants.find((v) => v.size === "XL" && v.color === "Denim")!;
    await t.asUser(owner, (tx) => inv.updateVariant(tx, xl.id, { size: "XL", color: "Indigo", style: "Straight" }));
    expect((await t.asUser(owner, (tx) => inv.searchItems(tx, { q: "indigo", limit: 200 }, fin))).items.length).toBe(11);
    expect((await t.asUser(owner, (tx) => inv.searchItems(tx, { q: "straight", limit: 200 }, fin))).items.length).toBe(11);
    const other = p!.variants.find((v) => v.size === "L" && v.color === "Denim")!;
    await expect(t.asUser(owner, (tx) => inv.updateVariant(tx, other.id, { size: "XL", color: "Indigo", style: "Straight" }))).rejects.toThrow(/already has/i);
    await expect(t.asUser(owner, (tx) => inv.deleteVariant(tx, xl.id))).rejects.toThrow(/11 items use/i);
    const spare = await t.asUser(owner, (tx) => inv.findOrCreateVariant(tx, levis, { size: "XXL", color: "Black" }));
    await expect(t.asUser(assistant, (tx) => inv.deleteVariant(tx, spare))).rejects.toThrow(/owner or a partner/i);
    await t.asUser(owner, (tx) => inv.deleteVariant(tx, spare));

    expect((await t.asUser(owner, (tx) => inv.searchItems(tx, { q: "PRD-000002", variantId: xl.id, limit: 200 }, fin))).items.length).toBe(11);
    await t.asUser(owner, (tx) => inv.setProductArchived(tx, levis, true));
    expect((await t.asUser(owner, (tx) => inv.listProducts(tx, { q: "levi" }))).products).toHaveLength(0);
    expect((await t.asUser(owner, (tx) => inv.listProducts(tx, { q: "levi", archived: true }))).products).toHaveLength(1);
    expect((await t.asUser(owner, (tx) => inv.searchProducts(tx, "levi"))).length).toBe(0);
    // archiving a product never hides its items
    expect((await t.asUser(owner, (tx) => inv.searchItems(tx, { q: "levi" }, fin))).items.length).toBeGreaterThan(0);
  });
  it("looks products up by barcode and suggests brands already in use", async () => {
    const p = await t.asUser(assistant, (tx) => inv.findProductByUpc(tx, "012345678905"));
    expect(p).toMatchObject({ name: "Wrap Dress", brand: "Lulus" }); expect(p!.variants.map((v) => `${v.size}/${v.color}`).sort()).toEqual(["M/Sage", "S/Floral"]);
    expect(await t.asUser(assistant, (tx) => inv.findProductByUpc(tx, "999999999999"))).toBeNull();
    const s = await t.asUser(assistant, (tx) => inv.intakeSuggestions(tx));
    expect(s.brands).toEqual(expect.arrayContaining(["Lulus", "Baggu"])); expect(s.categories).toEqual(expect.arrayContaining(["Dress"]));
  });
});

// Wave 2: result counts, the Home filters, and keyset paging for products.
describe("result counts and paging", () => {
  it("search reports the size of the whole result, not of the page", async () => {
    const p1 = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "levi", limit: 48 }, noFin));
    expect(p1.items).toHaveLength(48);
    expect(p1.total).toBe(103);
    const p2 = await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "levi", limit: 48, before: p1.nextBefore }, noFin));
    expect(p2.total).toBe(103);                                    // the same on every page
    expect((await t.asUser(assistant, (tx) => inv.searchItems(tx, { q: "nothing-matches-this" }, noFin))).total).toBe(0);
    const everything = await t.asUser(assistant, (tx) => inv.searchItems(tx, {}, noFin));
    const real = (await t.asService((tx) => tx`select count(*)::int as n from items where status <> 'reserved_label'`))[0].n;
    expect(everything.total).toBe(real);
    expect(everything.items.length).toBeLessThan(real);
    // the cost filter still does nothing for people who can't see money, in the count as well as the list
    const fl = await t.asUser(assistant, (tx) => inv.searchItems(tx, { costUnknown: true }, noFin));
    expect(fl.total).toBe(real);
    expect((await t.asUser(owner, (tx) => inv.searchItems(tx, { costUnknown: true }, fin))).total).toBeLessThan(real);
  });

  it("the place and needs filters count exactly what the database says", async () => {
    const n = async (sql: (tx: import("@/lib/db").Tx) => Promise<{ n: number }[]>) => (await t.asService(sql))[0].n;
    const total = async (f: Parameters<typeof inv.searchItems>[1]) => (await t.asUser(assistant, (tx) => inv.searchItems(tx, f, noFin))).total;
    expect(await total({ place: "noshelf" })).toBe(await n((tx) => tx`select count(*)::int as n from items where status in ('in_stock','processing','listed','returned') and location_id is null`));
    expect(await total({ place: "shelf" })).toBe(await n((tx) => tx`select count(*)::int as n from items i join locations l on l.id = i.location_id where i.status in ('in_stock','processing','listed','returned') and l.kind <> 'station'`));
    expect(await total({ needs: "product" })).toBe(await n((tx) => tx`select count(*)::int as n from items where status in ('in_stock','processing','listed','reserved','returned') and product_id is null`));
    expect(await total({ status: "waiting" })).toBe(await n((tx) => tx`select count(*)::int as n from items where status = 'sold'`));
    // an unknown filter value is ignored, never an error and never a silent empty list
    expect(await total({ place: "moon", needs: "sleep" })).toBe(await total({}));
    for (const u of [await t.makeUser("inventory_assistant", { active: false })]) {
      await expect(t.asUser(u, (tx) => tx`select app.inv_search_total('{}'::jsonb)`)).rejects.toThrow(/not allowed/i);
      await expect(t.asUser(u, (tx) => tx`select * from app.inv_search_page('{}'::jsonb)`)).rejects.toThrow(/not allowed/i);
    }
  });

  it("products page by product number, so a product added mid-way never repeats or hides one", async () => {
    await t.asUser(owner, (tx) => tx`insert into products(name, brand) select 'Keyset ' || g, 'Pager' from generate_series(1, 45) g`);
    const p1 = await t.asUser(assistant, (tx) => inv.listProducts(tx, { q: "pager", limit: 40 }));
    expect(p1.products).toHaveLength(40); expect(p1.total).toBe(45); expect(p1.hasMore).toBe(true); expect(p1.nextBefore).not.toBeNull();
    await t.asUser(owner, (tx) => inv.createProduct(tx, { name: "Keyset newcomer", brand: "Pager" })); // arrives while she is on page 1
    const p2 = await t.asUser(assistant, (tx) => inv.listProducts(tx, { q: "pager", limit: 40, before: p1.nextBefore }));
    expect(p2.products).toHaveLength(5); expect(p2.nextBefore).toBeNull();
    expect(p2.total).toBe(46);                                     // the total is live; the page is not disturbed
    const ids = [...p1.products, ...p2.products].map((p) => p.id);
    expect(new Set(ids).size).toBe(45);                            // all 45 originals exactly once (offset paging would have repeated one)
    expect([...p1.products, ...p2.products].some((p) => p.name === "Keyset newcomer")).toBe(false);
    expect(Object.keys(p1.products[0])).not.toContain("product_seq");
  });
});
