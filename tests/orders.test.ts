import { beforeAll, describe, expect, it } from "vitest";
import { testDb, denied } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let orders: typeof import("@/server/orders");
let owner: string, fulfill: string, assistant: string, partnerNoFin: string;
let ebay: string, poshmark: string;

type Item = { id: string; item_code: string };
const made: Record<string, Item> = {};

/** One in-stock item, optionally on a shelf. */
async function makeItem(name: string, bin?: string): Promise<Item> {
  return t.asUser(owner, async (tx) => {
    const loc = bin ? ((await tx`select id from locations where code = ${bin}`)[0]?.id ?? (await tx`insert into locations(code, kind) values (${bin}, 'bin') returning id`)[0].id) : null;
    const it = (await core.createItems(tx, { count: 1, quickName: name, locationId: loc, userId: owner }))[0];
    made[name] = { id: it.id, item_code: it.item_code };
    return made[name];
  });
}

beforeAll(async () => {
  t = await testDb("orders");
  core = await import("@/server/core"); orders = await import("@/server/orders");
  owner = await t.makeUser("owner"); fulfill = await t.makeUser("fulfillment_assistant");
  assistant = await t.makeUser("inventory_assistant"); partnerNoFin = await t.makeUser("partner", { fin: false });
  await t.asUser(owner, async (tx) => {
    ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
    poshmark = (await tx`select id from channels where key = 'poshmark'`)[0].id;
  });
});

