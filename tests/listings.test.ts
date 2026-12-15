import { beforeAll, describe, expect, it } from "vitest";
import { testDb, denied } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let listings: typeof import("@/server/listings");
let channels: typeof import("@/server/channels");
let owner: string, assistant: string, partnerNoFin: string, fulfill: string;
let ebay: string, poshmark: string, mercari: string;

type Opts = { product?: boolean; brand?: string; condition?: string | null; photos?: number; sharedPhotos?: number; sharedOk?: boolean; price?: number | null; cost?: number | null; retail?: number | null; category?: string };
/** One in-stock item with exactly the facts given. Defaults make a fully ready item. */
async function makeItem(name: string, o: Opts = {}): Promise<{ id: string; item_code: string; productId: string | null; variantId: string | null }> {
  return t.asUser(owner, async (tx) => {
    let productId: string | null = null, variantId: string | null = null;
    if (o.product !== false) {
      productId = (await tx`insert into products(name, brand, category, material, suggested_price_cents, retail_cents, shared_photos_ok)
        values (${name}, ${o.brand ?? "Lulus"}, ${o.category ?? "Dresses"}, 'Cotton', ${o.price === undefined ? 4000 : o.price}, ${o.retail ?? null}, ${o.sharedOk ?? false}) returning id`)[0].id;
      variantId = (await tx`insert into variants(product_id, size, color) values (${productId}, 'M', 'Sage') returning id`)[0].id;
    }
    const it = (await core.createItems(tx, { count: 1, productId, variantId, quickName: productId ? null : name, condition: o.condition === undefined ? "like_new" : o.condition, userId: owner }))[0];
    for (let n = 0; n < (o.photos ?? 1); n++) await tx`insert into photos(item_id, storage_path, shot_type, sort) values (${it.id}, ${`photos/${it.item_code}/${n}.jpg`}, 'front', ${n})`;
    for (let n = 0; n < (o.sharedPhotos ?? 0); n++) await tx`insert into photos(product_id, storage_path, sort) values (${productId}, ${`photos/shared/${it.item_code}-${n}.jpg`}, ${n})`;
    if (o.cost !== null) await core.setItemCost(tx, it.id, o.cost ?? 1000, "verified", owner);
    return { id: it.id, item_code: it.item_code, productId, variantId };
  });
}
const bucketsOf = async (id: string, canFin = true, as = owner) => (await t.asUser(as, (tx) => listings.getQueue(tx, canFin))).items.find((i) => i.id === id)!;

beforeAll(async () => {
  t = await testDb("listings");
  core = await import("@/server/core"); listings = await import("@/server/listings"); channels = await import("@/server/channels");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  partnerNoFin = await t.makeUser("partner", { fin: false }); fulfill = await t.makeUser("fulfillment_assistant");
  await t.asUser(owner, async (tx) => {
    ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
    poshmark = (await tx`select id from channels where key = 'poshmark'`)[0].id;
    mercari = (await tx`select id from channels where key = 'mercari'`)[0].id;
  });
});

describe("where I sell", () => {
  it("starts with no fee numbers or policy claims filled in", async () => {
    const all = await t.asUser(owner, (tx) => channels.listChannels(tx));
    expect(all.length).toBeGreaterThanOrEqual(10);
    for (const c of all) {
      expect(channels.feesSet(c), c.key).toBe(false);
      expect([c.fee_percent_bp, c.processing_percent_bp, c.processing_fixed_cents, c.fees_verified]).toEqual([0, 0, 0, false]);
      expect([c.supported_categories, c.quantity_rules, c.photo_requirements, c.listing_restrictions, c.fee_notes, c.last_policy_review]).toEqual([null, null, null, null, null, null]);
      expect([c.commercial_eligible, c.crosslist_allowed, c.api_available, c.quantity_listings]).toEqual(["unknown", "unknown", "unknown", "unknown"]);
    }
  });
  it("parses friendly percents into basis points without floats", () => {
    expect(channels.parsePercentBp("12.9")).toBe(1290); expect(channels.parsePercentBp("8%")).toBe(800); expect(channels.parsePercentBp("2.75")).toBe(275);
    expect(channels.parsePercentBp("0.5")).toBe(50); expect(channels.parsePercentBp("")).toBeNull(); expect(channels.parsePercentBp("100")).toBe(10000);
    expect(() => channels.parsePercentBp("101")).toThrow(); expect(() => channels.parsePercentBp("abc")).toThrow(); expect(() => channels.parsePercentBp("1.234")).toThrow();
    expect(channels.fmtPercent(1290)).toBe("12.9"); expect(channels.fmtPercent(800)).toBe("8"); expect(channels.fmtPercent(275)).toBe("2.75"); expect(channels.fmtPercent(1205)).toBe("12.05");
  });
  it("saves every field, and only the owner or a partner can", async () => {
    const input = {
      name: "eBay", enabled: true, account_status: "active", commercial_eligible: "yes", supported_categories: "Clothing", quantity_rules: "One per listing",
      quantity_listings: "no", photo_requirements: "Up to 24", requires_individual_photos: true, listing_restrictions: "No replicas",
      fee_percent_bp: 1290, processing_percent_bp: null, processing_fixed_cents: 30, fee_notes: "checked on their fee page", fees_verified: true,
      api_available: "yes", integration_mode: "manual", reporting_notes: "Monthly CSV", crosslist_allowed: "yes", last_policy_review: "2026-01-15",
    };
    await expect(t.asUser(assistant, (tx) => channels.updateChannel(tx, "ebay", input))).rejects.toThrow(/owner or a partner/i);
    const c = await t.asUser(owner, (tx) => channels.updateChannel(tx, "ebay", input));
    expect(c).toMatchObject({ enabled: true, account_status: "active", fee_percent_bp: 1290, processing_percent_bp: 0, processing_fixed_cents: 30, fees_verified: true,
      crosslist_allowed: "yes", last_policy_review: "2026-01-15", quantity_listings: "no", supported_categories: "Clothing", reporting_notes: "Monthly CSV" });
    expect(channels.feesSet(c)).toBe(true);
    await expect(t.asUser(owner, (tx) => channels.updateChannel(tx, "ebay", { ...input, account_status: "banana" }))).rejects.toThrow(/choose an option/i);
    await expect(t.asUser(owner, (tx) => channels.updateChannel(tx, "ebay", { ...input, last_policy_review: "2999-01-01" }))).rejects.toThrow(/future/i);
    // a suspended account can't stay switched on
    const s = await t.asUser(owner, (tx) => channels.updateChannel(tx, "depop", { ...input, name: "Depop", account_status: "suspended", enabled: true }));
    expect(s.enabled).toBe(false);
  });
  it("reminds gently when the policy review is old or missing", () => {
    const today = new Date(2026, 5, 15);
    expect(channels.policyReview(null, today).state).toBe("never");
    expect(channels.policyReview("2026-01-15", today)).toMatchObject({ state: "stale", days: 151 });
    expect(channels.policyReview("2026-03-17", today)).toMatchObject({ state: "ok", days: 90 });
    expect(channels.policyReview("2026-03-16", today).state).toBe("stale");
  });
  it("adds a custom place with a unique key and nothing assumed", async () => {
    const a = await t.asUser(owner, (tx) => channels.createChannel(tx, "Sunday Pop-Up Market"));
    expect(a).toMatchObject({ key: "sunday-pop-up-market", enabled: false, account_status: "not_set_up", fee_percent_bp: 0, fees_verified: false });
    await expect(t.asUser(owner, (tx) => channels.createChannel(tx, "sunday pop-up market"))).rejects.toThrow(/already have/i);
    const b = await t.asUser(owner, (tx) => channels.createChannel(tx, "Sunday Pop Up Market!"));
    expect(b.key).toBe("sunday-pop-up-market-2");
    expect(await denied(t.asUser(assistant, (tx) => channels.createChannel(tx, "Sneaky")))).toBe(true);
  });
});

