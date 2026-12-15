import { beforeAll, describe, expect, it } from "vitest";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let aging: typeof import("@/server/aging");
let owner: string, assistant: string;
const DAY = 86400000;
const now = new Date();
const byAge: Record<number, string> = {};
let product: string, ebay: string;

beforeAll(async () => {
  t = await testDb("aging");
  core = await import("@/server/core"); aging = await import("@/server/aging");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  await t.asUser(owner, async (tx) => {
    product = (await tx`insert into products(name, brand, category, suggested_price_cents) values ('Slip Skirt','Aritzia','Skirts', 3600) returning id`)[0].id;
    ebay = (await tx`update channels set fee_percent_bp = 800, processing_percent_bp = 290, processing_fixed_cents = 30 where key = 'ebay' returning id`)[0].id;
    for (const age of [0, 30, 31, 60, 61, 90, 91, 180, 181, 365, 366, 900]) {
      const it = (await core.createItems(tx, { count: 1, productId: product, userId: owner }))[0];
      await tx`update items set received_at = ${new Date(now.getTime() - age * DAY)} where id = ${it.id}`;
      byAge[age] = it.id;
    }
  });
});

describe("aging buckets", () => {
  it("builds the default ranges", () => {
    expect(aging.makeBuckets(aging.DEFAULT_EDGES).map((b) => [b.key, b.from, b.to, b.label])).toEqual([
      ["0", 0, 30, "0 to 30 days"], ["31", 31, 60, "31 to 60 days"], ["61", 61, 90, "61 to 90 days"],
      ["91", 91, 180, "91 to 180 days"], ["181", 181, 365, "181 to 365 days"], ["366", 366, null, "Over 365 days"]]);
  });
  it("puts day 30 and day 31, and day 365 and day 366, on the right sides of the line", async () => {
    const ages = await t.asUser(owner, (tx) => tx`select id, age_days from v_items`);
    for (const [age, id] of Object.entries(byAge)) expect(ages.find((a) => a.id === id)!.age_days).toBe(Number(age));
    const s = await t.asUser(owner, (tx) => aging.agingSummary(tx, true));
    expect(s.map((b) => b.count)).toEqual([2, 2, 2, 2, 2, 2]);
    const buckets = await t.asUser(owner, (tx) => aging.getBuckets(tx));
    const inBucket = async (key: string) => (await t.asUser(owner, (tx) => aging.agedItems(tx, { bucket: buckets.find((b) => b.key === key)! }, true))).map((i) => i.id).sort();
    expect(await inBucket("0")).toEqual([byAge[0], byAge[30]].sort());
    expect(await inBucket("31")).toEqual([byAge[31], byAge[60]].sort());
    expect(await inBucket("181")).toEqual([byAge[181], byAge[365]].sort());
    expect(await inBucket("366")).toEqual([byAge[366], byAge[900]].sort());
  });
  it("shows known cost per range to financial users and no cost at all to others", async () => {
    await t.asUser(owner, async (tx) => { await core.setItemCost(tx, byAge[366], 1200, "verified", owner); await core.setItemCost(tx, byAge[30], 800, "estimated", owner); });
    const s = await t.asUser(owner, (tx) => aging.agingSummary(tx, true));
    expect(s[5].cost).toEqual({ knownCents: 1200, unknownUnits: 1 });
    expect(s[0].cost).toEqual({ knownCents: 800, unknownUnits: 1 });
    const floor = await t.asUser(assistant, (tx) => aging.agingSummary(tx, false));
    expect(floor.map((b) => b.count)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(JSON.stringify(floor)).not.toMatch(/cost|cents/i);
    const items = await t.asUser(assistant, (tx) => aging.agedItems(tx, {}, false));
    expect(items.length).toBe(12); expect("cost_cents" in items[0]).toBe(false);
  });
  it("uses the seeded recommended actions and lets the owner change them", async () => {
    let s = await t.asUser(owner, (tx) => aging.agingSummary(tx, false));
    expect(s.map((b) => b.action)).toEqual(["list", "update_description", "review_price", "markdown", "live_show", "bundle"]);
    await t.asUser(owner, (tx) => aging.saveAgingConfig(tx, { actions: { "0": "list", "31": "review_price", "61": "markdown", "91": "live_show", "181": "wholesale", "366": "donate" } }));
    s = await t.asUser(owner, (tx) => aging.agingSummary(tx, false));
    expect(s.map((b) => b.action)).toEqual(["list", "review_price", "markdown", "live_show", "wholesale", "donate"]);
    await expect(t.asUser(owner, (tx) => aging.saveAgingConfig(tx, { actions: { "0": "burn_it" } }))).rejects.toThrow(/Choose an idea/);
    await expect(t.asUser(assistant, (tx) => aging.saveAgingConfig(tx, { actions: { "0": "list" } }))).rejects.toThrow();
  });
  it("follows changed day ranges", async () => {
    await t.asUser(owner, (tx) => aging.saveAgingConfig(tx, { edges: [45, 120] }));
    const s = await t.asUser(owner, (tx) => aging.agingSummary(tx, false));
    expect(s.map((b) => [b.label, b.count])).toEqual([["0 to 45 days", 3], ["46 to 120 days", 4], ["Over 120 days", 5]]);
    expect(s.map((b) => b.action)).toEqual(["list", "review_price", "live_show"]); // each range inherits the nearest earlier choice
    await t.asUser(owner, (tx) => aging.saveAgingConfig(tx, { edges: aging.DEFAULT_EDGES }));
  });
});

describe("actions never change a price or publish anything without approval", () => {
  let draft: string, live: string;
  it("a markdown on a draft listing is only a proposal until approved", async () => {
    await t.asUser(owner, async (tx) => {
      draft = (await tx`insert into listings(item_id, status, price_cents) values (${byAge[181]}, 'draft', 4000) returning id`)[0].id;
      live = (await tx`insert into listings(item_id, channel_id, status, price_cents, min_price_cents) values (${byAge[365]}, ${ebay}, 'active', 5000, 4500) returning id`)[0].id;
      await tx`update items set status = 'listed' where id = ${byAge[365]}`;
    });
    const r = await t.asUser(assistant, (tx) => aging.proposeMarkdown(tx, [byAge[181], byAge[365], byAge[900]], 2500));
    expect(r).toEqual({ proposals: 1, marketplaceTasks: 1, noListing: 1, noPrice: 0, notAvailable: 0 });
    const prices = await t.asUser(owner, (tx) => tx`select id, price_cents, status from listings order by created_at`);
    expect(prices.map((p) => [p.price_cents, p.status])).toEqual([[4000, "draft"], [5000, "active"]]); // nothing changed
    const props = await t.asUser(owner, (tx) => aging.openProposals(tx));
    const p = props.find((x) => x.kind === "markdown_proposal")!;
    expect([p.from_cents, p.to_cents]).toEqual([4000, 3000]);
    const ext = props.find((x) => x.kind === "update_price")!;
    expect(ext.title).toMatch(/^Update price on eBay/);
    expect([ext.from_cents, ext.to_cents]).toEqual([5000, 4500]); // 25% off would be 3750, but her lowest price is 4500
    // someone who isn't the owner can't approve
    await expect(t.asUser(assistant, (tx) => aging.resolveProposal(tx, p.id, "approve", assistant))).rejects.toThrow(/Only the owner/);
    expect((await t.asUser(owner, (tx) => tx`select price_cents from listings where id = ${draft}`))[0].price_cents).toBe(4000);
    expect((await t.asUser(owner, (tx) => aging.resolveProposal(tx, p.id, "approve", owner))).applied).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select price_cents from listings where id = ${draft}`))[0].price_cents).toBe(3000);
    await expect(t.asUser(owner, (tx) => aging.resolveProposal(tx, p.id, "approve", owner))).rejects.toThrow(/already handled/);
  });
  it("a live listing is never changed by the app: it becomes a to-do, and the price follows only after she says she changed it", async () => {
    expect((await t.asUser(owner, (tx) => tx`select price_cents, status from listings where id = ${live}`))[0]).toEqual({ price_cents: 5000, status: "active" });
    const ext = (await t.asUser(owner, (tx) => aging.openProposals(tx))).find((x) => x.kind === "update_price")!;
    await t.asUser(owner, (tx) => aging.resolveProposal(tx, ext.id, "approve", owner));
    expect((await t.asUser(owner, (tx) => tx`select price_cents, status from listings where id = ${live}`))[0]).toEqual({ price_cents: 4500, status: "active" });
    // a declined suggestion changes nothing
    await t.asUser(owner, (tx) => tx`update listings set min_price_cents = null where id = ${live}`);
    await t.asUser(owner, (tx) => aging.proposeMarkdown(tx, [byAge[365]], 1000));
    const again = (await t.asUser(owner, (tx) => aging.openProposals(tx)))[0];
    expect((await t.asUser(owner, (tx) => aging.resolveProposal(tx, again.id, "decline", owner))).applied).toBe(false);
    expect((await t.asUser(owner, (tx) => tx`select price_cents from listings where id = ${live}`))[0].price_cents).toBe(4500);
    await expect(t.asUser(owner, (tx) => aging.proposeMarkdown(tx, [byAge[365]], 9500))).rejects.toThrow(/between 1% and 90%/);
  });
  it("adds items to a show that is still being planned, once", async () => {
    const { planning, ended } = await t.asUser(owner, async (tx) => ({
      planning: (await tx`insert into shows(title, status) values ('Friday Finds', 'planning') returning id`)[0].id as string,
      ended: (await tx`insert into shows(title, status) values ('Last Week', 'ended') returning id`)[0].id as string,
    }));
    expect(await t.asUser(owner, (tx) => aging.addToShow(tx, [byAge[366], byAge[900]], planning))).toEqual({ added: 2, alreadyThere: 0, notAvailable: 0 });
    expect(await t.asUser(owner, (tx) => aging.addToShow(tx, [byAge[366], byAge[91]], planning))).toEqual({ added: 1, alreadyThere: 1, notAvailable: 0 });
    const line = await t.asUser(owner, (tx) => tx`select position, result from show_items where show_id = ${planning} order by position`);
    expect(line.map((l) => [l.position, l.result])).toEqual([[1, "queued"], [2, "queued"], [3, "queued"]]);
    await expect(t.asUser(owner, (tx) => aging.addToShow(tx, [byAge[91]], ended))).rejects.toThrow(/already started or finished/);
    await expect(t.asUser(assistant, (tx) => aging.addToShow(tx, [byAge[180]], planning))).rejects.toThrow();
  });
  it("creates bundle and follow-up to-dos, and only offers a return when the purchase allows it", async () => {
    const b = await t.asUser(assistant, (tx) => aging.createBundleTask(tx, [byAge[61], byAge[90]]));
    expect(b.items).toBe(2);
    await expect(t.asUser(assistant, (tx) => aging.createBundleTask(tx, [byAge[61]]))).rejects.toThrow(/at least two/);
    await t.asUser(owner, async (tx) => {
      const ok = (await tx`insert into purchase_lots(merchandise_cents, return_eligible, return_deadline) values (1000, true, current_date + 3) returning id`)[0].id;
      const closed = (await tx`insert into purchase_lots(merchandise_cents, return_eligible, return_deadline) values (1000, true, current_date - 1) returning id`)[0].id;
      await tx`update items set lot_id = ${ok} where id = ${byAge[0]}`;
      await tx`update items set lot_id = ${closed} where id = ${byAge[31]}`;
    });
    const items = await t.asUser(owner, (tx) => aging.agedItems(tx, { ids: [byAge[0], byAge[31], byAge[60]] }, true));
    expect(Object.fromEntries(items.map((i) => [i.id, i.return_ok]))).toEqual({ [byAge[0]]: true, [byAge[31]]: false, [byAge[60]]: false });
    expect((await t.asUser(owner, (tx) => aging.createActionTask(tx, [byAge[0]], "return_supplier"))).items).toBe(1);
    await expect(t.asUser(owner, (tx) => aging.createActionTask(tx, [byAge[0], byAge[31]], "return_supplier"))).rejects.toThrow(/can't go back/);
  });
  it("marks items donated only for the owner, keeps the record, and raises a take-down for anything still live", async () => {
    await expect(t.asUser(assistant, (tx) => aging.markGone(tx, [byAge[900]], "donated", assistant))).rejects.toThrow(/Only the owner/);
    const r = await t.asUser(owner, (tx) => aging.markGone(tx, [byAge[900], byAge[365]], "donated", owner));
    expect(r).toEqual({ changed: 2, delistTasks: 1, notAvailable: 0 });
    const rows = await t.asUser(owner, (tx) => tx`select i.status, c.cost_status from items i join item_costs c on c.item_id = i.id where i.id in ${tx([byAge[900], byAge[365]])}`);
    expect(rows.map((x) => x.status)).toEqual(["donated", "donated"]);
    expect((await t.asUser(owner, (tx) => tx`select status from listings where id = ${live}`))[0].status).toBe("delist_needed");
    expect((await t.asUser(owner, (tx) => tx`select urgency from tasks where kind = 'delist' and listing_id = ${live}`))[0].urgency).toBe("urgent");
    expect((await t.asUser(owner, (tx) => aging.agingSummary(tx, false))).map((b) => b.count)).toEqual([2, 2, 2, 2, 1, 1]);
    // already gone: nothing happens twice
    expect((await t.asUser(owner, (tx) => aging.markGone(tx, [byAge[900]], "disposed", owner))).changed).toBe(0);
  });
});

describe("liquidation scenario math", () => {
  const fees = { fee_percent_bp: 800, processing_percent_bp: 290, processing_fixed_cents: 30, fees_verified: true };
  const items = [{ cost_cents: 1000, price_cents: 4000 }, { cost_cents: null, price_cents: 2000 }, { cost_cents: 500, price_cents: null }];
  it("percent of current price, with fees and shipping", () => {
    // item 1: 2000 - (160 + 58 + 30) - 450 = 1302. item 2: 1000 - (80 + 29 + 30) - 450 = 411. item 3 has no price: left out.
    expect(aging.liquidationScenario(items, { label: "Live show", mode: "percent", percentBp: 5000, fees, shippingPerItemCents: 450 })).toEqual({
      label: "Live show", units: 2, unitsNoPrice: 1, knownCostCents: 1000, unknownCostUnits: 1,
      revenueCents: 3000, feesCents: 387, shippingCents: 900, recoveryCents: 1713, profitCents: 302, recoveryPctBp: 13020 });
  });
  it("a flat price per item, like a wholesale lot", () => {
    expect(aging.liquidationScenario(items, { label: "Wholesale", mode: "price", priceCents: 1500 })).toEqual({
      label: "Wholesale", units: 3, unitsNoPrice: 0, knownCostCents: 1500, unknownCostUnits: 1,
      revenueCents: 4500, feesCents: 0, shippingCents: 0, recoveryCents: 4500, profitCents: 1500, recoveryPctBp: 20000 });
  });
  it("donating recovers nothing and the loss is the known cost", () => {
    expect(aging.liquidationScenario(items, { label: "Donate", mode: "price", priceCents: 0, fees })).toMatchObject({ revenueCents: 0, feesCents: 0, recoveryCents: 0, profitCents: -1500, recoveryPctBp: 0 });
  });
  it("says nothing about profit when no cost is known", () => {
    expect(aging.liquidationScenario([{ cost_cents: null, price_cents: 1000 }], { label: "x", mode: "percent", percentBp: 10000 })).toMatchObject({ recoveryCents: 1000, profitCents: null, recoveryPctBp: null });
  });
  it("reads real items with their current price and cost", async () => {
    const real = await t.asUser(owner, (tx) => aging.agedItems(tx, { ids: [byAge[181], byAge[30], byAge[60]] }, true));
    const byId = Object.fromEntries(real.map((i) => [i.id, [i.cost_cents, i.price_cents]]));
    expect(byId[byAge[181]]).toEqual([null, 3000]);  // approved markdown on its draft listing
    expect(byId[byAge[30]]).toEqual([800, 3600]);    // no listing: the product's suggested price
    const r = aging.liquidationScenario(real, { label: "eBay", mode: "percent", percentBp: 10000, fees });
    expect(r.revenueCents).toBe(3000 + 3600 + 3600); expect(r.knownCostCents).toBe(800); expect(r.unknownCostUnits).toBe(2);
  });
});

// Wave 2: lists are paged in the database and every count is of the whole set.
describe("paging and totals on Move It Along", () => {
  it("pages a range without repeats, shows the real total, and stays stable when something arrives mid-way", async () => {
    await t.asUser(owner, async (tx) => { await core.createItems(tx, { count: 120, productId: product, userId: owner }); });
    const buckets = await t.asUser(owner, (tx) => aging.agingSummary(tx, false));
    const first = buckets[0];                        // 0 to 30 days: the 120 new pieces plus whatever the tests above left in the range
    expect(first.count).toBeGreaterThanOrEqual(120);
    expect(await t.asUser(owner, (tx) => aging.agedItemsTotal(tx, { bucket: first }))).toBe(first.count);
    const seen: string[] = [];
    let after: string | null = null, pages = 0;
    do {
      const page: Awaited<ReturnType<typeof aging.agedItemsPage>> = await t.asUser(owner, (tx) => aging.agedItemsPage(tx, { bucket: first, after }, false));
      expect(page.total).toBe(first.count + (pages === 0 ? 0 : 1)); // always the whole range as it stands, never the page: one more once the newcomer arrives
      expect(page.items.length).toBeLessThanOrEqual(aging.AGED_PAGE);
      seen.push(...page.items.map((i) => i.id));
      if (pages === 0) await t.asUser(owner, async (tx) => { await core.createItems(tx, { count: 1, productId: product, userId: owner }); }); // a new piece arrives while she is on page 1
      after = page.next; pages++;
    } while (after && pages < 20);
    expect(new Set(seen).size).toBe(seen.length);    // no piece shown twice
    expect(seen.length).toBe(first.count + 1);       // every piece that was there, plus the newcomer at the end
    expect(pages).toBe(Math.ceil((first.count + 1) / aging.AGED_PAGE));
    expect((await t.asUser(owner, (tx) => aging.agedItemsPage(tx, { bucket: first, after: "garbage" }, false))).items).toHaveLength(aging.AGED_PAGE);
  });

  it("the what-if calculator works on the whole chosen set and reports its true size", async () => {
    const buckets = await t.asUser(owner, (tx) => aging.agingSummary(tx, true));
    const set = await t.asUser(owner, (tx) => aging.scenarioItems(tx, { bucket: buckets[0] }));
    expect(set.total).toBe(buckets[0].count);
    expect(set.items).toHaveLength(buckets[0].count); // well under the 20,000 cap, so nothing is left out
    const all = await t.asUser(owner, (tx) => aging.scenarioItems(tx, {}));
    expect(all.total).toBe(buckets.reduce((s, b) => s + b.count, 0));
    // unknown cost stays unknown (null), never zero
    expect(set.items.filter((i) => i.cost_cents === null).length).toBeGreaterThanOrEqual(120);
    expect(set.items.some((i) => i.cost_cents === 0)).toBe(false);
  });

  it("price suggestions show a page and the real total; brand and category pickers are bounded", async () => {
    await t.asUser(owner, async (tx) => {
      await tx`insert into tasks(kind, title, data) select 'markdown_proposal', 'New price ' || g, '{"from": 1000, "to": 800}'::jsonb from generate_series(1, 60) g`;
    });
    const total = await t.asUser(owner, (tx) => aging.openProposalsTotal(tx));
    expect(total).toBeGreaterThanOrEqual(60);
    expect((await t.asUser(owner, (tx) => aging.openProposals(tx))).length).toBe(aging.PROPOSAL_PAGE);
    expect((await t.asUser(owner, (tx) => aging.openProposals(tx, 500))).length).toBe(total);
    const f = await t.asUser(owner, (tx) => aging.onHandFacets(tx));
    expect(f.brands).toContain("Aritzia"); expect(f.moreBrands).toBe(false);
    await t.asService((tx) => tx`update tasks set status = 'dismissed' where kind = 'markdown_proposal' and title like 'New price %'`);
  });
});