describe("picking list", () => {
  let orderA: string, orderB: string;
  it("creates a three item order through recordSale with one shared order", async () => {
    const a = await makeItem("Blue dress", "B-01-01"), b = await makeItem("Green top", "A-02-01"), c = await makeItem("Red skirt", "A-01-03");
    const r = await t.asUser(owner, (tx) => orders.createManualOrder(tx, {
      channelId: ebay, externalOrderId: "EB-100", buyer: "sam", shipBy: new Date(Date.now() + 86400000), shippingChargedCents: 1000,
      lines: [{ itemId: a.id, grossCents: 3000 }, { itemId: b.id, grossCents: 2000 }, { itemId: c.id, grossCents: 5000 }], userId: owner,
    }));
    orderA = r.orderId; expect(r.sales).toBe(3);
    const rows = await t.asUser(owner, (tx) => tx`select order_id, shipping_charged_cents, gross_cents from sales where order_id = ${orderA} order by gross_cents`);
    expect(rows.length).toBe(3);
    expect(rows.reduce((s, x) => s + Number(x.shipping_charged_cents), 0)).toBe(1000); // buyer-paid shipping split exactly
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from orders`))[0].n).toBe(1);
  });
  it("refuses an order number that already exists, and an item that is already sold", async () => {
    const d = await makeItem("Spare scarf");
    await expect(t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, externalOrderId: "EB-100", lines: [{ itemId: d.id, grossCents: 100 }] }))).rejects.toThrow(/already in the system/i);
    await expect(t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, externalOrderId: "EB-101", lines: [{ itemId: d.id, grossCents: 100 }, { itemId: made["Blue dress"].id, grossCents: 100 }] }))).rejects.toThrow(/already sold/i);
    // the failed order rolled back completely: the spare scarf is still available
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${d.id}`))[0].status).toBe("in_stock");
  });
  it("orders the picking list by shelf/bin and lists items with no shelf separately", async () => {
    const loose = await makeItem("No shelf hat");
    orderB = (await t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: poshmark, externalOrderId: "PM-7", lines: [{ itemId: loose.id, grossCents: 1500 }] }))).orderId;
    const list = await t.asUser(fulfill, (tx) => orders.getPickList(tx));
    expect(list.shelved.map((l) => l.location_code)).toEqual(["A-01-03", "A-02-01", "B-01-01"]);
    expect(list.shelved.map((l) => l.display_name)).toEqual(["Red skirt", "Green top", "Blue dress"]);
    expect(list.unshelved.map((l) => l.item_code)).toEqual([loose.item_code]);
    expect(list.shelved[0]).not.toHaveProperty("gross_cents");
  });
  it("warns on a wrong item and says what was expected, without advancing", async () => {
    const stray = await makeItem("Stray belt", "C-09-09");
    const r = await t.asUser(fulfill, (tx) => orders.scanPick(tx, stray.item_code));
    expect(r.result).toBe("wrong");
    if (r.result === "wrong") { expect(r.expected[0]).toMatchObject({ itemCode: made["Red skirt"].item_code, location: "A-01-03" }); expect(r.scannedName).toBe("Stray belt"); }
    expect((await t.asUser(fulfill, (tx) => orders.scanPick(tx, "LOC:A-01-03"))).result).toBe("not_item");
    const list = await t.asUser(fulfill, (tx) => orders.getPickList(tx));
    expect(list.all.every((l) => !l.pick_scanned_at)).toBe(true);
  });
  it("marks items picked by scanning, and the order becomes picked only when all of its items are", async () => {
    const status = async () => (await t.asUser(fulfill, (tx) => tx`select status from orders where id = ${orderA}`))[0].status;
    const one = await t.asUser(fulfill, (tx) => orders.scanPick(tx, made["Red skirt"].item_code));
    expect(one).toMatchObject({ result: "ok", orderComplete: false });
    expect(await status()).toBe("awaiting_fulfillment");
    expect((await t.asUser(fulfill, (tx) => orders.scanPick(tx, made["Red skirt"].item_code))).result).toBe("already");
    await t.asUser(fulfill, (tx) => orders.scanPick(tx, made["Green top"].item_code.toLowerCase())); // typed in lower case
    expect(await status()).toBe("awaiting_fulfillment");
    const last = await t.asUser(fulfill, (tx) => orders.scanPick(tx, made["Blue dress"].item_code));
    expect(last).toMatchObject({ result: "ok", orderComplete: true });
    expect(await status()).toBe("picked");
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from sales where order_id = ${orderA} and pick_scanned_at is not null`))[0].n).toBe(3);
    expect((await t.asUser(fulfill, (tx) => orders.getPickList(tx))).all.map((l) => l.order_id)).toEqual([orderB]);
  });
  it("an inventory assistant can't check items off", async () => {
    await expect(t.asUser(assistant, (tx) => orders.scanPick(tx, made["No shelf hat"].item_code))).rejects.toThrow(/not allowed/i);
  });

  describe("packing and shipping as a fulfillment assistant with no money access", () => {
    it("can't mark packed before every item is scanned", async () => {
      await expect(t.asUser(fulfill, (tx) => orders.markPacked(tx, orderA))).rejects.toThrow(/scan 3 more items/i);
    });
    it("rejects an item that isn't in this order, loudly, and nothing advances", async () => {
      const r = await t.asUser(fulfill, (tx) => orders.scanPack(tx, orderA, made["No shelf hat"].item_code));
      expect(r.result).toBe("wrong");
      if (r.result === "wrong") { expect(r.message).toMatch(/does not belong/i); expect(r.expected.length).toBe(3); }
      const o = await t.asUser(fulfill, (tx) => orders.getOrder(tx, orderA));
      expect(o!.lines.every((l) => !l.pack_scanned_at)).toBe(true); expect(o!.status).toBe("picked");
    });
    it("accepts the right three with progress, then allows Packed", async () => {
      const p1 = await t.asUser(fulfill, (tx) => orders.scanPack(tx, orderA, made["Blue dress"].item_code));
      expect(p1).toMatchObject({ result: "ok", done: 1, total: 3, orderComplete: false });
      expect((await t.asUser(fulfill, (tx) => orders.scanPack(tx, orderA, made["Blue dress"].item_code))).result).toBe("already");
      const p2 = await t.asUser(fulfill, (tx) => orders.scanPack(tx, orderA, made["Green top"].item_code));
      expect(p2).toMatchObject({ result: "ok", done: 2, total: 3 });
      await expect(t.asUser(fulfill, (tx) => orders.markPacked(tx, orderA))).rejects.toThrow(/scan/i);
      const p3 = await t.asUser(fulfill, (tx) => orders.scanPack(tx, orderA, made["Red skirt"].item_code));
      expect(p3).toMatchObject({ result: "ok", done: 3, total: 3, orderComplete: true });
      await t.asUser(fulfill, (tx) => orders.markPacked(tx, orderA));
      expect((await t.asUser(fulfill, (tx) => orders.getOrder(tx, orderA)))!.status).toBe("packed");
    });
    it("ships and delivers; items follow sold then shipped; sales stay unreadable", async () => {
      await expect(t.asUser(fulfill, (tx) => orders.markShipped(tx, orderB, {}))).rejects.toThrow(/pack this order first/i);
      // a shipping cost from someone without money access is refused and the whole step rolls back
      await expect(t.asUser(fulfill, (tx) => orders.markShipped(tx, orderA, { carrier: "USPS", tracking: "9400", shippingCostCents: 500 }))).rejects.toThrow(/money access/i);
      expect((await t.asUser(fulfill, (tx) => orders.getOrder(tx, orderA)))!.status).toBe("packed");
      await t.asUser(fulfill, (tx) => orders.markShipped(tx, orderA, { carrier: "USPS", tracking: " 9400 1000 " }));
      const o = (await t.asUser(fulfill, (tx) => orders.getOrder(tx, orderA)))!;
      expect(o).toMatchObject({ status: "shipped", carrier: "USPS", tracking: "9400 1000" });
      expect(o.shipped_at).toBeTruthy();
      expect(o.lines.map((l) => l.item_status)).toEqual(["shipped", "shipped", "shipped"]);
      await t.asUser(fulfill, (tx) => orders.markDelivered(tx, orderA));
      expect((await t.asUser(fulfill, (tx) => orders.listOrders(tx, ["delivered"]))).map((x) => x.id)).toEqual([orderA]);
      expect(await denied(t.asUser(fulfill, (tx) => tx`select * from sales`))).toBe(true);
      expect(await denied(t.asUser(fulfill, (tx) => tx`select * from item_costs`))).toBe(true);
    });
    it("splits a shipping cost across the order's sales exactly, for someone with money access", async () => {
      const x = await makeItem("Pair A", "D-01-01"), y = await makeItem("Pair B", "D-01-01"), z = await makeItem("Pair C", "D-01-01");
      const id = (await t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, lines: [x, y, z].map((i) => ({ itemId: i.id, grossCents: 1000 })) }))).orderId;
      for (const i of [x, y, z]) await t.asUser(fulfill, (tx) => orders.scanPack(tx, id, i.item_code)); // packing straight from awaiting is allowed
      await t.asUser(fulfill, (tx) => orders.markPacked(tx, id));
      await t.asUser(owner, (tx) => orders.markShipped(tx, id, { carrier: "UPS", shippingCostCents: 1000 }));
      const parts = (await t.asUser(owner, (tx) => tx`select shipping_cost_cents from sales where order_id = ${id} order by shipping_cost_cents desc`)).map((r) => Number(r.shipping_cost_cents));
      expect(parts).toEqual([334, 333, 333]);
    });
  });
});

describe("double selling and take-down tasks", () => {
  it("shows a take-down task after a cross-listed item sells, and completing it ends that listing", async () => {
    const it1 = await makeItem("Cross listed coat", "E-01-01");
    let other = "";
    await t.asUser(owner, async (tx) => {
      const rows = await tx`insert into listings(item_id, channel_id, status, price_cents) values (${it1.id}, ${ebay}, 'active', 9000), (${it1.id}, ${poshmark}, 'active', 9000) returning id, channel_id`;
      other = rows.find((r) => r.channel_id === poshmark)!.id;
      const r = await orders.createManualOrder(tx, { channelId: ebay, externalOrderId: "EB-200", lines: [{ itemId: it1.id, grossCents: 9000 }] });
      expect(r.delistTasks).toBe(1);
    });
    const tasks = await t.asUser(fulfill, (tx) => orders.listDelistTasks(tx));
    expect(tasks.length).toBe(1);
    expect(tasks[0]).toMatchObject({ item_code: it1.item_code, channel_name: "Poshmark", display_name: "Cross listed coat" });
    await expect(t.asUser(assistant, (tx) => orders.completeDelist(tx, tasks[0].id))).rejects.toThrow();
    await t.asUser(fulfill, (tx) => orders.completeDelist(tx, tasks[0].id)); // floor staff can finish it even though they can't edit listings
    expect((await t.asUser(owner, (tx) => tx`select status from listings where id = ${other}`))[0].status).toBe("ended");
    const done = (await t.asUser(owner, (tx) => tx`select status, done_by from tasks where id = ${tasks[0].id}`))[0];
    expect(done).toMatchObject({ status: "done", done_by: fulfill });
    expect((await t.asUser(fulfill, (tx) => orders.listDelistTasks(tx))).length).toBe(0);
    await expect(t.asUser(fulfill, (tx) => orders.completeDelist(tx, tasks[0].id))).rejects.toThrow(/already taken care of/i);
    // the sold item can't be put into a second order
    await expect(t.asUser(owner, (tx) => orders.findSellableItem(tx, it1.item_code))).rejects.toThrow(/already sold/i);
  });
  it("holds an item and releases it", async () => {
    const h = await makeItem("Held bag", "E-02-01");
    await t.asUser(fulfill, (tx) => orders.holdItem(tx, h.item_code));
    expect((await t.asUser(fulfill, (tx) => orders.listHeld(tx))).map((x) => x.item_code)).toEqual([h.item_code]);
    await expect(t.asUser(fulfill, (tx) => orders.holdItem(tx, h.item_code))).rejects.toThrow(/already on hold/i);
    await expect(t.asUser(fulfill, (tx) => orders.holdItem(tx, made["Blue dress"].item_code))).rejects.toThrow(/shipped/i);
    await t.asUser(owner, (tx) => tx`insert into listings(item_id, channel_id, status) values (${h.id}, ${ebay}, 'active')`);
    await t.asUser(fulfill, (tx) => orders.releaseItem(tx, h.id));
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${h.id}`))[0].status).toBe("listed"); // back to listed because it still has a live listing
    await expect(t.asUser(fulfill, (tx) => orders.releaseItem(tx, h.id))).rejects.toThrow(/isn't on hold/i);
  });
});