describe("listing preparation queue", () => {
  it("sorts items into the right buckets", async () => {
    const ready = await makeItem("Ready dress");
    const noPhotos = await makeItem("No photos dress", { photos: 0 });
    const noInfo = await makeItem("Mystery thing", { product: false });
    const noCondition = await makeItem("No condition dress", { condition: null });
    const noCost = await makeItem("No cost dress", { cost: null });
    const noPrice = await makeItem("No price dress", { price: null });
    const sharedOnly = await makeItem("Shared photo dress", { photos: 0, sharedPhotos: 2, sharedOk: true });
    const sharedNotOk = await makeItem("Shared not ok dress", { photos: 0, sharedPhotos: 2, sharedOk: false });

    expect((await bucketsOf(ready.id)).buckets).toEqual(["ready"]);
    expect((await bucketsOf(noPhotos.id)).buckets).toEqual(["photos"]);
    expect((await bucketsOf(noInfo.id)).buckets).toEqual(["info", "price"]);
    expect((await bucketsOf(noCondition.id)).buckets).toEqual(["info"]);
    expect((await bucketsOf(noPrice.id)).buckets).toEqual(["price"]);
    // a missing cost is flagged but doesn't stop an item being ready; without money access the cost isn't looked at at all
    expect((await bucketsOf(noCost.id)).buckets).toEqual(["ready", "cost"]);
    const hidden = await bucketsOf(noCost.id, false, partnerNoFin);
    expect(hidden.buckets).toEqual(["ready"]); expect(hidden.cost_known).toBeNull();
    // shared style photos: fine as photos when the style allows it, but eBay (the only place on) needs the item's own photos
    expect((await bucketsOf(sharedOnly.id)).buckets).toEqual(["eligibility"]);
    expect((await bucketsOf(sharedOnly.id)).issues.join(" ")).toMatch(/shared style photos/i);
    expect((await bucketsOf(sharedNotOk.id)).buckets).toEqual(["photos"]);

    const q = await t.asUser(owner, (tx) => listings.getQueue(tx, true));
    expect(q.counts).toEqual({ ready: 2, photos: 2, info: 2, cost: 1, price: 2, eligibility: 1 });
    expect((await t.asUser(partnerNoFin, (tx) => listings.getQueue(tx, false))).counts.cost).toBe(0);
  });
  it("flags a draft whose marketplace is off, restricted, or needs the item's own photos", async () => {
    const a = await makeItem("Drafted dress"), b = await makeItem("Drafted no photo dress", { photos: 0, sharedPhotos: 1, sharedOk: true });
    await t.asUser(owner, async (tx) => {
      await tx`update channels set enabled = true, account_status = 'active', requires_individual_photos = false where id = ${poshmark}`;
      await listings.createDraft(tx, { itemId: a.id, channelId: poshmark });
      await listings.createDraft(tx, { itemId: b.id, channelId: ebay });
    });
    expect((await bucketsOf(a.id)).buckets).toEqual(["ready"]);
    const eb = await bucketsOf(b.id);
    expect(eb.buckets).toEqual(["eligibility"]); expect(eb.issues[0]).toMatch(/eBay needs this item's own photos/);
    await t.asUser(owner, (tx) => tx`update channels set account_status = 'restricted' where id = ${poshmark}`);
    const r = await bucketsOf(a.id);
    expect(r.buckets).toEqual(["eligibility"]); expect(r.issues[0]).toMatch(/restricted/i);
    await t.asUser(owner, (tx) => tx`update channels set account_status = 'active', enabled = false where id = ${poshmark}`);
    expect((await bucketsOf(a.id)).issues[0]).toMatch(/turned off/i);
    await t.asUser(owner, (tx) => tx`update channels set enabled = true where id = ${poshmark}`);
  });
  it("leaves out items that already have a live listing or aren't in stock", async () => {
    const a = await makeItem("Already listed dress"), b = await makeItem("Sold dress");
    await t.asUser(owner, async (tx) => {
      await tx`insert into listings(item_id, channel_id, status) values (${a.id}, ${ebay}, 'active')`;
      await core.recordSale(tx, { itemId: b.id, grossCents: 1000, noOrder: true });
    });
    const ids = (await t.asUser(owner, (tx) => listings.getQueue(tx, true))).items.map((i) => i.id);
    expect(ids).not.toContain(a.id); expect(ids).not.toContain(b.id);
  });
});

describe("restricted marketplaces", () => {
  it("refuses to start a draft for a restricted, suspended, closed, off or not set up place, and says why", async () => {
    const it1 = await makeItem("Blocked dress");
    for (const [status, re] of [["restricted", /restricted/i], ["suspended", /suspended/i], ["closed", /closed/i], ["not_set_up", /isn't set up/i], ["historical", /past sales only/i]] as const) {
      await t.asUser(owner, (tx) => tx`update channels set account_status = ${status}, enabled = true where id = ${mercari}`);
      await expect(t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it1.id, channelId: mercari })), status).rejects.toThrow(re);
    }
    await t.asUser(owner, (tx) => tx`update channels set account_status = 'active', enabled = false where id = ${mercari}`);
    await expect(t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it1.id, channelId: mercari }))).rejects.toThrow(/turned off/i);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from listings where item_id = ${it1.id}`))[0].n).toBe(0);
    // a draft that already exists can't be approved or marked listed once its place becomes restricted
    await t.asUser(owner, (tx) => tx`update channels set enabled = true where id = ${mercari}`);
    const d = await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it1.id, channelId: mercari }));
    await t.asUser(owner, (tx) => listings.saveDraft(tx, d.id, { title: "Blocked dress" }));
    await t.asUser(owner, (tx) => tx`update channels set account_status = 'restricted' where id = ${mercari}`);
    await expect(t.asUser(owner, (tx) => listings.approveListing(tx, d.id, owner))).rejects.toThrow(/restricted/i);
    await t.asUser(owner, (tx) => tx`update channels set account_status = 'active' where id = ${mercari}`);
  });
});

describe("drafts, AI marks and approval", () => {
  let item: Awaited<ReturnType<typeof makeItem>>, id: string;
  it("creates one draft per item and place, prefilled only with her own product price", async () => {
    item = await makeItem("Approval dress", { price: 4500 });
    const d = await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: item.id, channelId: ebay }));
    id = d.id; expect(d.existing).toBe(false);
    expect((await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: item.id, channelId: ebay })))).toMatchObject({ id, existing: true });
    const l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(l).toMatchObject({ status: "draft", price_cents: 4500, price_basis: "manual", title: null, description: null, brand: "Lulus", size: "M", color: "Sage", condition: "like_new" });
    expect(await denied(t.asUser(assistant, (tx) => listings.createDraft(tx, { itemId: item.id, channelId: poshmark })))).toBe(true);
  });
  it("fills from the facts without inventing anything", async () => {
    const l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(listings.listingFacts(l)).toEqual({ brand: "Lulus", name: "Approval dress", category: "Dresses", size: "M", color: "Sage", material: "Cotton", condition: "Like new" });
    expect(listings.templateFill(l).title).toBe("Lulus Approval dress Size M Sage Like new");
    await t.asUser(owner, (tx) => listings.fillFromFacts(tx, id));
    const after = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(after.title).toBe("Lulus Approval dress Size M Sage Like new");
    expect(after.description).toBe("Lulus Approval dress\nSize: M\nColor: Sage\nMaterial: Cotton\nCondition: Like new");
    expect(listings.pendingAiFields(after.ai_fields)).toEqual([]);
  });
  it("can't be marked listed, or made ready any other way, before approval", async () => {
    await expect(t.asUser(owner, (tx) => listings.markListed(tx, id))).rejects.toThrow(/approval/i);
    expect((await t.asUser(owner, (tx) => listings.saveDraft(tx, id, { title: "Lulus Approval Dress M" }))).status).toBe("draft");
    await expect(t.asUser(assistant, (tx) => listings.approveListing(tx, id, assistant))).rejects.toThrow(/owner or a partner/i);
    await expect(t.asUser(fulfill, (tx) => listings.approveListing(tx, id, fulfill))).rejects.toThrow(/owner or a partner/i);
    expect(await denied(t.asUser(assistant, (tx) => tx`update listings set status = 'ready' where id = ${id} returning id`))).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select status, approved_by from listings where id = ${id}`))[0]).toMatchObject({ status: "draft", approved_by: null });
  });
  it("keeps AI writing marked until each field is edited or confirmed, and blocks approval until then", async () => {
    const sid = await t.asUser(owner, (tx) => listings.applyAiDraft(tx, id, { title: "Lulus Sage Dress M", description: "A sage dress in like new condition.", keywords: ["lulus", "sage", "dress"], unverified: ["fit"] }, "test-model"));
    let l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(listings.pendingAiFields(l.ai_fields)).toEqual(["title", "description", "keywords"]);
    expect(l).toMatchObject({ title: "Lulus Sage Dress M", keywords: "lulus, sage, dress" });
    const s = (await t.asUser(owner, (tx) => tx`select kind, status, model, item_id, suggestion from ai_suggestions where id = ${sid}`))[0];
    expect(s).toMatchObject({ kind: "listing", status: "pending", model: "test-model", item_id: item.id });
    expect(s.suggestion.title.value).toBe("Lulus Sage Dress M"); expect(s.suggestion.unverified).toEqual(["fit"]);
    await expect(t.asUser(owner, (tx) => listings.approveListing(tx, id, owner))).rejects.toThrow(/check the ai-written title and description and keywords/i);

    await t.asUser(owner, (tx) => listings.saveDraft(tx, id, { title: "Lulus Sage Wrap Dress M" }));           // edited
    await t.asUser(owner, (tx) => listings.saveDraft(tx, id, { description: "A sage dress in like new condition." })); // saved unchanged: still marked
    l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(listings.pendingAiFields(l.ai_fields)).toEqual(["description", "keywords"]);
    await t.asUser(owner, (tx) => listings.confirmAiField(tx, id, "description"));
    await expect(t.asUser(owner, (tx) => listings.approveListing(tx, id, owner))).rejects.toThrow(/keywords/i);
    await t.asUser(owner, (tx) => listings.confirmAiField(tx, id, "keywords"));
    expect((await t.asUser(owner, (tx) => tx`select status, reviewed_by from ai_suggestions where id = ${sid}`))[0]).toMatchObject({ status: "partially_accepted", reviewed_by: owner });
  });
  it("approves, reopens on edit, and marks listed only as a manual confirmation", async () => {
    await t.asUser(owner, (tx) => listings.approveListing(tx, id, owner));
    let l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(l).toMatchObject({ status: "ready", approved_by: owner }); expect(l.approved_at).toBeTruthy(); expect(l.published_at).toBeNull();
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${item.id}`))[0].status).toBe("in_stock"); // approving publishes nothing
    // changing the price after approval sends it back for approval
    expect(await t.asUser(owner, (tx) => listings.saveDraft(tx, id, { priceCents: 4200 }))).toEqual({ status: "draft", reopened: true });
    l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(l).toMatchObject({ status: "draft", approved_by: null, price_basis: "manual" });
    await expect(t.asUser(owner, (tx) => listings.markListed(tx, id))).rejects.toThrow(/approval/i);
    await t.asUser(owner, (tx) => listings.approveListing(tx, id, owner));
    await expect(t.asUser(owner, (tx) => listings.markListed(tx, id, { externalUrl: "javascript:alert(1)" }))).rejects.toThrow(/https/i);
    await t.asUser(owner, (tx) => listings.markListed(tx, id, { externalId: "EB-555", externalUrl: "https://example.test/itm/555" }));
    l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(l).toMatchObject({ status: "active", external_id: "EB-555", external_url: "https://example.test/itm/555", item_status: "listed" });
    expect(l.published_at).toBeTruthy();
    expect((await t.asUser(owner, (tx) => tx`select listed_at from items where id = ${item.id}`))[0].listed_at).toBeTruthy();
  });
  it("ending a listing puts the item back in stock unless it is still listed elsewhere", async () => {
    await t.asUser(owner, (tx) => tx`update channels set crosslist_allowed = 'yes' where id in ${tx([ebay, poshmark])}`);
    const second = await t.asUser(owner, async (tx) => {
      const d = await listings.createDraft(tx, { itemId: item.id, channelId: poshmark });
      await listings.saveDraft(tx, d.id, { title: "Lulus Sage Wrap Dress M", priceCents: 4200 });
      await listings.approveListing(tx, d.id, owner); await listings.markListed(tx, d.id);
      return d.id;
    });
    await t.asUser(owner, (tx) => listings.endListing(tx, id));
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${item.id}`))[0].status).toBe("listed");
    await t.asUser(owner, (tx) => listings.endListing(tx, second));
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${item.id}`))[0].status).toBe("in_stock");
    await expect(t.asUser(owner, (tx) => listings.endListing(tx, second))).rejects.toThrow(/already closed/i);
    // ending a listing whose item sold leaves the item sold
    const sold = await makeItem("Sold while listed");
    const lid = await t.asUser(owner, async (tx) => {
      const d = await listings.createDraft(tx, { itemId: sold.id, channelId: poshmark });
      await listings.saveDraft(tx, d.id, { title: "x" }); await listings.approveListing(tx, d.id, owner); await listings.markListed(tx, d.id);
      await core.recordSale(tx, { itemId: sold.id, channelId: ebay, grossCents: 3000 });
      return d.id;
    });
    expect((await t.asUser(owner, (tx) => tx`select status from listings where id = ${lid}`))[0].status).toBe("delist_needed");
    await t.asUser(owner, (tx) => listings.endListing(tx, lid));
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${sold.id}`))[0].status).toBe("sold");
    expect((await t.asUser(owner, (tx) => tx`select status from tasks where listing_id = ${lid}`))[0].status).toBe("done");
  });
});

