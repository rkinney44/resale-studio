import { beforeAll, describe, expect, it } from "vitest";
import { denied, testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let orders: typeof import("@/server/orders");
let fulfill: typeof import("@/server/fulfill");
let owner: string, packer: string;
let product: string, sizeM: string, sizeL: string;
let mUnits: { id: string; item_code: string }[], lUnit: { id: string; item_code: string };
let whatnot: string;

/** Units of a product's size, each in its own bin. */
async function units(variantId: string, bins: string[]) {
  return t.asUser(owner, async (tx) => {
    const out: { id: string; item_code: string }[] = [];
    for (const bin of bins) {
      const loc = (await tx`select id from locations where code = ${bin}`)[0]?.id ?? (await tx`insert into locations(code, kind) values (${bin}, 'bin') returning id`)[0].id;
      const [it] = await core.createItems(tx, { count: 1, quickName: "unit", locationId: loc, userId: owner });
      await tx`update items set product_id = ${product}, variant_id = ${variantId} where id = ${it.id}`;
      await core.setItemCost(tx, it.id, 900, "verified", owner);
      out.push(it);
    }
    return out;
  });
}
/** A sale of "one of these" (no unit chosen), on its own order. */
const sellOne = (variantId: string, ref: string) => t.asUser(owner, (tx) => core.recordSale(tx, { productId: product, variantId, channelId: whatnot, grossCents: 3000, externalRef: ref, order: { externalOrderId: ref }, userId: owner }));
const lineOf = (saleId: string) => t.asUser(packer, async (tx) => (await tx`select item_id, pick_scanned_at, pack_scanned_at from order_lines where sale_id = ${saleId}`)[0]);

beforeAll(async () => {
  t = await testDb("fulfill");
  core = await import("@/server/core"); orders = await import("@/server/orders"); fulfill = await import("@/server/fulfill");
  owner = await t.makeUser("owner"); packer = await t.makeUser("fulfillment_assistant");
  await t.asUser(owner, async (tx) => {
    whatnot = (await tx`select id from channels where key = 'whatnot'`)[0].id;
    product = (await tx`insert into products (name, brand) values ('Wrap Dress', 'Lulus') returning id`)[0].id;
    sizeM = (await tx`insert into variants (product_id, size, color) values (${product}, 'M', 'Sage') returning id`)[0].id;
    sizeL = (await tx`insert into variants (product_id, size, color) values (${product}, 'L', 'Sage') returning id`)[0].id;
  });
  mUnits = await units(sizeM, ["A-10", "A-2", "A-2-1", "B-1", "B-3"]); // the first three are fine; B-1 and B-3 become held / damaged
  [lUnit] = await units(sizeL, ["C-1"]);
});

describe("scan-to-assign at picking", () => {
  let sale: { saleId: string; orderId: string | null };

  it("the fulfillment assistant cannot see money, but sees the line with every bin that holds a matching unit, in natural order", async () => {
    sale = await sellOne(sizeM, "WN-1");
    expect(await denied(t.asUser(packer, (tx) => tx`select id from sales`))).toBe(true);
    expect(await denied(t.asUser(packer, (tx) => tx`select cost_cents from item_costs`))).toBe(true);
    const lines = await t.asUser(packer, (tx) => fulfill.pickLines(tx, { orderId: sale.orderId }));
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatchObject({ bound: false, itemCode: null, size: "M", color: "Sage", matching: 5 });
    expect(lines[0].bins.map((b) => b.code)).toEqual(["A-2", "A-2-1", "A-10", "B-1", "B-3"]);
  });

  it("refuses the wrong product and offers the 'record is wrong' path", async () => {
    const r = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, lUnit.item_code));
    expect(r).toMatchObject({ result: "wrong", canOverride: true });
    expect((r as { message: string }).message).toMatch(/needs Sage \/ M Wrap Dress/);
    expect((await lineOf(sale.saleId)).item_id).toBeNull();
  });

  it("refuses held, damaged, uninspected returned and sold units with the reason", async () => {
    await t.asUser(owner, (tx) => orders.holdItem(tx, mUnits[3].item_code, { reason: "For Dana", userId: owner }));
    await t.asUser(owner, (tx) => tx`update items set status = 'damaged' where id = ${mUnits[4].id}`);
    const held = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[3].item_code));
    expect(held).toMatchObject({ result: "refused" }); expect((held as { message: string }).message).toMatch(/on hold \(For Dana\)/);
    const dmg = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[4].item_code));
    expect((dmg as { message: string }).message).toMatch(/damaged/);
    await t.asUser(owner, (tx) => tx`update items set status = 'returned' where id = ${mUnits[4].id}`);
    const ret = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[4].item_code));
    expect((ret as { message: string }).message).toMatch(/return and hasn't been checked/);
    // a unit sold on another order
    const other = await t.asUser(owner, (tx) => core.recordSale(tx, { itemId: mUnits[0].id, channelId: whatnot, grossCents: 3000, order: { externalOrderId: "WN-OTHER" }, userId: owner }));
    const sold = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[0].item_code));
    expect((sold as { message: string }).message).toMatch(/already sold on another order/);
    await t.asUser(owner, (tx) => core.cancelSale(tx, other.saleId));
    expect((await lineOf(sale.saleId)).item_id).toBeNull();
  });

  it("Packed is blocked while a line has no unit", async () => {
    await expect(t.asUser(packer, (tx) => orders.markPacked(tx, sale.orderId!))).rejects.toThrow(/specific item chosen/);
    expect(await t.asUser(packer, (tx) => fulfill.packReady(tx, sale.orderId!))).toEqual({ ready: false, unbound: 1, unscanned: 0, total: 1 });
  });

  it("binds the scanned unit for good, as the fulfillment assistant, and a repeat scan changes nothing", async () => {
    const r = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[1].item_code, { userId: packer }));
    expect(r).toMatchObject({ result: "ok", bound: true, mismatch: false, orderComplete: true, done: 1, total: 1 });
    const l = await lineOf(sale.saleId);
    expect(l.item_id).toBe(mUnits[1].id); expect(l.pick_scanned_at).not.toBeNull();
    const again = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[1].item_code));
    expect(again).toMatchObject({ result: "already" });
    const s = await t.asUser(owner, (tx) => tx`select s.item_id, s.cogs_cents, i.status, o.status as order_status from sales s join items i on i.id = s.item_id join orders o on o.id = s.order_id where s.id = ${sale.saleId}`);
    expect(s[0]).toMatchObject({ item_id: mUnits[1].id, cogs_cents: 900, status: "sold", order_status: "picked" });
    // another unit of the same size is now refused: the line already has its unit
    const second = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[2].item_code));
    expect(second).toMatchObject({ result: "wrong", canOverride: false });
  });

  it("the pack step: only the bound unit is accepted, and Packed goes through once it is scanned", async () => {
    const wrong = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[2].item_code, { stage: "pack" }));
    expect(wrong.result).toBe("wrong");
    await expect(t.asUser(packer, (tx) => orders.markPacked(tx, sale.orderId!))).rejects.toThrow(/Scan/);
    const ok = await t.asUser(packer, (tx) => fulfill.pickScan(tx, sale.orderId!, mUnits[1].item_code, { stage: "pack" }));
    expect(ok).toMatchObject({ result: "ok", orderComplete: true });
    expect((await t.asUser(packer, (tx) => fulfill.packReady(tx, sale.orderId!))).ready).toBe(true);
    await t.asUser(packer, (tx) => orders.markPacked(tx, sale.orderId!));
    expect((await t.asUser(packer, (tx) => tx`select status from orders where id = ${sale.orderId}`))[0].status).toBe("packed");
  });

  it("un-picks before shipping: the unit goes back and the line waits again", async () => {
    const s2 = await sellOne(sizeM, "WN-2");
    await t.asUser(packer, (tx) => fulfill.pickScan(tx, s2.orderId!, mUnits[2].item_code));
    expect((await lineOf(s2.saleId)).item_id).toBe(mUnits[2].id);
    const r = await t.asUser(packer, (tx) => fulfill.unpick(tx, s2.saleId));
    expect(r.itemCode).toBe(mUnits[2].item_code);
    const l = await lineOf(s2.saleId);
    expect(l).toMatchObject({ item_id: null, pick_scanned_at: null });
    expect((await t.asUser(packer, (tx) => tx`select status from items where id = ${mUnits[2].id}`))[0].status).toBe("in_stock");
    expect((await t.asUser(packer, (tx) => tx`select status from orders where id = ${s2.orderId}`))[0].status).toBe("awaiting_fulfillment");
    // from the picking list, without knowing the order: the scan finds the waiting line
    const p = await t.asUser(packer, (tx) => fulfill.pickListScan(tx, mUnits[2].item_code));
    expect(p).toMatchObject({ result: "ok", bound: true, orderId: s2.orderId });
  });

  it("'it's the right item, the record is wrong' binds anyway and raises a review item for the owner", async () => {
    const s3 = await sellOne(sizeL, "WN-3");
    const [spare] = await units(sizeM, ["D-1"]);
    const r = await t.asUser(packer, (tx) => fulfill.pickScan(tx, s3.orderId!, spare.item_code, { allowMismatch: true }));
    expect(r).toMatchObject({ result: "ok", bound: true, mismatch: true });
    const ex = await t.asUser(owner, (tx) => tx`select kind, status from finance_exceptions where sale_id = ${s3.saleId}`);
    expect(ex).toEqual([{ kind: "unit_mismatch", status: "open" }]);
  });

  it("a line sold for one specific item only accepts that item", async () => {
    const s4 = await t.asUser(owner, (tx) => core.recordSale(tx, { itemId: lUnit.id, channelId: whatnot, grossCents: 2000, order: { externalOrderId: "WN-4" }, userId: owner }));
    const lines = await t.asUser(packer, (tx) => fulfill.pickLines(tx, { orderId: s4.orderId }));
    expect(lines[0]).toMatchObject({ bound: true, itemCode: lUnit.item_code, bins: [{ code: "C-1", count: 1 }] });
    const [other] = await units(sizeL, ["C-2"]);
    expect((await t.asUser(packer, (tx) => fulfill.pickScan(tx, s4.orderId!, other.item_code))).result).toBe("wrong");
    expect((await t.asUser(packer, (tx) => fulfill.pickScan(tx, s4.orderId!, lUnit.item_code))).result).toBe("ok");
    expect((await t.asUser(packer, (tx) => fulfill.pickScan(tx, s4.orderId!, "not a label"))).result).toBe("not_item");
  });
});