describe("canceling", () => {
  it("only an owner or partner with money access can cancel; items return to stock and the sales leave the reports", async () => {
    const c1 = await makeItem("Cancel me 1", "F-01-01"), c2 = await makeItem("Cancel me 2", "F-01-01");
    let other = "";
    const id = await t.asUser(owner, async (tx) => {
      other = (await tx`insert into listings(item_id, channel_id, status) values (${c1.id}, ${poshmark}, 'active') returning id`)[0].id;
      return (await orders.createManualOrder(tx, { channelId: ebay, lines: [{ itemId: c1.id, grossCents: 4000 }, { itemId: c2.id, grossCents: 2500 }] })).orderId;
    });
    expect((await t.asUser(owner, (tx) => tx`select status from listings where id = ${other}`))[0].status).toBe("delist_needed");
    await expect(t.asUser(fulfill, (tx) => orders.cancelOrder(tx, id))).rejects.toThrow(/money access/i);
    await expect(t.asUser(partnerNoFin, (tx) => orders.cancelOrder(tx, id))).rejects.toThrow(/money access/i);
    expect((await t.asUser(owner, (tx) => orders.cancelOrder(tx, id))).items).toBe(2);
    await t.asUser(owner, async (tx) => {
      expect((await tx`select status from orders where id = ${id}`)[0].status).toBe("canceled");
      expect((await tx`select distinct status from sales where order_id = ${id}`).map((r) => r.status)).toEqual(["canceled"]);
      expect((await tx`select count(*)::int as n from v_sale_profit where order_id = ${id}`)[0].n).toBe(0);
      // c1 still has its other listing, which is live again; c2 is plain in stock
      expect((await tx`select status from items where id = ${c1.id}`)[0].status).toBe("listed");
      expect((await tx`select status, sold_at from items where id = ${c2.id}`)[0]).toMatchObject({ status: "in_stock", sold_at: null });
      expect((await tx`select status from listings where id = ${other}`)[0].status).toBe("active");
      expect((await tx`select status from tasks where listing_id = ${other}`)[0].status).toBe("dismissed");
      // and it can be sold again
      expect((await orders.createManualOrder(tx, { channelId: ebay, lines: [{ itemId: c2.id, grossCents: 2500 }] })).sales).toBe(1);
    });
    await expect(t.asUser(owner, (tx) => orders.cancelOrder(tx, id))).rejects.toThrow(/already shipped or closed/i);
  });
});