describe("cross-listing", () => {
  it("allows several places unless one of them says no, and warns when unconfirmed", async () => {
    const it1 = await makeItem("Cross dress");
    await t.asUser(owner, (tx) => tx`update channels set crosslist_allowed = 'unknown' where id = ${poshmark}`);
    await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it1.id, channelId: ebay }));
    const second = await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it1.id, channelId: poshmark }));
    expect(second.warn).toMatch(/haven't confirmed whether Poshmark/);
    await t.asUser(owner, (tx) => tx`update channels set crosslist_allowed = 'no' where id = ${mercari}`);
    await expect(t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it1.id, channelId: mercari }))).rejects.toThrow(/Mercari is marked as not allowing/);
    // and the other direction: an item drafted on a "no" place can't be added elsewhere
    const it2 = await makeItem("Exclusive dress");
    await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it2.id, channelId: mercari }));
    await expect(t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it2.id, channelId: ebay }))).rejects.toThrow(/already has a listing for Mercari/);
  });
});

describe("price ideas", () => {
  const ask = (i: { id: string; productId: string | null }, o: { retail?: number | null; brand?: string; category?: string; canFin?: boolean; as?: string } = {}) =>
    t.asUser(o.as ?? owner, (tx) => listings.getPriceSuggestion(tx, { productId: i.productId, itemId: i.id, brand: o.brand ?? "Lulus", category: o.category ?? "Dresses", retailCents: o.retail ?? null, channel: null }, o.canFin ?? true));
  it("finds the median correctly", () => {
    expect(listings.medianCents([])).toBeNull(); expect(listings.medianCents([500])).toBe(500);
    expect(listings.medianCents([3000, 1000, 2000])).toBe(2000); expect(listings.medianCents([1000, 2000, 3001, 4000])).toBe(2501);
  });
  it("gives no suggestion without comps or rules, and says why", async () => {
    const i = await makeItem("Unpriced dress", { price: null });
    const s = await ask(i);
    expect(s.comps).toBeNull(); expect(s.rule).toBeNull();
    expect(s.why).toEqual(["No sold examples entered and no past sales of this product yet.", "No pricing rule of yours matches this item."]);
    // without money access nothing is looked up at all
    const hidden = await ask(i, { canFin: false, as: partnerNoFin });
    expect(hidden.comps).toBeNull(); expect(hidden.rule).toBeNull(); expect(hidden.why[0]).toMatch(/can't see/);
  });
  it("uses the comps she entered: median, low, high and count", async () => {
    const i = await makeItem("Comp dress", { price: null });
    await t.asUser(owner, async (tx) => {
      await listings.addComp(tx, { productId: i.productId, source: "eBay sold listings", soldPriceCents: 3000, soldOn: "2026-05-01", url: "https://example.test/1" });
      await listings.addComp(tx, { productId: i.productId, source: "Poshmark", soldPriceCents: 5000 });
      await listings.addComp(tx, { productId: i.productId, source: "Poshmark", soldPriceCents: 3600 });
      await expect(listings.addComp(tx, { productId: i.productId, source: "", soldPriceCents: 100 })).rejects.toThrow(/where you saw/i);
      await expect(listings.addComp(tx, { productId: i.productId, source: "eBay", soldPriceCents: null })).rejects.toThrow(/price it sold for/i);
    });
    let s = await ask(i);
    expect(s.comps).toEqual({ count: 3, entered: 3, ownSales: 0, medianCents: 3600, lowCents: 3000, highCents: 5000 });
    expect(s.why).toEqual([]);
    // her own completed sale of the same product counts too (price after discount); a canceled or refunded one doesn't
    await t.asUser(owner, async (tx) => {
      const [a, b] = await core.createItems(tx, { count: 2, productId: i.productId, variantId: i.variantId });
      await core.recordSale(tx, { itemId: a.id, grossCents: 4400, discountCents: 400, noOrder: true });
      const r = await core.recordSale(tx, { itemId: b.id, grossCents: 9900, noOrder: true });
      await core.recordRefund(tx, { saleId: r.saleId, amountCents: 9900 });
    });
    s = await ask(i);
    expect(s.comps).toEqual({ count: 4, entered: 3, ownSales: 1, medianCents: 3800, lowCents: 3000, highCents: 5000 });
    const comps = await t.asUser(owner, (tx) => listings.listComps(tx, i.productId, i.id));
    await t.asUser(owner, (tx) => listings.deleteComp(tx, comps[0].id));
    expect((await ask(i)).comps!.count).toBe(3);
    expect(await denied(t.asUser(partnerNoFin, (tx) => tx`select * from comps`))).toBe(true);
  });
  it("applies her own pricing rule and shows the math", async () => {
    expect(listings.parseMultipleBp("3")).toBe(30000); expect(listings.parseMultipleBp("2.5x")).toBe(25000); expect(listings.parseMultipleBp("")).toBeNull();
    expect(() => listings.parseMultipleBp("0")).toThrow(); expect(() => listings.parseMultipleBp("lots")).toThrow();
    const i = await makeItem("Rule dress", { price: null, cost: 1500, brand: "Free People", retail: 12800 });
    const unknownCost = await makeItem("Rule dress no cost", { price: null, cost: null, brand: "Free People" });
    await t.asUser(owner, async (tx) => {
      await listings.savePriceRule(tx, { name: "Everything", multipleOfCostBp: 20000 });
      await listings.savePriceRule(tx, { name: "Free People dresses", brand: "free people", category: "Dresses", multipleOfCostBp: 30000, percentOfRetailBp: 4000, minMarginBp: 5000, floorCents: 2000 });
      await expect(listings.savePriceRule(tx, { name: "Empty" })).rejects.toThrow(/at least one part/i);
    });
    const s = await ask(i, { brand: "Free People", retail: 12800 });
    // 3 x $15.00 = $45.00; 40% of $128.00 = $51.20; 50% margin on $15.00 cost with no fees set = $30.00; floor $20.00
    expect(s.rule).toMatchObject({ name: "Free People dresses", askingCents: 5120, minimumCents: 3000 });
    expect(s.rule!.lines.length).toBe(4); expect(s.comps).toBeNull(); expect(s.why).toEqual([]);
    // cost unknown: the cost-based parts are skipped, never guessed
    const u = await ask(unknownCost, { brand: "Free People" });
    expect(u.rule).toMatchObject({ askingCents: null, minimumCents: 2000 });
    expect(u.rule!.lines.join(" ")).toMatch(/cost is unknown/);
    // the general rule applies to other brands
    const other = await makeItem("Other brand dress", { price: null, cost: 1000 });
    expect((await ask(other)).rule).toMatchObject({ name: "Everything", askingCents: 2000, minimumCents: null });
    // fees included in the margin math once the place's fees are set: (1500 + 30) / (1 - 0.50 - 0.129) = 4123.99 -> 4124
    const fees = { fee_percent_bp: 1290, processing_percent_bp: 0, processing_fixed_cents: 30 };
    const rule = (await t.asUser(owner, (tx) => listings.listPriceRules(tx))).find((r) => r.name === "Free People dresses")!;
    expect(listings.applyPriceRule(rule, { costCents: 1500, retailCents: null, fees })).toMatchObject({ askingCents: 4500, minimumCents: 4124 });
    expect(await denied(t.asUser(partnerNoFin, (tx) => listings.listPriceRules(tx)))).toBe(true);
  });
  it("records where a price came from, and estimates fees and profit only from her numbers", async () => {
    const i = await makeItem("Estimate dress", { price: null, cost: 1500 });
    const d = await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: i.id, channelId: ebay }));
    await t.asUser(owner, (tx) => listings.saveDraft(tx, d.id, { priceCents: 5000, minPriceCents: 4000, priceBasis: "comps" }));
    let l = (await t.asUser(owner, (tx) => listings.getListing(tx, d.id)))!;
    expect(l.price_basis).toBe("comps");
    await expect(t.asUser(owner, (tx) => listings.saveDraft(tx, d.id, { minPriceCents: 6000 }))).rejects.toThrow(/higher than the asking price/i);
    const eb = (await t.asUser(owner, (tx) => channels.getChannel(tx, "ebay")))!; // 12.9% + $0.30, confirmed in the earlier test
    const est = await t.asUser(owner, (tx) => listings.estimateListing(tx, l, eb));
    expect(est).toMatchObject({ feesSet: true, feesCents: 675, costCents: 1500, profitCents: 5000 - 675 - 1500 });
    // a place whose fees were never entered: "not set", no profit number
    const pm = (await t.asUser(owner, (tx) => channels.getChannel(tx, "poshmark")))!;
    expect(await t.asUser(owner, (tx) => listings.estimateListing(tx, l, pm))).toMatchObject({ feesSet: false, feesCents: null, profitCents: null });
    // unknown cost: fees still estimate, profit stays empty
    await t.asUser(owner, (tx) => core.setItemCost(tx, i.id, null, "unknown", owner));
    const noCost = await t.asUser(owner, (tx) => listings.estimateListing(tx, l, eb));
    expect(noCost).toMatchObject({ feesCents: 675, costCents: null, profitCents: null }); expect(noCost.costNote).toMatch(/unknown/);
    await t.asUser(owner, (tx) => listings.saveDraft(tx, d.id, { priceCents: 4800 }));
    l = (await t.asUser(owner, (tx) => listings.getListing(tx, d.id)))!;
    expect(l.price_basis).toBe("manual");
  });
});

