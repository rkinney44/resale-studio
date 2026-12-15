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
  it("holds an item with a reason and releases it", async () => {
    const h = await makeItem("Held bag", "E-02-01");
    await expect(t.asUser(fulfill, (tx) => orders.holdItem(tx, h.item_code, { reason: " " }))).rejects.toThrow(/say why/i);
    await t.asUser(fulfill, (tx) => orders.holdItem(tx, h.item_code, { reason: "For Dana, paying Friday", userId: fulfill }));
    const held = await t.asUser(fulfill, (tx) => orders.listHeld(tx));
    expect(held.map((x) => x.item_code)).toEqual([h.item_code]);
    expect(held[0]).toMatchObject({ reason: "For Dana, paying Friday", until: null });
    await expect(t.asUser(fulfill, (tx) => orders.holdItem(tx, h.item_code, { reason: "again" }))).rejects.toThrow(/already on hold/i);
    await expect(t.asUser(fulfill, (tx) => orders.holdItem(tx, made["Blue dress"].item_code, { reason: "nope" }))).rejects.toThrow(/shipped/i);
    await t.asUser(owner, (tx) => tx`insert into listings(item_id, channel_id, status) values (${h.id}, ${ebay}, 'active')`);
    await t.asUser(fulfill, (tx) => orders.releaseItem(tx, h.id));
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${h.id}`))[0].status).toBe("listed"); // back to listed because it still has a live listing
    await expect(t.asUser(fulfill, (tx) => orders.releaseItem(tx, h.id))).rejects.toThrow(/isn't on hold/i);
    const hist = await t.asUser(owner, (tx) => orders.holdHistory(tx, h.id));
    expect(hist.length).toBe(1);
    expect(hist[0]).toMatchObject({ reason: "For Dana, paying Friday", release_reason: "released" });
    expect(hist[0].released_at).not.toBeNull();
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

/** An order of in-stock items on shelves, created by the owner. */
async function makeOrder(names: string[], ext: string, bins?: string[]): Promise<{ id: string; items: Item[] }> {
  const items: Item[] = [];
  for (let n = 0; n < names.length; n++) items.push(await makeItem(names[n], bins?.[n] ?? `K-0${n + 1}-01`));
  const id = (await t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, externalOrderId: ext, lines: items.map((i) => ({ itemId: i.id, grossCents: 2000 })), userId: owner }))).orderId;
  return { id, items };
}
const orderRow = async (id: string) => (await t.asUser(owner, (tx) => tx`select status, shipped_at, delivered_at, buyer, external_order_id, packing_notes, carrier, tracking from orders where id = ${id}`))[0];
const itemStatus = async (id: string) => (await t.asUser(owner, (tx) => tx`select status from items where id = ${id}`))[0].status as string;

describe("order corrections", () => {
  let id: string, items: Item[];
  it("moves forward to delivered, then back one step at a time with a reason, as a fulfillment assistant", async () => {
    ({ id, items } = await makeOrder(["Fix A", "Fix B"], "EB-FIX-1"));
    await t.asUser(fulfill, async (tx) => {
      for (const i of items) await orders.scanPick(tx, i.item_code);
      for (const i of items) await orders.scanPack(tx, id, i.item_code);
      await orders.markPacked(tx, id);
      await orders.markShipped(tx, id, { carrier: "USPS", tracking: "9400" });
      await orders.markDelivered(tx, id);
    });
    expect((await orderRow(id)).status).toBe("delivered");
    expect(await itemStatus(items[0].id)).toBe("shipped");

    await expect(t.asUser(fulfill, (tx) => orders.stepBackOrder(tx, id, "shipped", ""))).rejects.toThrow(/say why/i);
    await expect(t.asUser(assistant, (tx) => orders.stepBackOrder(tx, id, "shipped", "oops"))).rejects.toThrow(/can't change orders/i);
    await expect(t.asUser(fulfill, (tx) => orders.stepBackOrder(tx, id, "delivered", "same step"))).rejects.toThrow(/earlier step/i);
    expect(orders.stepsBack("delivered")).toEqual(["shipped", "packed", "picked", "awaiting_fulfillment"]);
    expect(orders.stepsBack("awaiting_fulfillment")).toEqual([]);
    expect(orders.stepsBack("canceled")).toEqual([]);

    // un-deliver
    expect(await t.asUser(fulfill, (tx) => orders.stepBackOrder(tx, id, "shipped", "Marked delivered by mistake"))).toEqual({ from: "delivered", to: "shipped" });
    let o = await orderRow(id);
    expect(o.status).toBe("shipped"); expect(o.delivered_at).toBeNull(); expect(o.shipped_at).not.toBeNull();
    expect(await itemStatus(items[0].id)).toBe("shipped");

    // un-ship: items go from shipped back to sold
    await t.asUser(fulfill, (tx) => orders.stepBackOrder(tx, id, "packed", "Carrier never picked it up"));
    o = await orderRow(id);
    expect(o.status).toBe("packed"); expect(o.shipped_at).toBeNull();
    expect(await itemStatus(items[0].id)).toBe("sold"); expect(await itemStatus(items[1].id)).toBe("sold");
    expect(o).toMatchObject({ carrier: "USPS", tracking: "9400" }); // kept; she can edit them

    // un-pack: pack scans are cleared, pick scans kept, so Packed needs the scans again
    await t.asUser(fulfill, (tx) => orders.stepBackOrder(tx, id, "picked", "Wrong box"));
    let lines = await t.asUser(fulfill, (tx) => tx`select pick_scanned_at, pack_scanned_at from order_lines where order_id = ${id}`);
    expect(lines.every((l) => l.pick_scanned_at !== null && l.pack_scanned_at === null)).toBe(true);
    expect((await orderRow(id)).status).toBe("picked");
    await expect(t.asUser(fulfill, (tx) => orders.markPacked(tx, id))).rejects.toThrow(/scan/i);

    // un-pick: everything cleared, back on the picking list
    await t.asUser(fulfill, (tx) => orders.stepBackOrder(tx, id, "awaiting_fulfillment", "Put back on the shelf"));
    lines = await t.asUser(fulfill, (tx) => tx`select pick_scanned_at, pack_scanned_at from order_lines where order_id = ${id}`);
    expect(lines.every((l) => l.pick_scanned_at === null && l.pack_scanned_at === null)).toBe(true);
    expect((await orderRow(id)).status).toBe("awaiting_fulfillment");
    expect((await t.asUser(fulfill, (tx) => orders.getPickList(tx))).all.filter((l) => l.order_id === id).length).toBe(2);

    // and forward again works after the corrections
    await t.asUser(fulfill, async (tx) => { for (const i of items) await orders.scanPick(tx, i.item_code); });
    expect((await orderRow(id)).status).toBe("picked");

    // the fulfillment assistant did all of that and still cannot read sales or costs
    expect(await denied(t.asUser(fulfill, (tx) => tx`select * from sales`))).toBe(true);
    expect(await denied(t.asUser(fulfill, (tx) => tx`select * from item_costs`))).toBe(true);
    expect(await denied(t.asUser(fulfill, (tx) => tx`select * from audit_log`))).toBe(true);
    await expect(t.asUser(fulfill, (tx) => tx`update sales set pick_scanned_at = null`)).resolves.toHaveLength(0);
  });

  it("several steps back in one go, and an order packed without picking goes back to Awaiting", async () => {
    const b = await makeOrder(["Fix C"], "EB-FIX-2");
    await t.asUser(fulfill, async (tx) => {
      await orders.scanPack(tx, b.id, b.items[0].item_code); await orders.markPacked(tx, b.id);
      await orders.markShipped(tx, b.id, {});
    });
    // asked for "picked", but it was never scanned off the shelf, so it lands on Awaiting
    expect(await t.asUser(owner, (tx) => orders.stepBackOrder(tx, b.id, "picked", "Start over"))).toEqual({ from: "shipped", to: "awaiting_fulfillment" });
    expect(await itemStatus(b.items[0].id)).toBe("sold");
    const o = await orderRow(b.id);
    expect(o.status).toBe("awaiting_fulfillment"); expect(o.shipped_at).toBeNull();
    // a canceled order can't be stepped anywhere
    await t.asUser(owner, (tx) => orders.cancelOrder(tx, b.id));
    await expect(t.asUser(owner, (tx) => orders.stepBackOrder(tx, b.id, "awaiting_fulfillment", "undo cancel"))).rejects.toThrow(/sale's page/i);
  });

  it("keeps an audit row for every correction and shows them as a plain-language history", async () => {
    const audit = await t.asUser(owner, (tx) => tx`select action, user_id, before, after from audit_log where entity = 'orders' and entity_id = ${id} order by id`);
    const back = audit.filter((a) => a.action === "step_back");
    expect(back.map((a) => [a.after.from, a.after.to, a.after.reason])).toEqual([
      ["delivered", "shipped", "Marked delivered by mistake"], ["shipped", "packed", "Carrier never picked it up"],
      ["packed", "picked", "Wrong box"], ["picked", "awaiting_fulfillment", "Put back on the shelf"],
    ]);
    expect(back.every((a) => a.user_id === fulfill)).toBe(true);
    // the row-level trail has the status before and after for each move, forward and backward
    const moves = audit.filter((a) => a.action === "update" && a.before.status !== a.after.status).map((a) => `${a.before.status}>${a.after.status}`);
    expect(moves).toEqual(["awaiting_fulfillment>picked", "picked>packed", "packed>shipped", "shipped>delivered", "delivered>shipped", "shipped>packed", "packed>picked", "picked>awaiting_fulfillment", "awaiting_fulfillment>picked"]);
    expect(audit[0].action).toBe("insert");
    // item statuses are audited too (existing trigger): shipped back to sold
    const itemAudit = await t.asUser(owner, (tx) => tx`select before, after from audit_log where entity = 'items' and entity_id = ${items[0].id} and action = 'status' order by id`);
    expect(itemAudit.map((a) => `${a.before.status}>${a.after.status}`)).toEqual(["in_stock>sold", "sold>shipped", "shipped>sold"]);

    // the history is readable without money access, names hidden from people who may not see the team
    const asFulfill = await t.asUser(fulfill, (tx) => orders.orderHistory(tx, id));
    const text = asFulfill.flatMap((h) => h.lines);
    expect(text).toContain("Moved back from Shipped to Packed. Reason: Carrier never picked it up");
    expect(text).toContain("Status: Packed to Shipped");
    expect(text[text.length - 1]).toBe("Order created");
    expect(new Set(asFulfill.map((h) => h.who))).toEqual(new Set(["fulfillment_assistant", "A team member"]));
    const asOwner = await t.asUser(owner, (tx) => orders.orderHistory(tx, id));
    expect(asOwner.some((h) => h.who === "fulfillment_assistant")).toBe(true);
    expect(asOwner.some((h) => h.who === "owner")).toBe(true);
    expect(await t.asUser(owner, (tx) => orders.orderHistory(tx, "nope"))).toEqual([]);
  });

  it("edits buyer, order number, ship-by, packing note, carrier and tracking after creation, with history", async () => {
    const r = await t.asUser(owner, (tx) => orders.updateOrderDetails(tx, id, { buyer: " Pat Q ", externalOrderId: "EB-FIX-1B", shipByDate: "2027-01-05", packingNotes: "Gift wrap", carrier: "UPS", tracking: "1Z999" }));
    expect(r.changed.sort()).toEqual(["buyer", "carrier", "external_order_id", "packing_notes", "ship_by_date", "tracking"]);
    expect(await orderRow(id)).toMatchObject({ buyer: "Pat Q", external_order_id: "EB-FIX-1B", packing_notes: "Gift wrap", carrier: "UPS", tracking: "1Z999" });
    const o = (await t.asUser(fulfill, (tx) => orders.getOrder(tx, id)))!;
    expect(o.ship_by_date).toBe("2027-01-05");
    // stored as the end of that day in the business time zone
    expect((await t.asUser(owner, (tx) => tx`select (ship_by at time zone app.tz())::text as local from orders where id = ${id}`))[0].local).toBe("2027-01-05 23:59:00");
    expect((await t.asUser(owner, (tx) => orders.updateOrderDetails(tx, id, { buyer: "Pat Q" }))).changed).toEqual([]); // nothing changed, nothing written
    // order numbers stay unique per marketplace
    await expect(t.asUser(owner, (tx) => orders.updateOrderDetails(tx, id, { externalOrderId: "EB-100" }))).rejects.toThrow(/already in the system/i);
    await expect(t.asUser(owner, (tx) => orders.updateOrderDetails(tx, id, { shipByDate: "next week" }))).rejects.toThrow(/ship-by date/i);
    // a fulfillment assistant fixes tracking and notes, not the buyer or deadline
    await t.asUser(fulfill, (tx) => orders.updateOrderDetails(tx, id, { tracking: "1Z1000", packingNotes: "" }));
    expect(await orderRow(id)).toMatchObject({ tracking: "1Z1000", packing_notes: null, buyer: "Pat Q" });
    await expect(t.asUser(fulfill, (tx) => orders.updateOrderDetails(tx, id, { buyer: "Someone else" }))).rejects.toThrow(/only the owner or a partner/i);
    await expect(t.asUser(assistant, (tx) => orders.updateOrderDetails(tx, id, { tracking: "X" }))).rejects.toThrow(/can't change orders/i);
    await t.asUser(owner, (tx) => orders.updateOrderDetails(tx, id, { shipByDate: "" }));
    expect((await t.asUser(owner, (tx) => orders.getOrder(tx, id)))!.ship_by).toBeNull();

    const lines = (await t.asUser(owner, (tx) => orders.orderHistory(tx, id))).flatMap((h) => h.lines);
    expect(lines).toContain("Buyer: blank to “Pat Q”");
    expect(lines).toContain("Order number: “EB-FIX-1” to “EB-FIX-1B”");
    expect(lines).toContain("Tracking number: “1Z999” to “1Z1000”");
    expect(lines).toContain("Packing note: “Gift wrap” to blank");
    expect(lines.some((l) => /^Ship by: none to Jan 5, 2027$/.test(l))).toBe(true);
    expect(lines.some((l) => /^Ship by: Jan 5, 2027 to none$/.test(l))).toBe(true);
  });

  it("removes an item from an unshipped order (it is available again) and adds one", async () => {
    const c = await makeOrder(["Swap out", "Stays"], "EB-FIX-3");
    let other = "";
    // "Swap out" was also live on Poshmark when it sold, so a take-down was raised
    await t.asUser(owner, (tx) => orders.cancelOrder(tx, c.id));
    const d = await t.asUser(owner, async (tx) => {
      other = (await tx`insert into listings(item_id, channel_id, status) values (${c.items[0].id}, ${poshmark}, 'active') returning id`)[0].id;
      await tx`update items set status = 'listed' where id = ${c.items[0].id}`;
      return (await orders.createManualOrder(tx, { channelId: ebay, externalOrderId: "EB-FIX-4", lines: c.items.map((i) => ({ itemId: i.id, grossCents: 1800 })), userId: owner })).orderId;
    });
    expect((await t.asUser(owner, (tx) => tx`select status from listings where id = ${other}`))[0].status).toBe("delist_needed");
    const sale = (await t.asUser(owner, (tx) => tx`select id from sales where order_id = ${d} and item_id = ${c.items[0].id} and status = 'completed'`))[0].id;
    await expect(t.asUser(fulfill, (tx) => orders.removeOrderItem(tx, d, sale))).rejects.toThrow(/money access/i);
    await t.asUser(fulfill, (tx) => orders.scanPick(tx, c.items[1].item_code)); // the other line is picked; the order waits on the first

    const r = await t.asUser(owner, (tx) => orders.removeOrderItem(tx, d, sale, "Buyer changed their mind on one"));
    expect(r).toEqual({ orderCanceled: false, itemCode: c.items[0].item_code });
    await t.asUser(owner, async (tx) => {
      expect((await tx`select status from sales where id = ${sale}`)[0].status).toBe("canceled");
      expect((await tx`select status, sold_at from items where id = ${c.items[0].id}`)[0]).toMatchObject({ status: "listed", sold_at: null }); // its Poshmark listing is live again
      expect((await tx`select status from listings where id = ${other}`)[0].status).toBe("active");
      expect((await tx`select status from tasks where listing_id = ${other} and kind = 'delist'`)[0].status).toBe("dismissed");
      expect((await tx`select status from orders where id = ${d}`)[0].status).toBe("picked"); // everything left on it is picked
      expect((await tx`select count(*)::int as n from v_sale_profit where order_id = ${d}`)[0].n).toBe(1);
    });
    expect((await t.asUser(fulfill, (tx) => orders.getOrder(tx, d)))!.lines.map((l) => l.item_code)).toEqual([c.items[1].item_code]);
    await expect(t.asUser(owner, (tx) => orders.removeOrderItem(tx, d, sale))).rejects.toThrow(/already removed/i);

    // add a different item: a new sale on the same order; the picked order needs picking again
    const extra = await makeItem("Added later", "K-09-01");
    await expect(t.asUser(fulfill, (tx) => orders.addOrderItem(tx, d, { code: extra.item_code, grossCents: 900 }))).rejects.toThrow(/money access/i);
    const add = await t.asUser(owner, (tx) => orders.addOrderItem(tx, d, { code: extra.item_code, grossCents: 900, userId: owner }));
    expect(add).toMatchObject({ itemCode: extra.item_code, movedBack: true });
    await t.asUser(owner, async (tx) => {
      expect((await tx`select order_id, channel_id, gross_cents, status from sales where id = ${add.saleId}`)[0]).toMatchObject({ order_id: d, channel_id: ebay, gross_cents: 900, status: "completed" });
      expect((await tx`select status from orders where id = ${d}`)[0].status).toBe("awaiting_fulfillment");
      expect((await tx`select count(*)::int as n from orders where external_order_id = 'EB-FIX-4'`)[0].n).toBe(1);
    });
    await expect(t.asUser(owner, (tx) => orders.addOrderItem(tx, d, { code: extra.item_code, grossCents: 900 }))).rejects.toThrow(/already sold/i);
    const lines = (await t.asUser(fulfill, (tx) => orders.orderHistory(tx, d))).flatMap((h) => h.lines);
    expect(lines).toContain(`${c.items[0].item_code} taken off this order. Reason: Buyer changed their mind on one`);
    expect(lines).toContain(`${extra.item_code} added to this order`);

    // removing every item cancels the order; a shipped order can't have items removed or added
    const e = await makeOrder(["Only one"], "EB-FIX-5");
    const only = (await t.asUser(owner, (tx) => tx`select id from sales where order_id = ${e.id}`))[0].id;
    expect((await t.asUser(owner, (tx) => orders.removeOrderItem(tx, e.id, only))).orderCanceled).toBe(true);
    expect((await orderRow(e.id)).status).toBe("canceled");
    expect(await itemStatus(e.items[0].id)).toBe("in_stock");
    const f = await makeOrder(["Gone already"], "EB-FIX-6");
    await t.asUser(fulfill, async (tx) => { await orders.scanPack(tx, f.id, f.items[0].item_code); await orders.markPacked(tx, f.id); await orders.markShipped(tx, f.id, {}); });
    const shipped = (await t.asUser(owner, (tx) => tx`select id from sales where order_id = ${f.id}`))[0].id;
    await expect(t.asUser(owner, (tx) => orders.removeOrderItem(tx, f.id, shipped))).rejects.toThrow(/already shipped/i);
    await expect(t.asUser(owner, (tx) => orders.addOrderItem(tx, f.id, { code: e.items[0].item_code, grossCents: 100 }))).rejects.toThrow(/already shipped/i);
  });

  it("sorts the picking list the way a person reads bin codes", async () => {
    const g = await makeOrder(["Bin ten", "Bin two", "Bin one-three"], "EB-FIX-7", ["N-10", "N-2", "N-1-3"]);
    const list = (await t.asUser(fulfill, (tx) => orders.getPickList(tx))).shelved.filter((l) => l.order_id === g.id);
    expect(list.map((l) => l.location_code)).toEqual(["N-1-3", "N-2", "N-10"]);
    expect((await t.asUser(fulfill, (tx) => orders.getOrder(tx, g.id)))!.lines.map((l) => l.location_code)).toEqual(["N-1-3", "N-2", "N-10"]);
    await t.asUser(owner, (tx) => orders.cancelOrder(tx, g.id));
  });
});

describe("holds", () => {
  const taskRows = (itemId: string) => t.asUser(owner, (tx) => tx`select kind, status, urgency, title, listing_id from tasks where item_id = ${itemId} and kind in ('pause_listing','resume_listing','update_quantity','delist') order by created_at, kind`);

  it("a hold on a listed item raises a pause-this-listing to-do; lifting it clears the to-do", async () => {
    const h = await makeItem("Listed and held", "H-01-01");
    const listing = await t.asUser(owner, async (tx) => {
      await tx`update items set status = 'listed' where id = ${h.id}`;
      return (await tx`insert into listings(item_id, channel_id, status) values (${h.id}, ${poshmark}, 'active') returning id`)[0].id as string;
    });
    await expect(t.asUser(fulfill, (tx) => orders.holdItem(tx, h.item_code, { reason: "For the Saturday show", until: "2020-01-01" }))).rejects.toThrow(/in the past/i);
    await expect(t.asUser(fulfill, (tx) => orders.holdItem(tx, h.item_code, { reason: "For the Saturday show", until: "soon" }))).rejects.toThrow(/last day/i);
    const r = await t.asUser(fulfill, (tx) => orders.holdItem(tx, h.item_code, { reason: "For the Saturday show", until: "2099-01-01", userId: fulfill }));
    expect(r.listingTasks).toBe(1);
    expect(await itemStatus(h.id)).toBe("reserved");
    let tasks = await taskRows(h.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ kind: "pause_listing", status: "open", urgency: "urgent", listing_id: listing });
    expect(tasks[0].title).toBe(`Pause or remove the Poshmark listing: ${h.item_code} is on hold`);
    const hold = (await t.asUser(owner, (tx) => orders.activeHold(tx, h.id)))!;
    expect(hold).toMatchObject({ reason: "For the Saturday show", until: "2099-01-01", placed_by_name: "fulfillment_assistant" });
    expect(orders.describeHold(hold)).toBe("For the Saturday show, until Jan 1, 2099");
    expect((await t.asUser(assistant, (tx) => orders.holdsFor(tx, [h.id])))[h.id]).toMatchObject({ reason: "For the Saturday show", placed_by_name: null }); // names aren't shown to everyone

    await t.asUser(assistant, (tx) => orders.releaseItem(tx, h.id));
    expect(await itemStatus(h.id)).toBe("listed");
    tasks = await taskRows(h.id);
    expect(tasks.map((x) => [x.kind, x.status])).toEqual([["pause_listing", "dismissed"]]); // never paused, so nothing to turn back on
    expect(await t.asUser(owner, (tx) => orders.activeHold(tx, h.id))).toBeNull();
  });

  it("refuses to sell a held item, and sells it anyway only with a typed reason that is kept", async () => {
    const h = await makeItem("Held then sold", "H-02-01");
    const listing = await t.asUser(owner, async (tx) => {
      await tx`update items set status = 'listed' where id = ${h.id}`;
      return (await tx`insert into listings(item_id, channel_id, status) values (${h.id}, ${poshmark}, 'active') returning id`)[0].id as string;
    });
    await t.asUser(owner, (tx) => orders.holdItem(tx, h.item_code, { reason: "Promised to Lee", userId: owner }));
    const found = await t.asUser(owner, (tx) => orders.findSellableItem(tx, h.item_code));
    expect(found.hold).toMatchObject({ reason: "Promised to Lee" });

    await expect(t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, externalOrderId: "EB-HOLD-1", lines: [{ itemId: h.id, grossCents: 5000 }] })))
      .rejects.toThrow(new RegExp(`${h.item_code} is on hold \\(Promised to Lee\\)\\. Release the hold first, or choose "Sell it anyway" and say why\\.`));
    await expect(t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, externalOrderId: "EB-HOLD-1", lines: [{ itemId: h.id, grossCents: 5000, overrideHoldReason: " " }] }))).rejects.toThrow(/on hold/i);
    // refused means nothing happened: no order, still held
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from orders where external_order_id = 'EB-HOLD-1'`))[0].n).toBe(0);
    expect(await itemStatus(h.id)).toBe("reserved");
    // adding it to an existing order is refused the same way
    const base = await makeOrder(["Hold base"], "EB-HOLD-0");
    await expect(t.asUser(owner, (tx) => orders.addOrderItem(tx, base.id, { code: h.item_code, grossCents: 5000 }))).rejects.toThrow(/on hold/i);

    const r = await t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, externalOrderId: "EB-HOLD-1", lines: [{ itemId: h.id, grossCents: 5000, overrideHoldReason: "Lee backed out, sold to the next buyer" }], userId: owner }));
    expect(r).toMatchObject({ sales: 1, holdOverrides: 1, delistTasks: 1 });
    expect(await itemStatus(h.id)).toBe("sold");
    const hist = await t.asUser(owner, (tx) => orders.holdHistory(tx, h.id));
    expect(hist[0]).toMatchObject({ reason: "Promised to Lee", release_reason: "Sold anyway: Lee backed out, sold to the next buyer" });
    expect((await t.asUser(owner, (tx) => tx`select released_by from item_holds where item_id = ${h.id}`))[0].released_by).toBe(owner);
    expect((await t.asUser(fulfill, (tx) => orders.orderHistory(tx, r.orderId))).flatMap((x) => x.lines))
      .toContain(`${h.item_code} was on hold and was sold anyway. Reason: Lee backed out, sold to the next buyer`);
    // the pause to-do is replaced by the take-down that core.recordSale raised
    const tasks = await taskRows(h.id);
    expect(tasks.map((x) => [x.kind, x.status]).sort()).toEqual([["delist", "open"], ["pause_listing", "dismissed"]]);
    expect((await t.asUser(owner, (tx) => tx`select status from listings where id = ${listing}`))[0].status).toBe("delist_needed");
  });

  it("an item set aside without a hold record (a live show reservation) is still refused, and the override is recorded", async () => {
    const h = await makeItem("Show reserved", "H-03-01");
    await t.asUser(owner, (tx) => tx`update items set status = 'reserved' where id = ${h.id}`);
    expect((await t.asUser(owner, (tx) => orders.listHeld(tx))).find((x) => x.id === h.id)).toMatchObject({ reason: "Set aside (no reason recorded)" });
    await expect(t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, lines: [{ itemId: h.id, grossCents: 100 }] }))).rejects.toThrow(/on hold/i);
    await t.asUser(owner, (tx) => orders.createManualOrder(tx, { channelId: ebay, lines: [{ itemId: h.id, grossCents: 100, overrideHoldReason: "Sold in person" }] }));
    expect((await t.asUser(owner, (tx) => orders.holdHistory(tx, h.id)))[0]).toMatchObject({ release_reason: "Sold anyway: Sold in person" });
  });

  it("lifts holds whose last day has passed, from the scheduled job's privileged connection", async () => {
    const a = await makeItem("Expired hold", "H-04-01"), b = await makeItem("Still held", "H-04-02"), c = await makeItem("Open ended", "H-04-03");
    await t.asUser(owner, async (tx) => {
      await orders.holdItem(tx, a.item_code, { reason: "Until last week", until: "2099-01-01", userId: owner });
      await orders.holdItem(tx, b.item_code, { reason: "Until far away", until: "2099-01-01", userId: owner });
      await orders.holdItem(tx, c.item_code, { reason: "No end date", userId: owner });
    });
    // today is still inside the hold: nothing happens. "Through that day" means the day itself is still held.
    await t.asService((tx) => tx`update item_holds set until = app.today() where item_id = ${a.id}`);
    expect(await t.asService((tx) => orders.releaseExpiredHolds(tx))).toBe(0);
    await t.asService((tx) => tx`update item_holds set until = app.today() - 1 where item_id = ${a.id}`);
    expect(await t.asService((tx) => orders.releaseExpiredHolds(tx))).toBe(1);
    expect(await itemStatus(a.id)).toBe("in_stock");
    expect(await itemStatus(b.id)).toBe("reserved"); expect(await itemStatus(c.id)).toBe("reserved");
    expect((await t.asUser(owner, (tx) => orders.holdHistory(tx, a.id)))[0]).toMatchObject({ release_reason: "expired" });
    expect(await t.asService((tx) => orders.releaseExpiredHolds(tx))).toBe(0);
    await t.asUser(owner, async (tx) => { await orders.releaseItem(tx, b.id); await orders.releaseItem(tx, c.id); });
  });

  it("after she paused a listing for a hold, lifting the hold asks her to turn it back on", async () => {
    const listings = await import("@/server/listings");
    const h = await makeItem("Paused for hold", "H-05-01");
    const listing = await t.asUser(owner, async (tx) => {
      await tx`update items set status = 'listed' where id = ${h.id}`;
      const id = (await tx`insert into listings(item_id, channel_id, status) values (${h.id}, ${poshmark}, 'active') returning id`)[0].id as string;
      await orders.holdItem(tx, h.item_code, { reason: "Photos for a feature", userId: owner });
      return id;
    });
    const pause = (await t.asUser(fulfill, (tx) => listings.listUpdateTasks(tx))).find((x) => x.listing_id === listing)!;
    expect(pause).toMatchObject({ kind: "pause_listing", channel_name: "Poshmark", change_to: "Pause or remove this listing until the hold is lifted." });
    await t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, pause.id, fulfill));
    expect((await t.asUser(owner, (tx) => tx`select paused_at from listings where id = ${listing}`))[0].paused_at).not.toBeNull();
    await t.asUser(fulfill, (tx) => orders.releaseItem(tx, h.id));
    const resume = (await t.asUser(fulfill, (tx) => listings.listUpdateTasks(tx))).find((x) => x.listing_id === listing)!;
    expect(resume).toMatchObject({ kind: "resume_listing", urgency: "normal", change_to: "Turn this listing back on." });
    await t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, resume.id, fulfill));
    expect((await t.asUser(owner, (tx) => tx`select paused_at from listings where id = ${listing}`))[0].paused_at).toBeNull();
    expect((await t.asUser(fulfill, (tx) => listings.listUpdateTasks(tx))).filter((x) => x.listing_id === listing)).toEqual([]);
  });
});
