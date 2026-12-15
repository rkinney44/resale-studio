import { beforeAll, describe, expect, it } from "vitest";
import { testDb } from "./helpers";
import { estimateFees, type ChannelFees } from "@/server/core";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let live: typeof import("@/server/live");
let wn: typeof import("@/server/whatnot");
let owner: string, partner: string, assistant: string;
let whatnot: string, ebay: string;
let items: { id: string; item_code: string }[];
let showId: string;

const FEES: ChannelFees = { fee_percent_bp: 800, processing_percent_bp: 290, processing_fixed_cents: 30, fees_verified: true };
const COSTS = [1000, 2000, null, 500, 1500, 800]; // the third item's cost is unknown

beforeAll(async () => {
  t = await testDb("live");
  core = await import("@/server/core"); live = await import("@/server/live"); wn = await import("@/server/whatnot");
  owner = await t.makeUser("owner"); partner = await t.makeUser("partner"); assistant = await t.makeUser("inventory_assistant");
  await t.asUser(owner, async (tx) => {
    whatnot = (await tx`update channels set fee_percent_bp = 800, processing_percent_bp = 290, processing_fixed_cents = 30, fees_verified = true, enabled = true where key = 'whatnot' returning id`)[0].id;
    ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
    items = await core.createItems(tx, { count: 6, quickName: "Show piece", condition: "good", userId: owner });
    for (let n = 0; n < items.length; n++) {
      await tx`update items set quick_name = ${`Show piece ${n + 1}`} where id = ${items[n].id}`;
      if (COSTS[n] !== null) await core.setItemCost(tx, items[n].id, COSTS[n], "verified", owner);
    }
  });
});

const queue = (fin = true) => t.asUser(owner, (tx) => live.getQueue(tx, showId, { fin }));
const codes = async () => (await queue()).map((q) => q.itemCode);
const sid = async (n: number) => (await queue()).find((q) => q.itemId === items[n].id)!.showItemId;
const brute = (ch: ChannelFees, cost: number) => { for (let p = 0; ; p++) { const f = estimateFees(ch, p); if (p - f.marketplace - f.processing - cost >= 0) return p; } };

describe("break-even price", () => {
  it("is exact for known fee settings", () => {
    // 8% + 2.9% + 30c on a $10.00 cost: at $11.55 fees are 92 + 33 + 30 = $1.55, leaving exactly $10.00; at $11.54 it's one cent short
    expect(live.breakEvenCents(FEES, 1000)).toBe(1155);
    const at = (p: number) => { const f = estimateFees(FEES, p); return p - f.marketplace - f.processing; };
    expect(at(1155)).toBe(1000); expect(at(1154)).toBe(999);
    expect(live.breakEvenCents(FEES, 0)).toBe(0);
    expect(live.breakEvenCents(FEES, null)).toBeNull(); // unknown cost stays unknown
    expect(live.breakEvenCents({ fee_percent_bp: 0, processing_percent_bp: 0, processing_fixed_cents: 0, fees_verified: false }, 1234)).toBe(1234);
    expect(live.breakEvenCents(null, 1234)).toBe(1234);
    expect(live.breakEvenCents({ fee_percent_bp: 9000, processing_percent_bp: 1000, processing_fixed_cents: 0, fees_verified: true }, 100)).toBeNull();
    expect(live.feesAreSet({ fee_percent_bp: 0, processing_percent_bp: 0, processing_fixed_cents: 0, fees_verified: false })).toBe(false);
    expect(live.feesAreSet(FEES)).toBe(true);
  });
  it("always matches a cent-by-cent search", () => {
    const settings: ChannelFees[] = [FEES, { fee_percent_bp: 1000, processing_percent_bp: 0, processing_fixed_cents: 0, fees_verified: true }, { fee_percent_bp: 1295, processing_percent_bp: 349, processing_fixed_cents: 49, fees_verified: true },
      { fee_percent_bp: 5000, processing_percent_bp: 3000, processing_fixed_cents: 1, fees_verified: true }, { fee_percent_bp: 1, processing_percent_bp: 1, processing_fixed_cents: 0, fees_verified: true }];
    for (const ch of settings) for (const cost of [1, 2, 7, 49, 99, 100, 333, 999, 1000, 1001, 2499, 12345, 99999])
      expect(live.breakEvenCents(ch, cost), `${JSON.stringify(ch)} cost ${cost}`).toBe(brute(ch, cost));
    // fees that take almost everything: still exact
    const greedy: ChannelFees = { fee_percent_bp: 5000, processing_percent_bp: 4999, processing_fixed_cents: 1, fees_verified: true };
    for (const cost of [1, 7, 49]) expect(live.breakEvenCents(greedy, cost), `greedy cost ${cost}`).toBe(brute(greedy, cost));
  });
});