describe("several identical items in one listing", () => {
  it("needs the place to be confirmed as allowing it, then covers that many items", async () => {
    const first = await makeItem("Bulk tee", { price: 1800, sharedPhotos: 1, sharedOk: true });
    await t.asUser(owner, (tx) => core.createItems(tx, { count: 3, productId: first.productId, variantId: first.variantId, condition: "new_with_tags" }));
    const args = { productId: first.productId, variantId: first.variantId, quantity: 3, channelId: poshmark };
    await expect(t.asUser(owner, (tx) => listings.createDraft(tx, args))).rejects.toThrow(/haven't confirmed that Poshmark allows/);
    await t.asUser(owner, (tx) => tx`update channels set quantity_listings = 'yes' where id = ${poshmark}`);
    await expect(t.asUser(owner, (tx) => listings.createDraft(tx, { ...args, quantity: 9 }))).rejects.toThrow(/only 4 of these are in stock/i);
    await expect(t.asUser(owner, (tx) => listings.createDraft(tx, { ...args, channelId: ebay }))).rejects.toThrow(/one listing per item/i);
    const d = await t.asUser(owner, (tx) => listings.createDraft(tx, args));
    await t.asUser(owner, async (tx) => { await listings.saveDraft(tx, d.id, { title: "Bulk tee" }); await listings.approveListing(tx, d.id, owner); await listings.markListed(tx, d.id); });
    const count = async (s: string) => (await t.asUser(owner, (tx) => tx`select count(*)::int as n from items where product_id = ${first.productId} and status = ${s}`))[0].n;
    expect(await count("listed")).toBe(3); expect(await count("in_stock")).toBe(1);
    expect(await t.asUser(owner, (tx) => listings.quantityRemaining(tx, d.id))).toEqual({ total: 3, remaining: 3 });
    const one = (await t.asUser(owner, (tx) => tx`select item_id from listing_items where listing_id = ${d.id} limit 1`))[0].item_id;
    await t.asUser(owner, (tx) => core.recordSale(tx, { itemId: one, channelId: poshmark, grossCents: 1800 }));
    expect(await t.asUser(owner, (tx) => listings.quantityRemaining(tx, d.id))).toEqual({ total: 3, remaining: 2 });
    await t.asUser(owner, (tx) => listings.endListing(tx, d.id));
    expect(await count("listed")).toBe(0); expect(await count("in_stock")).toBe(3); expect(await count("sold")).toBe(1);
  });
});

describe("a draft started without a place", () => {
  it("can't be approved until it has a place, and the place is checked when it is set", async () => {
    const i = await makeItem("Placeless dress");
    const d = await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: i.id }));
    await t.asUser(owner, (tx) => listings.saveDraft(tx, d.id, { title: "Placeless dress" }));
    await expect(t.asUser(owner, (tx) => listings.approveListing(tx, d.id, owner))).rejects.toThrow(/choose where/i);
    await t.asUser(owner, (tx) => tx`update channels set account_status = 'suspended' where key = 'depop'`);
    const depop = (await t.asUser(owner, (tx) => channels.getChannel(tx, "depop")))!.id;
    await expect(t.asUser(owner, (tx) => listings.saveDraft(tx, d.id, { channelId: depop }))).rejects.toThrow(/suspended/i);
    await t.asUser(owner, (tx) => listings.saveDraft(tx, d.id, { channelId: ebay }));
    await t.asUser(owner, (tx) => listings.approveListing(tx, d.id, owner));
    expect((await t.asUser(owner, (tx) => listings.getListing(tx, d.id)))!).toMatchObject({ status: "ready", channel_name: "eBay" });
  });
});

describe("photos for manual posting", () => {
  it("returns the item's own original photos, or shared ones only when sharing is allowed", async () => {
    const own = await makeItem("Photo dress", { photos: 2 }), shared = await makeItem("Shared dress", { photos: 0, sharedPhotos: 2, sharedOk: true });
    const notOk = await makeItem("Not shared dress", { photos: 0, sharedPhotos: 2, sharedOk: false });
    await t.asUser(owner, (tx) => tx`insert into photos(item_id, storage_path, is_original) values (${own.id}, 'photos/edited.jpg', false)`);
    const ids = await t.asUser(owner, async (tx) => Promise.all([own, shared, notOk].map(async (i) => (await listings.createDraft(tx, { itemId: i.id })).id)));
    const get = (id: string) => t.asUser(fulfill, (tx) => listings.listingPhotos(tx, id));
    expect((await get(ids[0]))!.photos.map((p) => p.storage_path)).toEqual([`photos/${own.item_code}/0.jpg`, `photos/${own.item_code}/1.jpg`]);
    expect((await get(ids[1]))!.photos.every((p) => p.shared)).toBe(true); expect((await get(ids[1]))!.photos.length).toBe(2);
    expect((await get(ids[2]))!.photos).toEqual([]);
  });
});

// ---------- wave 2 ----------

/** Several identical units of one new product (same size and color), in stock. */
async function makeUnits(name: string, count: number): Promise<{ productId: string; variantId: string; items: { id: string; item_code: string }[] }> {
  return t.asUser(owner, async (tx) => {
    const productId = (await tx`insert into products(name, brand, category, suggested_price_cents) values (${name}, 'Madewell', 'Tops', 2500) returning id`)[0].id as string;
    const variantId = (await tx`insert into variants(product_id, size, color) values (${productId}, 'S', 'Navy') returning id`)[0].id as string;
    const items = await core.createItems(tx, { count, productId, variantId, condition: "good", userId: owner });
    for (const it of items) await tx`insert into photos(item_id, storage_path, shot_type) values (${it.id}, ${`photos/${it.item_code}/0.jpg`}, 'front')`;
    return { productId, variantId, items: items.map((i) => ({ id: i.id, item_code: i.item_code })) };
  });
}
/** One live listing with a quantity that covers the given units (what markListed does for a "several identical" listing). */
async function liveQuantityListing(u: { productId: string; variantId: string }, itemIds: string[], channelId: string): Promise<string> {
  return t.asUser(owner, async (tx) => {
    const id = (await tx`insert into listings(product_id, variant_id, channel_id, status, quantity, price_cents, published_at) values (${u.productId}, ${u.variantId}, ${channelId}, 'active', ${itemIds.length}, 2500, now()) returning id`)[0].id as string;
    await tx`insert into listing_items (listing_id, item_id) select ${id}, unnest(${itemIds}::uuid[])`;
    await tx`update items set status = 'listed' where id in ${tx(itemIds)}`;
    return id;
  });
}
const statusOf = async (table: "items" | "listings" | "tasks", id: string) => (await t.asUser(owner, (tx) => tx`select status from ${tx(table)} where id = ${id}`))[0].status as string;
const stockRow = async (q: string, as = owner) => (await t.asUser(as, (tx) => listings.getAvailability(tx, { q }))).rows;
const inQueue = async (itemId: string) => (await t.asUser(owner, (tx) => listings.getQueue(tx, true))).items.some((i) => i.id === itemId);

