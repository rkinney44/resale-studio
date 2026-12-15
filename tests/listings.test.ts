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