describe("shipping labels", () => {
  it("only money-access users attach a label; the print lookup returns only shipping labels", async () => {
    const l1 = await makeItem("Label item", "G-01-01");
    const id = (await t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, lines: [{ itemId: l1.id, grossCents: 1200 }] }))).orderId;
    expect((await t.asUser(fulfill, (tx) => orders.getOrder(tx, id)))!.has_label).toBe(false);
    await expect(t.asUser(fulfill, (tx) => orders.attachLabel(tx, id, { storagePath: "documents/2026/x.pdf", mime: "application/pdf" }))).rejects.toThrow(/money access/i);
    await t.asUser(owner, (tx) => orders.attachLabel(tx, id, { storagePath: "documents/2026/abc.pdf", filename: "label.pdf", mime: "application/pdf", userId: owner }));
    expect((await t.asUser(fulfill, (tx) => orders.getOrder(tx, id)))!.has_label).toBe(true);
    expect(await denied(t.asUser(fulfill, (tx) => tx`select * from documents`))).toBe(true); // floor staff still can't browse documents
    expect(await t.asService((tx) => orders.labelFileForOrder(tx, id))).toMatchObject({ storage_path: "documents/2026/abc.pdf", mime: "application/pdf" });
    // if the linked document were anything other than a shipping label, the lookup returns nothing
    await t.asService((tx) => tx`update documents set kind = 'receipt' where storage_path = 'documents/2026/abc.pdf'`);
    expect(await t.asService((tx) => orders.labelFileForOrder(tx, id))).toBeNull();
    expect(await t.asService((tx) => orders.labelFileForOrder(tx, "not-a-uuid"))).toBeNull();
  });
});