describe("the preparation queue, paged in the database", () => {
  it("counts every bucket exactly as the reference classification does, with and without money access", async () => {
    await makeItem("Paged no photo", { photos: 0 }); await makeItem("Paged no price", { price: null }); await makeItem("Paged no cost", { cost: null });
    await makeItem("Paged shared only", { photos: 0, sharedPhotos: 2, sharedOk: true }); await makeItem("Paged loose", { product: false, condition: null });
    for (const [who, fin] of [[owner, true], [partnerNoFin, false]] as const) {
      const ref = await t.asUser(who, (tx) => listings.getQueue(tx, fin));
      expect(await t.asUser(who, (tx) => listings.queueCounts(tx, fin))).toEqual(ref.counts);
      for (const b of ["ready", "photos", "info", "cost", "price", "eligibility"] as const) {
        if (b === "cost" && !fin) continue;
        const all: string[] = [];
        for (let page = 1; ; page++) {
          const p = await t.asUser(who, (tx) => listings.getQueuePage(tx, fin, { bucket: b, page, pageSize: 3 }));
          expect(p.total).toBe(ref.counts[b]);
          expect(p.items.every((i) => i.buckets.includes(b))).toBe(true);
          all.push(...p.items.map((i) => i.id));
          if (page >= p.pages) break;
        }
        expect(all).toEqual(ref.items.filter((i) => i.buckets.includes(b)).map((i) => i.id)); // same items, same order, no repeats, none missing
      }
    }
    expect((await t.asUser(owner, (tx) => listings.queueCounts(tx, true))).ready).toBeGreaterThan(3);
  });

  it("returns stable pages, never more than a page, and searches in the database", async () => {
    const one = await t.asUser(owner, (tx) => listings.getQueuePage(tx, true, { bucket: "ready", page: 1, pageSize: 2 }));
    const again = await t.asUser(owner, (tx) => listings.getQueuePage(tx, true, { bucket: "ready", page: 1, pageSize: 2 }));
    const two = await t.asUser(owner, (tx) => listings.getQueuePage(tx, true, { bucket: "ready", page: 2, pageSize: 2 }));
    expect(one.items).toHaveLength(2);
    expect(again.items.map((i) => i.id)).toEqual(one.items.map((i) => i.id));
    expect(two.items.filter((i) => one.items.some((o) => o.id === i.id))).toEqual([]);
    expect(one.pages).toBe(Math.ceil(one.total / 2));
    // a new item lands on the last page; the first page does not shuffle
    const fresh = await makeItem("Paged brand new zebra");
    const after = await t.asUser(owner, (tx) => listings.getQueuePage(tx, true, { bucket: "ready", page: 1, pageSize: 2 }));
    expect(after.items.map((i) => i.id)).toEqual(one.items.map((i) => i.id));
    const last = await t.asUser(owner, (tx) => listings.getQueuePage(tx, true, { bucket: "ready", page: 9999, pageSize: 2 })); // past the end clamps to the last page
    expect(last.page).toBe(last.pages);
    expect(last.items[last.items.length - 1].id).toBe(fresh.id);
    const found = await t.asUser(owner, (tx) => listings.getQueuePage(tx, true, { bucket: "ready", q: "new ZEBRA" }));
    expect(found.items.map((i) => i.id)).toEqual([fresh.id]);
    expect(found.counts.ready).toBe(1);
    expect((await t.asUser(owner, (tx) => listings.getQueuePage(tx, true, { bucket: "ready", q: fresh.item_code }))).items.map((i) => i.id)).toEqual([fresh.id]);
    expect((await t.asUser(owner, (tx) => listings.getQueuePage(tx, true, { bucket: "ready", q: "100%_nothing" }))).total).toBe(0);
    // someone without money access asking for the cost tab gets the ready tab, and no cost is looked up
    const nofin = await t.asUser(partnerNoFin, (tx) => listings.getQueuePage(tx, false, { bucket: "cost" }));
    expect(nofin.counts.cost).toBe(0);
    expect(nofin.items.every((i) => i.cost_known === null)).toBe(true);
  });

  it("pages drafts and steps to the next and previous draft", async () => {
    const a = await makeItem("Neighbor A"), b = await makeItem("Neighbor B"), c = await makeItem("Neighbor C");
    const ids: string[] = [];
    for (const it of [a, b, c]) ids.push((await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it.id, channelId: ebay }))).id);
    const mid = await t.asUser(owner, (tx) => listings.draftNeighbors(tx, ids[1]));
    expect(mid.prev).toBe(ids[0]); expect(mid.next).toBe(ids[2]);
    const lastOne = await t.asUser(owner, (tx) => listings.draftNeighbors(tx, ids[2]));
    expect(lastOne.next).toBeNull(); expect(lastOne.position).toBe(lastOne.total);
    const p1 = await t.asUser(owner, (tx) => listings.listListingsPage(tx, ["draft", "ready"], { page: 1, pageSize: 2 }));
    const p2 = await t.asUser(owner, (tx) => listings.listListingsPage(tx, ["draft", "ready"], { page: 2, pageSize: 2 }));
    expect(p1.rows).toHaveLength(2); expect(p1.total).toBeGreaterThanOrEqual(3);
    expect(p2.rows.some((r) => p1.rows.some((x) => x.id === r.id))).toBe(false);
    for (const id of ids) await t.asUser(owner, (tx) => listings.endListing(tx, id));
    expect(await t.asUser(owner, (tx) => listings.draftNeighbors(tx, ids[1]))).toMatchObject({ prev: null, next: null });
  });
});

describe("details that differ on one listing", () => {
  it("defaults to the item's verified values, stores only what differs, and writes from the changed values", async () => {
    const it1 = await makeItem("Override dress", { brand: "Reformation" });
    await t.asUser(owner, (tx) => tx`update items set measurements = ${tx.json({ chest: "18 in" })}, defects = 'none' where id = ${it1.id}`);
    const id = (await t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it1.id, channelId: ebay }))).id;
    let l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(l.verified).toEqual({ brand: "Reformation", category: "Dresses", size: "M", color: "Sage", material: "Cotton", condition: "like_new", measurements: "chest 18 in" });
    expect(Object.values(l.overrides).every((v) => v === null)).toBe(true);
    expect(listings.effectiveDetails(l)).toEqual(l.verified);

    await t.asUser(owner, (tx) => listings.saveDraft(tx, id, { details: { size: "Medium (fits like a 6)", color: "Sage", brand: " Reformation ", condition: "good", measurements: "Chest 18 in, length 40 in", material: "" } }));
    l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    // color and brand matched the item, so they stay "same as the item"; blank means the same
    expect(l.overrides).toEqual({ brand: null, category: null, size: "Medium (fits like a 6)", color: null, material: null, condition: "good", measurements: "Chest 18 in, length 40 in" });
    expect(l.size).toBe("Medium (fits like a 6)"); expect(l.condition).toBe("good"); expect(l.brand).toBe("Reformation");
    expect(l.verified.size).toBe("M"); // the item itself is untouched
    expect((await t.asUser(owner, (tx) => tx`select condition from items where id = ${it1.id}`))[0].condition).toBe("like_new");
    const fill = listings.templateFill(l);
    expect(fill.title).toBe("Reformation Override dress Size Medium (fits like a 6) Sage Good");
    expect(fill.description).toContain("Measurements: Chest 18 in, length 40 in");
    expect(listings.listingFacts(l)).toMatchObject({ size: "Medium (fits like a 6)", condition: "Good", material: "Cotton", measurements: "Chest 18 in, length 40 in" });

    await expect(t.asUser(owner, (tx) => listings.saveDraft(tx, id, { details: { condition: "mint" } }))).rejects.toThrow(/condition/i);
    // changing a detail on an approved listing sends it back for approval; saving the same thing doesn't
    await t.asUser(owner, async (tx) => { await listings.saveDraft(tx, id, { title: "Reformation dress" }); await listings.approveListing(tx, id, owner); });
    expect((await t.asUser(owner, (tx) => listings.saveDraft(tx, id, { details: { size: "Medium (fits like a 6)" } }))).reopened).toBe(false);
    expect((await t.asUser(owner, (tx) => listings.saveDraft(tx, id, { details: { color: "Sage green" } }))).reopened).toBe(true);
    // putting a detail back to the item's value clears it
    await t.asUser(owner, (tx) => listings.saveDraft(tx, id, { details: { size: "M", color: null } }));
    l = (await t.asUser(owner, (tx) => listings.getListing(tx, id)))!;
    expect(l.overrides.size).toBeNull(); expect(l.overrides.color).toBeNull(); expect(l.size).toBe("M");
    await t.asUser(owner, (tx) => listings.endListing(tx, id));
  });

  it("edits an existing pricing rule in place", async () => {
    const id = await t.asUser(owner, (tx) => listings.savePriceRule(tx, { name: "Editable", multipleOfCostBp: 30000 }));
    expect(await t.asUser(owner, (tx) => listings.savePriceRule(tx, { id, name: "Editable, now 4x", brand: "Lulus", multipleOfCostBp: 40000, floorCents: 1200 }))).toBe(id);
    const rule = (await t.asUser(owner, (tx) => listings.listPriceRules(tx))).find((r) => r.id === id)!;
    expect(rule).toMatchObject({ name: "Editable, now 4x", brand: "Lulus", multiple_of_cost_bp: 40000, floor_cents: 1200, active: true });
    await expect(t.asUser(partnerNoFin, (tx) => listings.savePriceRule(tx, { id, name: "Nope", floorCents: 1 }))).rejects.toThrow();
    await t.asUser(owner, (tx) => listings.deletePriceRule(tx, id));
  });
});