describe("planning a show", () => {
  it("creates a Whatnot show by default", async () => {
    showId = await t.asUser(owner, (tx) => live.createShow(tx, { title: "  Friday night closet clear-out ", scheduledAt: "2026-12-18T19:00:00-06:00" }));
    const s = await t.asUser(owner, (tx) => live.getShow(tx, showId));
    expect(s).toMatchObject({ title: "Friday night closet clear-out", status: "planning", channel_id: whatnot, channel_key: "whatnot" });
    await expect(t.asUser(owner, (tx) => live.createShow(tx, { title: "  " }))).rejects.toThrow(/name/);
    await expect(t.asUser(owner, (tx) => live.setReady(tx, showId, true))).rejects.toThrow(/at least one item/);
    await expect(t.asUser(assistant, (tx) => live.createShow(tx, { title: "Not allowed" }))).rejects.toThrow(); // owner and partner only
  });
  it("numbers items 1, 2, 3 as they are added, by scan or from a list", async () => {
    const r = await t.asUser(owner, (tx) => live.addItems(tx, showId, items.slice(0, 4).map((i) => i.id)));
    expect(r).toEqual({ added: 4, skipped: [] });
    const byScan = await t.asUser(owner, (tx) => live.addByCode(tx, showId, items[4].item_code.toLowerCase().replace("-0000", "-")));
    expect(byScan).toMatchObject({ itemCode: items[4].item_code, already: false });
    expect((await t.asUser(owner, (tx) => live.addByCode(tx, showId, items[4].item_code))).already).toBe(true);
    await expect(t.asUser(owner, (tx) => live.addByCode(tx, showId, "A-03-02"))).rejects.toThrow(/item label/);
    expect((await t.asUser(owner, (tx) => live.addItems(tx, showId, [items[0].id]))).added).toBe(0); // no doubles
    const q = await queue();
    expect(q.map((x) => x.position)).toEqual([1, 2, 3, 4, 5]);
    expect(q.map((x) => x.lotNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(q.map((x) => x.itemCode)).toEqual(items.slice(0, 5).map((i) => i.item_code));
  });
  it("reorders with up, down and move-to, then renumbers the labels to match", async () => {
    const c = items.map((i) => i.item_code);
    await t.asUser(owner, async (tx) => live.nudgeItem(tx, showId, await sid(2), "up"));
    expect(await codes()).toEqual([c[0], c[2], c[1], c[3], c[4]]);
    await t.asUser(owner, async (tx) => live.nudgeItem(tx, showId, await sid(0), "up")); // already first: stays put
    expect(await codes()).toEqual([c[0], c[2], c[1], c[3], c[4]]);
    await t.asUser(owner, async (tx) => live.moveItem(tx, showId, await sid(4), 1));
    expect(await codes()).toEqual([c[4], c[0], c[2], c[1], c[3]]);
    await t.asUser(owner, async (tx) => live.moveItem(tx, showId, await sid(4), 99)); // past the end: goes last
    await t.asUser(owner, async (tx) => live.nudgeItem(tx, showId, await sid(3), "down"));
    expect(await codes()).toEqual([c[0], c[2], c[1], c[4], c[3]]);
    let q = await queue();
    expect(q.map((x) => x.position)).toEqual([1, 2, 3, 4, 5]);
    expect(q.map((x) => x.lotNumber)).toEqual([1, 3, 2, 5, 4]); // labels keep their numbers until she asks
    expect(await t.asUser(owner, (tx) => live.renumber(tx, showId))).toBe(5);
    q = await queue();
    expect(q.map((x) => x.lotNumber)).toEqual([1, 2, 3, 4, 5]);
    // removing one closes the gap in the order; the next item added gets the next free label number
    await t.asUser(owner, async (tx) => live.removeItem(tx, showId, await sid(4)));
    await t.asUser(owner, (tx) => live.addItems(tx, showId, [items[5].id, items[4].id]));
    await t.asUser(owner, (tx) => live.renumber(tx, showId));
    q = await queue();
    expect(q.map((x) => x.itemCode)).toEqual([c[0], c[2], c[1], c[3], c[5], c[4]]);
    expect(q.map((x) => x.lotNumber)).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it("shows cost, break-even and expected profit privately, and never invents a starting bid", async () => {
    let q = await queue();
    const first = q[0], unknown = q.find((x) => x.itemId === items[2].id)!;
    expect(first.money).toMatchObject({ costCents: 1000, breakEvenCents: 1155, feesSet: true, ruleStartBidCents: null, expectedProfitCents: null });
    expect(first.startBidCents).toBeNull();
    expect(unknown.money).toMatchObject({ costCents: null, costStatus: "unknown", breakEvenCents: null, expectedProfitCents: null });
    await t.asUser(owner, (tx) => live.setBids(tx, showId, first.showItemId, { startBidCents: 500, plannedPriceCents: 2500 }));
    await t.asUser(owner, async (tx) => {
      await tx`insert into price_rules (name, floor_cents, multiple_of_cost_bp) values ('Everything', 300, 30000)`;
      await tx`insert into price_rules (name, brand, floor_cents) values ('Some other brand', 'Nobody', 9900)`;
    });
    expect(await t.asUser(owner, (tx) => live.applyRuleBids(tx, showId))).toBe(5); // only the blank ones
    q = await queue();
    expect(q[0].startBidCents).toBe(500);
    expect(q[1].startBidCents).toBe(300);
    expect(q[0].money).toMatchObject({ ruleName: "Everything", ruleStartBidCents: 300, rulePriceCents: 3000 });
    // $25.00 planned: fees 8% = 2.00, 2.9% = 0.73 (72.5 rounds up), + 0.30 -> 3.03; minus $10.00 cost
    expect(q[0].money!.expectedProfitCents).toBe(2500 - 200 - 73 - 30 - 1000);
    expect(q[2].money!.expectedProfitCents).toBe(300 - 24 - 9 - 30 - 2000); // at the starting bid when no planned price: a loss, shown as one
    expect(q[1].money!.expectedProfitCents).toBeNull(); // cost unknown: no guess
    // someone who can't see money gets the queue with no private numbers at all
    const plain = await t.asUser(partner, (tx) => live.getQueue(tx, showId, { fin: false }));
    expect(plain.length).toBe(6); expect(plain.every((x) => x.money === null)).toBe(true);
    await expect(t.asUser(partner, (tx) => live.getQueue(tx, showId, { fin: true }))).resolves.toSatisfy((rows: Awaited<ReturnType<typeof live.getQueue>>) => rows.every((r) => r.money?.costCents == null));
  });
  it("suggests older photographed pieces and searches the shelf", async () => {
    const extra = await t.asUser(owner, async (tx) => {
      const made = await core.createItems(tx, { count: 2, quickName: "Corduroy blazer", userId: owner });
      await tx`insert into photos (item_id, storage_path) values (${made[0].id}, 'photos/x/1.jpg')`;
      return made;
    });
    const s = await t.asUser(owner, (tx) => live.suggestItems(tx, showId));
    expect(s.map((x) => x.item_code)).toEqual([extra[0].item_code]); // has a photo and isn't queued yet
    const found = await t.asUser(owner, (tx) => live.searchInventory(tx, showId, "corduroy"));
    expect(found.map((x) => x.item_code).sort()).toEqual(extra.map((x) => x.item_code).sort());
    expect((await t.asUser(owner, (tx) => live.searchInventory(tx, showId, "Show piece"))).length).toBe(0); // already in the show
  });
  it("exports the show queue as a Whatnot file in show order with label numbers", async () => {
    const r = await t.asUser(owner, (tx) => wn.buildExport(tx, { showId, type: "auction", category: "Women's Fashion", shippingProfile: "8-11 oz" }));
    const c = items.map((i) => i.item_code);
    const col = (name: string) => r.rows.map((row) => row[r.headers.indexOf(name)]);
    expect(col("SKU")).toEqual([c[0], c[2], c[1], c[3], c[5], c[4]]);
    expect(col("Title")[0]).toBe("#1 Show piece 1"); expect(col("Title")[5]).toBe("#6 Show piece 5");
    expect(col("Price")).toEqual(["5", "3", "3", "3", "3", "3"]);
    await t.asUser(owner, (tx) => live.setReady(tx, showId, true));
    expect((await t.asUser(owner, (tx) => live.getShow(tx, showId)))!.status).toBe("ready");
  });
});

describe("during the show", () => {
  const salesOf = (n: number) => t.asUser(owner, (tx) => tx`select * from sales where item_id = ${items[n].id} order by created_at`);
  it("recording a sale creates it right away with estimated fees and reserves the item", async () => {
    const r = await t.asUser(owner, async (tx) => live.markSold(tx, showId, await sid(0), { priceCents: 2200, buyer: "sam_b", orderRef: null, userId: owner, fin: true }));
    expect(r).toMatchObject({ pendingSale: false, repeated: false }); expect(r.saleId).toBeTruthy();
    const s = await salesOf(0);
    expect(s.length).toBe(1);
    expect(s[0]).toMatchObject({ gross_cents: 2200, show_id: showId, channel_id: whatnot, fees_estimated: true, marketplace_fee_cents: 176, processing_fee_cents: 64 + 30, cogs_cents: 1000, status: "completed" });
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${items[0].id}`))[0].status).toBe("sold");
    expect((await t.asUser(owner, (tx) => live.getShow(tx, showId)))!.status).toBe("live");
    const o = await t.asUser(owner, (tx) => tx`select show_id, buyer, status from orders where id = ${s[0].order_id}`);
    expect(o[0]).toMatchObject({ show_id: showId, buyer: "sam_b", status: "awaiting_fulfillment" }); // already in the packing queue
  });
  it("the same item can't be sold a second time, anywhere", async () => {
    await expect(t.asUser(owner, (tx) => core.recordSale(tx, { itemId: items[0].id, channelId: ebay, grossCents: 3000 }))).rejects.toThrow(/already sold/i);
    await expect(t.asUser(owner, async (tx) => live.markSold(tx, showId, await sid(0), { priceCents: 9900, fin: true }))).rejects.toThrow(/already marked sold/i);
    // a retry of the very same tap (flaky wifi) is accepted quietly and changes nothing
    const again = await t.asUser(owner, async (tx) => live.markSold(tx, showId, await sid(0), { priceCents: 2200, fin: true }));
    expect(again.repeated).toBe(true);
    expect((await salesOf(0)).length).toBe(1);
    // an item that sold on another site while queued is refused, and the show line stays unsold
    await t.asUser(owner, (tx) => core.recordSale(tx, { itemId: items[4].id, channelId: ebay, grossCents: 1000, marketplaceFeeCents: 0, processingFeeCents: 0 }));
    await expect(t.asUser(owner, async (tx) => live.markSold(tx, showId, await sid(4), { priceCents: 1000, fin: true }))).rejects.toThrow(/already sold/i);
    expect((await queue()).find((x) => x.itemId === items[4].id)!.result).toBe("queued");
  });
  it("records unsold and skipped, and a mistaken sale can be undone", async () => {
    await t.asUser(owner, async (tx) => live.markResult(tx, showId, await sid(1), "unsold"));
    await t.asUser(owner, async (tx) => live.markResult(tx, showId, await sid(3), "skipped"));
    await t.asUser(owner, async (tx) => live.markSold(tx, showId, await sid(5), { priceCents: 100, fin: true }));
    await t.asUser(owner, async (tx) => live.undoSold(tx, showId, await sid(5), { fin: true }));
    const q = await queue();
    expect(q.find((x) => x.itemId === items[5].id)).toMatchObject({ result: "queued", soldPriceCents: null, itemStatus: "in_stock" });
    expect((await salesOf(5)).map((s) => s.status)).toEqual(["canceled"]); // kept for the record, not deleted
    await t.asUser(owner, async (tx) => live.markSold(tx, showId, await sid(5), { priceCents: 1800, orderRef: "777002", fin: true })); // and it can sell again
    expect((await salesOf(5)).map((s) => s.status)).toEqual(["canceled", "completed"]);
    await expect(t.asUser(owner, async (tx) => live.markResult(tx, showId, await sid(5), "unsold"))).rejects.toThrow(/marked sold/);
  });
  it("a partner who can't see money can still run the show: the item is held and the owner records the sale later", async () => {
    const r = await t.asUser(partner, async (tx) => live.markSold(tx, showId, await sid(2), { priceCents: 1500, buyer: "jo", userId: partner, fin: false }));
    expect(r).toEqual({ saleId: null, pendingSale: true, repeated: false });
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${items[2].id}`))[0].status).toBe("reserved");
    expect((await salesOf(2)).length).toBe(0);
    const pend = await t.asUser(owner, (tx) => live.pendingSales(tx, showId));
    expect(pend.map((p) => p.item_code)).toEqual([items[2].item_code]);
    const done = await t.asUser(owner, (tx) => live.recordPendingSales(tx, showId, owner));
    expect(done).toEqual({ recorded: 1, problems: [] });
    expect((await salesOf(2))[0]).toMatchObject({ gross_cents: 1500, show_id: showId, fees_estimated: true, cogs_cents: null });
    expect((await t.asUser(owner, (tx) => live.recordPendingSales(tx, showId, owner))).recorded).toBe(0);
  });
  it("keeps private running totals from the one definition of profit", async () => {
    const tot = await t.asUser(owner, (tx) => live.runTotals(tx, showId));
    expect(tot).toMatchObject({ sold: 3, unsold: 1, remaining: 2, revenueCents: 2200 + 1800 + 1500, profitUnknown: 1 });
    const known = await t.asUser(owner, (tx) => tx`select coalesce(sum(profit_cents),0)::bigint as p from v_sale_profit where show_id = ${showId}`);
    expect(tot.profitCents).toBe(Number(known[0].p));
  });
});

describe("after the show", () => {
  const showSales = () => t.asUser(owner, (tx) => tx`select s.*, i.item_code from sales s join items i on i.id = s.item_id where s.show_id = ${showId} and s.status = 'completed' order by i.item_code`);
  let report: string;

  it("ending the show returns unsold items to available inventory", async () => {
    await t.asUser(owner, (tx) => tx`update items set status = 'processing' where id = ${items[3].id}`); // e.g. it was pulled for the show table
    const r = await t.asUser(owner, (tx) => live.endShow(tx, showId));
    expect(r).toEqual({ unsold: 2, sold: 3 }); // the skipped one and the one never reached; one was already marked unsold
    const q = await queue();
    for (const n of [1, 3, 4]) expect(q.find((x) => x.itemId === items[n].id)!.result, `item ${n}`).toBe("unsold");
    expect(q.find((x) => x.itemId === items[1].id)!.itemStatus).toBe("in_stock");
    expect(q.find((x) => x.itemId === items[3].id)!.itemStatus).toBe("in_stock");
    expect(q.find((x) => x.itemId === items[4].id)!.itemStatus).toBe("sold"); // sold on eBay meanwhile: not put back on the shelf
    expect((await t.asUser(owner, (tx) => live.getShow(tx, showId)))!.status).toBe("ended");
    await expect(t.asUser(owner, async (tx) => live.markSold(tx, showId, await sid(1), { priceCents: 500, fin: true }))).rejects.toThrow(/over/);
    expect(await t.asUser(owner, (tx) => live.packingCount(tx, showId))).toBe(3);
  });

  it("reconciling with Whatnot's file updates fees on the existing sales without duplicating them", async () => {
    const before = await showSales();
    expect(before.length).toBe(3);
    const head = "order_id,transaction_type,listing_title,sku,quantity_sold,buyer_name,original_item_price,coupon_cost,seller_shipping_charge,commission_fee,commission_tax,processing_fee,processing_fee_tax,ledger_transaction_id";
    const lot = (n: number) => n; // label numbers after renumbering: item0=#1, item2=#2, item5=#5
    report = [head,
      `777001,ORDER_EARNINGS,#${lot(1)} Show piece 1,${items[0].item_code},1,sam_b,22.00,0,0,1.76,0,0.94,0,LT-1`,      // matched by item number
      `777002,ORDER_EARNINGS,#${lot(2)} Show piece 3,,1,jo,16.00,0,0,1.28,0.05,0.76,0,LT-2`,                             // no SKU: matched by the show label number; price differs from what was typed live
      `777002,ORDER_EARNINGS,#${lot(5)} Show piece 6,${items[5].item_code},1,jo,18.00,0,1.10,1.44,0,0.82,0,LT-3`,        // same Whatnot order as the line above
      `777003,ORDER_EARNINGS,Giveaway add-on,,1,zed,3.00,0,0,0.24,0,0.39,0,LT-4`,                                         // nothing to match
    ].join("\r\n");
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: report, showId }));
    expect(p.rows.map((r) => [r.state, r.matchedBy])).toEqual([["update_sale", "item_number"], ["update_sale", "show_label"], ["update_sale", "item_number"], ["unmatched", null]]);
    expect(p.rows[1].priceDiffersCents).toBe(1500);
    expect((await showSales()).every((s) => s.fees_estimated)).toBe(true); // preview changed nothing

    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: report, showId, userId: owner, confirmed: true }));
    expect(r).toMatchObject({ created: 0, updated: 3, duplicates: 0, unmatched: 1, failed: 0 });
    expect(r.priceDifferences).toEqual([{ row: 2, itemCode: items[2].item_code, recordedCents: 1500, fileCents: 1600, used: false }]);
    // the difference is never applied silently: it waits in Needs review with a "Use Whatnot's number" action
    const diff = (await t.asUser(owner, (tx) => wn.needsReview(tx, { fin: true }))).find((x) => x.kind === "price_difference")!;
    expect(diff.actions).toContain("use_price");
    expect(diff.detail).toMatch(/\$15\.00.*\$16\.00/);
    const after = await showSales();
    expect(after.length).toBe(3);
    expect(after.map((s) => s.id).sort()).toEqual(before.map((s) => s.id).sort()); // the same sales, not new ones
    const of = (n: number) => after.find((s) => s.item_code === items[n].item_code)!;
    expect(of(0)).toMatchObject({ gross_cents: 2200, marketplace_fee_cents: 176, processing_fee_cents: 94, fees_estimated: false, external_ref: "777001" });
    expect(of(2)).toMatchObject({ gross_cents: 1500, marketplace_fee_cents: 133, processing_fee_cents: 76, fees_estimated: false, external_ref: "777002" }); // price left as recorded, flagged for review
    expect(of(5)).toMatchObject({ gross_cents: 1800, marketplace_fee_cents: 144, processing_fee_cents: 82, shipping_cost_cents: 110, fees_estimated: false, external_ref: "777002" });
    // the two lines of Whatnot order 777002 end up on one order to pack; the placeholder is retired
    expect(of(2).order_id).toBe(of(5).order_id);
    const orders = await t.asUser(owner, (tx) => tx`select external_order_id, status, buyer from orders where show_id = ${showId} order by external_order_id nulls last`);
    expect(orders.map((o) => [o.external_order_id, o.status])).toEqual([["777001", "awaiting_fulfillment"], ["777002", "awaiting_fulfillment"], [null, "canceled"], [null, "canceled"]]);
    const si = await t.asUser(owner, (tx) => tx`select external_order_ref, buyer from show_items where show_id = ${showId} and item_id = ${items[2].id}`);
    expect(si[0]).toMatchObject({ external_order_ref: "777002", buyer: "jo" });
    expect(await t.asUser(owner, (tx) => live.packingCount(tx, showId))).toBe(2);
    // the packing list for the show: two boxes, the second with both of jo's pieces; visible without access to money
    const boxes = await t.asUser(partner, (tx) => live.showOrders(tx, showId));
    expect(boxes.map((b) => [b.external_order_id, b.buyer, b.items.length])).toEqual([["777001", "sam_b", 1], ["777002", "jo", 2]]);
    expect(boxes[1].items).toEqual([`${items[2].item_code} Show piece 3`, `${items[5].item_code} Show piece 6`]);
  });

  it("reconciling twice changes nothing more", async () => {
    const before = await showSales();
    const p = await t.asUser(owner, (tx) => wn.previewSalesImport(tx, { text: report, showId }));
    expect(p.rows.map((r) => r.state)).toEqual(["duplicate", "duplicate", "duplicate", "unmatched"]);
    const r = await t.asUser(owner, (tx) => wn.commitSalesImport(tx, { text: report, showId, userId: owner, confirmed: true }));
    expect(r).toMatchObject({ created: 0, updated: 0, duplicates: 3, unmatched: 1 });
    const strip = (rows: Record<string, unknown>[]) => rows.map((s) => ({ id: s.id, g: s.gross_cents, m: s.marketplace_fee_cents, p: s.processing_fee_cents, sh: s.shipping_cost_cents, o: s.order_id, e: s.external_ref, f: s.fees_estimated }));
    expect(strip(await showSales())).toEqual(strip(before));
    // applying the same real numbers directly is also harmless
    await t.asUser(owner, (tx) => wn.applyActualsToSale(tx, before[0].id, { marketplaceFeeCents: before[0].marketplace_fee_cents, processingFeeCents: before[0].processing_fee_cents, externalOrderId: before[0].external_ref }));
    expect(strip(await showSales())).toEqual(strip(before));
  });

  it("show profitability equals the sum of v_sale_profit and says why it is provisional", async () => {
    const p = await t.asUser(owner, (tx) => live.showProfit(tx, showId));
    const v = await t.asUser(owner, (tx) => tx`select * from v_sale_profit where show_id = ${showId}`);
    const sum = (k: string) => v.reduce((n, r) => n + Number(r[k] ?? 0), 0);
    expect(v.length).toBe(3);
    expect(p).toMatchObject({ sales: 3, revenueCents: sum("net_revenue_cents"), feesCents: sum("fees_cents"), shippingCostCents: sum("shipping_cost_cents"), costCents: sum("cogs_cents"), profitCents: sum("profit_cents") });
    expect(p.revenueCents).toBe(2200 + 1500 + 1800);
    expect(p.feesCents).toBe(176 + 94 + 133 + 76 + 144 + 82);
    expect(p.profitCents).toBe((2200 - 176 - 94 - 1000) + (1800 - 144 - 82 - 110 - 800)); // the item with unknown cost adds nothing rather than a guess
    expect(p).toMatchObject({ unknownCostSales: 1, estimatedFeeSales: 0, provisional: true });
    expect(p.reasons.join(" ")).toMatch(/no cost yet/);
    // once the cost is known the show is final
    await t.asUser(owner, (tx) => core.setItemCost(tx, items[2].id, 600, "verified", owner));
    const final = await t.asUser(owner, (tx) => live.showProfit(tx, showId));
    // still provisional: the price difference from the report is waiting in Needs review (see the next test)
    expect(final.unknownCostSales).toBe(0); expect(final.provisional).toBe(true); expect(final.reasons.join(" ")).toMatch(/Needs review/);
    expect(final.profitCents).toBe(p.profitCents + (1500 - 133 - 76 - 600));
  });

  it("shows the reports' completeness and applies Whatnot's price only when she chooses it", async () => {
    const p = await t.asUser(owner, (tx) => live.showProfit(tx, showId));
    // the open price difference is a review item tied to one of the show's sales, so the show isn't complete yet
    expect(p.completeness.status).toBe("incomplete");
    expect(p.completeness.reasons.join(" ")).toMatch(/review list/);
    const before = await t.asUser(owner, (tx) => tx`select gross_cents::int from sales where item_id = ${items[2].id} and status = 'completed'`);
    expect(before[0].gross_cents).toBe(1500); // nothing changed by itself
    const diff = (await t.asUser(owner, (tx) => wn.needsReview(tx, { fin: true }))).find((x) => x.kind === "price_difference")!;
    await t.asUser(owner, (tx) => wn.useWhatnotPrice(tx, diff.exceptionId!, owner));
    const after = await t.asUser(owner, (tx) => tx`select id, gross_cents::int from sales where item_id = ${items[2].id} and status = 'completed'`);
    expect(after[0].gross_cents).toBe(1600);
    const why = await t.asUser(owner, (tx) => tx`select reason from corrections where entity = 'sales' and entity_id = ${after[0].id}::text order by created_at desc limit 1`);
    expect(why[0].reason).toMatch(/Used Whatnot's number/);
    await expect(t.asUser(owner, (tx) => wn.useWhatnotPrice(tx, diff.exceptionId!, owner))).rejects.toThrow(/already taken care of/);
    const done = await t.asUser(owner, (tx) => live.showProfit(tx, showId));
    expect(done.completeness.status).toBe("verified");
    expect(done.provisional).toBe(false);
  });

  it("closes out the show", async () => {
    await t.asUser(owner, (tx) => live.markReconciled(tx, showId));
    expect((await t.asUser(owner, (tx) => live.getShow(tx, showId)))!.status).toBe("reconciled");
    const list = await t.asUser(owner, (tx) => live.listShows(tx));
    expect(list.find((s) => s.id === showId)).toMatchObject({ item_count: 6, sold_count: 3 });
    const fresh = await t.asUser(owner, (tx) => live.createShow(tx, { title: "Next one" }));
    await expect(t.asUser(owner, (tx) => live.markReconciled(tx, fresh))).rejects.toThrow(/End the show first/);
  });
});