describe("automatic or by hand", () => {
  it("says every place is updated by hand, even one marked as connected, because nothing updates listings yet", async () => {
    for (const c of await t.asUser(owner, (tx) => channels.listChannels(tx))) expect(channels.listingSync(c)).toMatchObject({ automatic: false, label: "You update this one by hand" });
    const api = channels.listingSync({ key: "whatnot", name: "Whatnot", integration_mode: "api" });
    expect(api.automatic).toBe(false);
    expect(api.detail).toMatch(/marked as connected, but nothing in this app changes its listings yet/);
    expect(channels.listingSync(null).automatic).toBe(false);
  });
});

describe("what's available", () => {
  let u: Awaited<ReturnType<typeof makeUnits>>, multi: string;
  it("counts a controlled set of units into the right buckets, with listings by marketplace", async () => {
    // 10 identical units: 0,1 plain in stock; 2 listed alone on eBay and on Poshmark; 3,4 in a quantity listing on Mercari;
    // 5 on hold (and also in the Mercari listing); 6 sold, waiting to ship; 7 sold and shipped; 8 returned; 9 damaged
    u = await makeUnits("Stockcheck tee", 10);
    const it = u.items;
    await t.asUser(owner, async (tx) => {
      await tx`update channels set enabled = true, account_status = 'active', quantity_listings = 'yes', requires_individual_photos = false where id = ${mercari}`;
      await tx`insert into listings(item_id, channel_id, status) values (${it[2].id}, ${ebay}, 'active')`;
      await tx`insert into listings(item_id, channel_id, status) values (${it[2].id}, ${poshmark}, 'active')`;
      await tx`update items set status = 'listed' where id = ${it[2].id}`;
    });
    multi = await liveQuantityListing(u, [it[3].id, it[4].id, it[5].id], mercari);
    const ordersMod = await import("@/server/orders");
    await t.asUser(owner, async (tx) => {
      await ordersMod.holdItem(tx, it[5].item_code, { reason: "For a regular", until: "2099-06-01", userId: owner });
      await ordersMod.createManualOrder(tx, { channelId: ebay, lines: [{ itemId: it[6].id, grossCents: 2500 }, { itemId: it[7].id, grossCents: 2500 }], userId: owner });
      await tx`update items set status = 'shipped' where id = ${it[7].id}`;
      await tx`update items set status = 'returned' where id = ${it[8].id}`;
      await tx`update items set status = 'damaged' where id = ${it[9].id}`;
    });
    const rows = await stockRow("Stockcheck");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "Stockcheck tee", brand: "Madewell", size: "S", color: "Navy", total: 10,
      available: 5, on_hold: 1, reserved: 1, sold: 1, returned: 1, damaged: 1, missing: 0,
      listed: 3, not_listed: 2, listed_by: { eBay: 1, Poshmark: 1, Mercari: 2 }, // the held unit is not counted as listed on Mercari
    });
    // a missing unit leaves "available"; donated and unattached labels are not counted at all
    await t.asUser(owner, async (tx) => { await tx`update items set status = 'missing' where id = ${it[0].id}`; await core.createItems(tx, { count: 1, productId: u.productId, variantId: u.variantId, status: "reserved_label", userId: owner, received: false }); });
    expect((await stockRow("Stockcheck"))[0]).toMatchObject({ total: 10, available: 4, missing: 1, not_listed: 1 });
    await t.asUser(owner, (tx) => tx`update items set status = 'in_stock' where id = ${it[0].id}`);

    // a sale of "one of these" with no unit chosen yet takes one out of what can be promised, without touching any item
    const loose = await t.asUser(owner, (tx) => core.recordSale(tx, { productId: u.productId, variantId: u.variantId, channelId: ebay, grossCents: 2500, userId: owner }));
    expect((await stockRow("Stockcheck"))[0]).toMatchObject({ total: 10, available: 4, unchosen: 1, reserved: 1, listed: 3, not_listed: 1 });
    expect((await t.asUser(owner, (tx) => listings.getAvailability(tx, { q: "Stockcheck", bucket: "reserved" }))).rows).toHaveLength(1);
    const ordersMod2 = await import("@/server/orders");
    const looseOrder = (await t.asUser(fulfill, (tx) => ordersMod2.getOrder(tx, loose.orderId!)))!;
    expect(looseOrder.lines).toHaveLength(1); // the line is shown even though no item is attached to it
    expect(looseOrder.lines[0]).toMatchObject({ needs_unit: true, item_id: null, item_code: null });
    expect(looseOrder.lines[0].display_name).toMatch(/Stockcheck tee/);
    expect((await t.asUser(fulfill, (tx) => ordersMod2.getPickList(tx))).needsUnit.map((l) => l.sale_id)).toContain(loose.saleId);
    await expect(t.asUser(fulfill, (tx) => ordersMod2.markPacked(tx, loose.orderId!))).rejects.toThrow(/specific item chosen/i);
    await t.asUser(owner, (tx) => ordersMod2.cancelOrder(tx, loose.orderId!));
    expect((await stockRow("Stockcheck"))[0]).toMatchObject({ available: 5, unchosen: 0 });

    // the same numbers for someone with no money access, and nothing about money comes back
    const forHelper = await stockRow("Stockcheck", assistant);
    expect(forHelper[0]).toMatchObject({ available: 5, on_hold: 1, reserved: 1 });
    expect(Object.keys(forHelper[0]).some((k) => /cents|cost|price|gross|fee/i.test(k))).toBe(false);
    const totals = await t.asUser(assistant, (tx) => listings.availabilityTotals(tx));
    expect(totals.damaged).toBeGreaterThanOrEqual(1); expect(totals.on_hold).toBeGreaterThanOrEqual(1);
  });

  it("filters, searches and pages in the database", async () => {
    const by = async (f: Parameters<typeof listings.getAvailability>[1]) => (await t.asUser(owner, (tx) => listings.getAvailability(tx, f))).rows.map((r) => r.name);
    expect(await by({ bucket: "damaged" })).toEqual(["Stockcheck tee"]);
    expect(await by({ bucket: "on_hold", q: "stockcheck" })).toEqual(["Stockcheck tee"]);
    expect(await by({ bucket: "missing", q: "stockcheck" })).toEqual([]);
    expect(await by({ channelId: mercari })).toEqual(["Stockcheck tee"]);
    expect(await by({ q: u.items[4].item_code })).toEqual(["Stockcheck tee"]); // by item number
    expect(await by({ q: "navy", bucket: "listed" })).toEqual(["Stockcheck tee"]);
    const p1 = await t.asUser(owner, (tx) => listings.getAvailability(tx, { pageSize: 2, page: 1 }));
    const p2 = await t.asUser(owner, (tx) => listings.getAvailability(tx, { pageSize: 2, page: 2 }));
    expect(p1.rows).toHaveLength(2); expect(p1.total).toBeGreaterThan(4); expect(p1.pages).toBe(Math.ceil(p1.total / 2));
    const key = (r: { product_id: string | null; variant_id: string | null }) => `${r.product_id}:${r.variant_id}`;
    expect(p2.rows.some((r) => p1.rows.some((x) => key(x) === key(r)))).toBe(false);
    expect((await t.asUser(owner, (tx) => listings.getAvailability(tx, { pageSize: 2, page: 1 }))).rows.map(key)).toEqual(p1.rows.map(key));
  });

  it("drills down to each unit with its hold and its listings", async () => {
    const all = await t.asUser(assistant, (tx) => listings.getStockItems(tx, { productId: u.productId, variantId: u.variantId }));
    expect(all.total).toBe(10);
    const byCode = Object.fromEntries(all.items.map((i) => [i.item_code, i]));
    const it = u.items;
    expect(byCode[it[2].item_code]).toMatchObject({ bucket: "available", status: "listed" });
    expect(byCode[it[2].item_code].listings.map((l) => [l.channel_name, l.status, l.shared]).sort()).toEqual([["Poshmark", "active", false], ["eBay", "active", false]]);
    expect(byCode[it[3].item_code].listings).toEqual([{ id: multi, status: "active", channel_name: "Mercari", shared: true, paused: false }]);
    expect(byCode[it[5].item_code]).toMatchObject({ bucket: "on_hold", hold_reason: "For a regular", hold_until: "2099-06-01" });
    expect(byCode[it[6].item_code]).toMatchObject({ bucket: "reserved", hold_reason: null });
    expect(byCode[it[9].item_code]).toMatchObject({ bucket: "damaged" });
    const held = await t.asUser(assistant, (tx) => listings.getStockItems(tx, { productId: u.productId, variantId: u.variantId, bucket: "on_hold" }));
    expect(held.items.map((i) => i.item_code)).toEqual([it[5].item_code]);
    const paged = await t.asUser(assistant, (tx) => listings.getStockItems(tx, { productId: u.productId, variantId: u.variantId, pageSize: 4, page: 3 }));
    expect(paged.items).toHaveLength(2); expect(paged.pages).toBe(3);
  });

  it("holding a unit of a quantity listing raised a lower-the-quantity to-do for that marketplace", async () => {
    const mine = (await t.asUser(owner, (tx) => listings.listUpdateTasks(tx))).filter((x) => x.listing_id === multi);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "update_quantity", urgency: "urgent", channel_name: "Mercari", units_left: 2, change_to: "Set the quantity to 2." });
    expect(mine[0].title).toBe(`Lower the quantity on Mercari to 2: ${u.items[5].item_code} is on hold`);
  });

  it("returned and damaged units go through the inspection step, and damaged ones stay out of the queue and the available count", async () => {
    const it = u.items;
    const waiting = await t.asUser(assistant, (tx) => listings.listToInspect(tx, {}));
    expect(waiting.rows.map((r) => r.item_code)).toContain(it[8].item_code);
    expect(waiting.counts.returned).toBeGreaterThanOrEqual(1);
    expect((await t.asUser(assistant, (tx) => listings.listToInspect(tx, { status: "damaged" }))).rows.map((r) => r.item_code)).toContain(it[9].item_code);
    const ordersMod = await import("@/server/orders");
    // a return that hasn't been checked, and a damaged item, can't be put on a new order
    await expect(t.asUser(owner, (tx) => ordersMod.findSellableItem(tx, it[8].item_code))).rejects.toThrow(/hasn't been checked yet/i);
    await expect(t.asUser(owner, (tx) => ordersMod.findSellableItem(tx, it[9].item_code))).rejects.toThrow(/damaged/i);
    expect(await inQueue(it[8].id)).toBe(false); expect(await inQueue(it[9].id)).toBe(false);

    await expect(t.asUser(fulfill, (tx) => listings.inspectItem(tx, it[8].id, { outcome: "restock" }))).rejects.toThrow(/owner, a partner or an inventory assistant/i);
    await expect(t.asUser(assistant, (tx) => listings.inspectItem(tx, it[0].id, { outcome: "restock" }))).rejects.toThrow(/isn't waiting to be checked/i);
    await expect(t.asUser(assistant, (tx) => listings.inspectItem(tx, it[8].id, { outcome: "damaged" }))).rejects.toThrow(/what's wrong/i);
    // restock with a new condition and the flaw noted
    expect(await t.asUser(assistant, (tx) => listings.inspectItem(tx, it[8].id, { outcome: "restock", condition: "fair", defects: "Small mark on the hem" }))).toMatchObject({ status: "in_stock" });
    expect((await t.asUser(owner, (tx) => tx`select status, condition, defects, sold_at, notes from items where id = ${it[8].id}`))[0]).toMatchObject({ status: "in_stock", condition: "fair", defects: "Small mark on the hem", sold_at: null });
    expect(await inQueue(it[8].id)).toBe(true);
    expect((await stockRow("Stockcheck"))[0]).toMatchObject({ available: 6, returned: 0, damaged: 1 });
    // a returned item that turns out damaged: out of available, drafts closed, live listing flagged
    await t.asUser(owner, async (tx) => {
      await tx`insert into listings(item_id, channel_id, status) values (${it[1].id}, ${ebay}, 'draft'), (${it[1].id}, ${poshmark}, 'active')`;
      await tx`update items set status = 'returned' where id = ${it[1].id}`;
    });
    expect(await t.asUser(assistant, (tx) => listings.inspectItem(tx, it[1].id, { outcome: "damaged", defects: "Torn seam" }))).toMatchObject({ status: "damaged", delistTasks: 1 });
    expect((await t.asUser(owner, (tx) => tx`select status from listings where item_id = ${it[1].id} order by status`)).map((r) => r.status)).toEqual(["delist_needed", "ended"]);
    expect((await stockRow("Stockcheck"))[0]).toMatchObject({ available: 5, damaged: 2 });
    expect(await inQueue(it[1].id)).toBe(false);
    await expect(t.asUser(owner, (tx) => listings.createDraft(tx, { itemId: it[1].id, channelId: ebay }))).rejects.toThrow(/damaged/i);
    // a damaged item that gets mended goes back in stock
    expect(await t.asUser(owner, (tx) => listings.inspectItem(tx, it[9].id, { outcome: "restock", defects: "Mended" }))).toMatchObject({ status: "in_stock" });
    expect((await stockRow("Stockcheck"))[0]).toMatchObject({ available: 6, damaged: 1 });
  });
});

describe("listings to update now", () => {
  it("groups every kind of to-do by marketplace and completes each kind correctly", async () => {
    const ordersMod = await import("@/server/orders");
    const before = new Set((await t.asUser(owner, (tx) => listings.listUpdateTasks(tx))).map((x) => x.id));
    // take-down: a cross-listed item sells on eBay while still live on Poshmark
    const cross = await makeItem("Inbox cross listed");
    const crossListing = await t.asUser(owner, async (tx) => {
      const id = (await tx`insert into listings(item_id, channel_id, status, external_url) values (${cross.id}, ${poshmark}, 'active', 'https://posh.example/listing/1') returning id`)[0].id as string;
      await tx`insert into listings(item_id, channel_id, status) values (${cross.id}, ${ebay}, 'active')`;
      await tx`update items set status = 'listed' where id = ${cross.id}`;
      await ordersMod.createManualOrder(tx, { channelId: ebay, lines: [{ itemId: cross.id, grossCents: 4000 }], userId: owner });
      return id;
    });
    // quantity: one of three on a Poshmark quantity listing sells on eBay
    const three = await makeUnits("Inbox trio", 3);
    const trio = await liveQuantityListing(three, three.items.map((i) => i.id), poshmark);
    await t.asUser(owner, (tx) => ordersMod.createManualOrder(tx, { channelId: ebay, lines: [{ itemId: three.items[0].id, grossCents: 2500 }], userId: owner }));
    // price: a markdown on a live eBay listing (the kind Move It Along raises)
    const priced = await makeItem("Inbox price change");
    const pricedListing = await t.asUser(owner, async (tx) => {
      const id = (await tx`insert into listings(item_id, channel_id, status, price_cents) values (${priced.id}, ${ebay}, 'active', 4000) returning id`)[0].id as string;
      await tx`update items set status = 'listed' where id = ${priced.id}`;
      await tx`insert into tasks (kind, title, item_id, listing_id, data) values ('update_price', 'Update price on eBay', ${priced.id}, ${id}, ${tx.json({ from: 4000, to: 3200 })})`;
      return id;
    });
    // pause: a listed item goes on hold
    const paused = await makeItem("Inbox hold");
    const pausedListing = await t.asUser(owner, async (tx) => {
      const id = (await tx`insert into listings(item_id, channel_id, status) values (${paused.id}, ${ebay}, 'active') returning id`)[0].id as string;
      await tx`update items set status = 'listed' where id = ${paused.id}`;
      await ordersMod.holdItem(tx, paused.item_code, { reason: "Inbox test", userId: owner });
      return id;
    });

    const mine = (await t.asUser(fulfill, (tx) => listings.listUpdateTasks(tx))).filter((x) => !before.has(x.id));
    const groups = listings.groupUpdateTasks(mine);
    expect(groups.map((g) => g.channelName).sort()).toEqual(["Poshmark", "eBay"]);
    const posh = groups.find((g) => g.channelName === "Poshmark")!, eb = groups.find((g) => g.channelName === "eBay")!;
    expect(posh.tasks.map((x) => x.kind).sort()).toEqual(["delist", "update_quantity"]);
    expect(eb.tasks.map((x) => x.kind).sort()).toEqual(["pause_listing", "update_price"]);
    expect(posh.urgent).toBe(2); expect(eb.urgent).toBe(1);
    const delist = posh.tasks.find((x) => x.kind === "delist")!, qty = posh.tasks.find((x) => x.kind === "update_quantity")!;
    const price = eb.tasks.find((x) => x.kind === "update_price")!, pause = eb.tasks.find((x) => x.kind === "pause_listing")!;
    expect(delist).toMatchObject({ change_to: "Remove this listing.", external_url: "https://posh.example/listing/1", item_code: cross.item_code, overdue: false });
    expect(qty).toMatchObject({ change_to: "Set the quantity to 2.", units_left: 2, listing_id: trio });
    expect(price).toMatchObject({ change_to: "Change the price to $32.00 (it is $40.00 now).", urgency: "normal" });
    expect(pause.change_to).toBe("Pause or remove this listing until the hold is lifted.");

    // an urgent to-do left for over an hour is flagged, and its marketplace sorts first
    await t.asService((tx) => tx`update tasks set due_at = now() - interval '3 hours', created_at = now() - interval '3 hours' where id = ${pause.id}`);
    const later = (await t.asUser(fulfill, (tx) => listings.listUpdateTasks(tx))).filter((x) => !before.has(x.id));
    expect(later.find((x) => x.id === pause.id)).toMatchObject({ overdue: true });
    expect(later.find((x) => x.id === pause.id)!.waiting_minutes).toBeGreaterThanOrEqual(179);
    expect(later[0].id).toBe(pause.id); // urgent and oldest first
    expect(listings.groupUpdateTasks(later)[0]).toMatchObject({ channelName: "eBay", overdue: 1 });
    expect((await t.asUser(fulfill, (tx) => listings.countUpdateTasks(tx))).overdue).toBeGreaterThanOrEqual(1);

    // Done, one kind at a time
    await expect(t.asUser(assistant, (tx) => listings.completeUpdateTask(tx, qty.id, assistant))).rejects.toThrow();
    expect(await t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, qty.id, fulfill))).toEqual({ kind: "update_quantity" });
    expect((await t.asUser(owner, (tx) => tx`select quantity, status from listings where id = ${trio}`))[0]).toMatchObject({ quantity: 2, status: "active" });
    expect(await statusOf("tasks", qty.id)).toBe("done");

    expect(await t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, delist.id, fulfill))).toEqual({ kind: "delist" });
    expect(await statusOf("listings", crossListing)).toBe("ended");

    await expect(t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, price.id, fulfill))).rejects.toThrow(/only the owner/i); // a price is the owner's call
    expect(await t.asUser(owner, (tx) => listings.completeUpdateTask(tx, price.id, owner))).toEqual({ kind: "update_price" });
    expect((await t.asUser(owner, (tx) => tx`select price_cents from listings where id = ${pricedListing}`))[0].price_cents).toBe(3200);

    expect(await t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, pause.id, fulfill))).toEqual({ kind: "pause_listing" });
    expect((await t.asUser(owner, (tx) => tx`select paused_at, status from listings where id = ${pausedListing}`))[0]).toMatchObject({ status: "active" });
    expect((await t.asUser(owner, (tx) => tx`select paused_at from listings where id = ${pausedListing}`))[0].paused_at).not.toBeNull();

    await expect(t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, pause.id, fulfill))).rejects.toThrow(/already taken care of/i);
    await expect(t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, "not-a-task", fulfill))).rejects.toThrow(/already taken care of/i);
    expect((await t.asUser(fulfill, (tx) => listings.listUpdateTasks(tx))).filter((x) => !before.has(x.id))).toEqual([]);
  });
});

describe("undoing a sale leaves listings, the queue and stock consistent", () => {
  const undo = (saleId: string) => t.asUser(owner, async (tx) => {
    // core.cancelSale restores quantity listings itself now; no second pass
    await core.cancelSale(tx, saleId);
  });
  const sell = (itemId: string, channelId: string) => t.asUser(owner, async (tx) => (await core.recordSale(tx, { itemId, channelId, grossCents: 2500, userId: owner })).saleId);
  const openTasks = (listingId: string) => t.asUser(owner, (tx) => tx`select kind, title, urgency from tasks where listing_id = ${listingId} and status = 'open' order by created_at`);

  it("an item with its own listings: the sold one is approved again, the take-down is withdrawn", async () => {
    const it1 = await makeUnits("Undo single", 1);
    const [onEbay, onPosh] = await t.asUser(owner, async (tx) => {
      const rows = await tx`insert into listings(item_id, channel_id, status, title, price_cents) values (${it1.items[0].id}, ${ebay}, 'active', 'x', 2500), (${it1.items[0].id}, ${poshmark}, 'active', 'x', 2500) returning id, channel_id`;
      await tx`update items set status = 'listed' where id = ${it1.items[0].id}`;
      return [rows.find((r) => r.channel_id === ebay)!.id as string, rows.find((r) => r.channel_id === poshmark)!.id as string];
    });
    const sale = await sell(it1.items[0].id, ebay);
    expect(await statusOf("listings", onEbay)).toBe("sold"); expect(await statusOf("listings", onPosh)).toBe("delist_needed");
    expect((await stockRow("Undo single"))[0]).toMatchObject({ available: 0, reserved: 1, listed: 0 });
    await undo(sale);
    expect(await statusOf("listings", onEbay)).toBe("ready"); // it closed on eBay when it sold; approved and ready to post again
    expect(await statusOf("listings", onPosh)).toBe("active");
    expect(await openTasks(onPosh)).toEqual([]);
    expect(await statusOf("items", it1.items[0].id)).toBe("listed");
    expect(await inQueue(it1.items[0].id)).toBe(false); // still live on Poshmark
    expect((await stockRow("Undo single"))[0]).toMatchObject({ available: 1, reserved: 0, listed: 1, listed_by: { Poshmark: 1 } });
    expect((await t.asUser(owner, (tx) => listings.getStockItems(tx, { productId: it1.productId, variantId: it1.variantId }))).items[0].listings.map((l) => [l.channel_name, l.status]).sort())
      .toEqual([["Poshmark", "active"], ["eBay", "ready"]]);
  });

  it("a quantity listing: sold elsewhere, then undone before she lowered the count", async () => {
    const u = await makeUnits("Undo trio", 3);
    const trio = await liveQuantityListing(u, u.items.map((i) => i.id), poshmark);
    const sale = await sell(u.items[1].id, ebay);
    expect((await openTasks(trio)).map((x) => x.kind)).toEqual(["update_quantity"]);
    expect(await t.asUser(owner, (tx) => listings.quantityRemaining(tx, trio))).toEqual({ total: 3, remaining: 2 });
    await undo(sale);
    expect(await openTasks(trio)).toEqual([]); // nothing to change on Poshmark after all
    expect(await statusOf("items", u.items[1].id)).toBe("listed");
    expect(await t.asUser(owner, (tx) => listings.quantityRemaining(tx, trio))).toEqual({ total: 3, remaining: 3 });
    expect(await inQueue(u.items[1].id)).toBe(false);
    expect(await t.asUser(owner, (tx) => listings.availableIdentical(tx, u.productId, u.variantId))).toBe(0);
    expect((await stockRow("Undo trio"))[0]).toMatchObject({ available: 3, reserved: 0, listed: 3, listed_by: { Poshmark: 3 } });
    await undo(sale); // safe to run twice: nothing changes
    expect(await openTasks(trio)).toEqual([]);
    expect(await t.asUser(owner, (tx) => listings.quantityRemaining(tx, trio))).toEqual({ total: 3, remaining: 3 });
  });

  it("a quantity listing: undone after she had already lowered the count asks her to raise it back", async () => {
    const u = await makeUnits("Undo lowered", 3);
    const trio = await liveQuantityListing(u, u.items.map((i) => i.id), poshmark);
    const sale = await sell(u.items[0].id, ebay);
    const task = (await t.asUser(owner, (tx) => listings.listUpdateTasks(tx))).find((x) => x.listing_id === trio)!;
    await t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, task.id, fulfill));
    expect((await t.asUser(owner, (tx) => tx`select quantity from listings where id = ${trio}`))[0].quantity).toBe(2);
    await undo(sale);
    const open = await openTasks(trio);
    expect(open).toEqual([{ kind: "update_quantity", title: "Raise the quantity on Poshmark to 3", urgency: "normal" }]);
    const again = (await t.asUser(owner, (tx) => listings.listUpdateTasks(tx))).find((x) => x.listing_id === trio)!;
    expect(again.change_to).toBe("Set the quantity to 3.");
    await t.asUser(fulfill, (tx) => listings.completeUpdateTask(tx, again.id, fulfill));
    expect((await t.asUser(owner, (tx) => tx`select quantity from listings where id = ${trio}`))[0].quantity).toBe(3);
    expect((await stockRow("Undo lowered"))[0]).toMatchObject({ available: 3, listed: 3 });
  });

  it("a quantity listing whose last unit sold: on its own marketplace, and on another one", async () => {
    const u = await makeUnits("Undo last one", 2);
    const pair = await liveQuantityListing(u, [u.items[0].id], poshmark); // one left on Poshmark
    const other = await liveQuantityListing(u, [u.items[1].id], mercari);
    // sold on its own marketplace: the listing closes as sold there
    const s1 = await sell(u.items[0].id, poshmark);
    expect(await statusOf("listings", pair)).toBe("sold");
    await undo(s1);
    expect(await statusOf("listings", pair)).toBe("active");
    expect(await statusOf("items", u.items[0].id)).toBe("listed");
    expect((await openTasks(pair))).toEqual([{ kind: "update_quantity", title: "Check the quantity on Poshmark: it should be 1", urgency: "normal" }]);
    // sold somewhere else: an urgent take-down is raised, then withdrawn when the sale is undone
    const s2 = await sell(u.items[1].id, ebay);
    expect(await statusOf("listings", other)).toBe("delist_needed");
    expect((await openTasks(other)).map((x) => x.kind)).toEqual(["delist"]);
    await undo(s2);
    expect(await statusOf("listings", other)).toBe("active");
    expect(await openTasks(other)).toEqual([]);
    expect(await statusOf("items", u.items[1].id)).toBe("listed");
    expect((await stockRow("Undo last one"))[0]).toMatchObject({ available: 2, reserved: 0, listed: 2, listed_by: { Poshmark: 1, Mercari: 1 } });
    expect(await inQueue(u.items[0].id)).toBe(false); expect(await inQueue(u.items[1].id)).toBe(false);
  });

  it("canceling a whole order and removing one item both go through the same undo", async () => {
    const ordersMod = await import("@/server/orders");
    const u = await makeUnits("Undo order", 3);
    const trio = await liveQuantityListing(u, u.items.map((i) => i.id), poshmark);
    const orderId = (await t.asUser(owner, (tx) => ordersMod.createManualOrder(tx, { channelId: ebay, lines: u.items.slice(0, 2).map((i) => ({ itemId: i.id, grossCents: 2500 })), userId: owner }))).orderId;
    expect((await openTasks(trio)).map((x) => x.kind)).toEqual(["update_quantity", "update_quantity"]);
    const firstSale = (await t.asUser(owner, (tx) => tx`select id from sales where order_id = ${orderId} and item_id = ${u.items[0].id}`))[0].id;
    await t.asUser(owner, (tx) => ordersMod.removeOrderItem(tx, orderId, firstSale));
    expect(await statusOf("items", u.items[0].id)).toBe("listed");
    expect(await openTasks(trio)).toHaveLength(1);
    expect((await t.asUser(owner, (tx) => listings.listUpdateTasks(tx))).find((x) => x.listing_id === trio)!.change_to).toBe("Set the quantity to 2."); // counted live, not from the stale title
    await t.asUser(owner, (tx) => ordersMod.cancelOrder(tx, orderId));
    expect(await openTasks(trio)).toEqual([]);
    expect((await t.asUser(owner, (tx) => tx`select status from items where id in ${tx(u.items.map((i) => i.id))}`)).map((r) => r.status)).toEqual(["listed", "listed", "listed"]);
    expect((await stockRow("Undo order"))[0]).toMatchObject({ available: 3, reserved: 0, listed: 3 });
    expect(await t.asUser(owner, (tx) => listings.quantityRemaining(tx, trio))).toEqual({ total: 3, remaining: 3 });
  });
});
