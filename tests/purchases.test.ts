import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { testDb, denied } from "./helpers";

// The screens and form actions are exercised below against the real database. Only the sign-in lookup is replaced
// (there is no browser cookie in a test); everything after it, including row level security, is the real thing.
const who = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/auth", () => ({
  requireFin: async () => who.ctx, requireUser: async () => who.ctx, getCtx: async () => who.ctx,
  can: (c: { isAdmin: boolean; canFin: boolean }, area: string) => (area === "finance" ? c.isAdmin && c.canFin : true),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let pur: typeof import("@/server/purchases");
let owner: string, assistant: string, accountant: string;

const bytes = (s: string) => new TextEncoder().encode(s);

beforeAll(async () => {
  t = await testDb("purchases");
  core = await import("@/server/core"); pur = await import("@/server/purchases");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant"); accountant = await t.makeUser("accountant");
});

describe("amounts", () => {
  it("works out exact stored amounts and refuses totals that don't add up", () => {
    expect(pur.resolveAmounts({ costBasis: "verified", totalCents: 12345, shippingCents: 1000, taxCents: 345, discountCents: 500 }))
      .toEqual({ merchandiseCents: 11500, shippingCents: 1000, taxCents: 345, discountCents: 500, totalCents: 12345 });
    expect(pur.resolveAmounts({ costBasis: "estimated", merchandiseCents: 5000 }).totalCents).toBe(5000);
    expect(() => pur.resolveAmounts({ costBasis: "verified", merchandiseCents: 10000, shippingCents: 500, totalCents: 10400 })).toThrow(/don't add up/i);
    expect(() => pur.resolveAmounts({ costBasis: "verified" })).toThrow(/what you paid/i);
    expect(() => pur.resolveAmounts({ costBasis: "verified", totalCents: 100, shippingCents: 500 })).toThrow(/more than the total/i);
    // unknown is null, never zero, even if a number was typed
    expect(pur.resolveAmounts({ costBasis: "unknown", merchandiseCents: 0, totalCents: 0 })).toMatchObject({ merchandiseCents: null, totalCents: null });
  });
  it("reads item numbers and ranges", () => {
    expect(pur.parseItemCodes("ITM-000003, 5 7-9 itm-12..itm-14").seqs).toEqual([3, 5, 7, 8, 9, 12, 13, 14]);
    expect(pur.parseItemCodes("ITM-000001 to ITM-000003, banana")).toEqual({ seqs: [1, 2, 3], invalid: ["BANANA"] });
    expect(pur.parseItemCodes("ITM-2 - ITM-4").seqs).toEqual([2, 3, 4]);
  });
});

describe("acceptance: importing a historical receipt", () => {
  let docId: string, lotId: string;
  const sha = () => pur.sha256Hex(bytes("receipt one bytes"));
  it("stores the document without creating a purchase", async () => {
    const p = pur.receiptPath("application/pdf", "nordstrom.pdf", new Date(2024, 4, 2))!;
    expect(p.path).toMatch(/^documents\/2024\/[0-9a-f-]{36}\.pdf$/);
    expect(pur.receiptPath("text/plain", "x.txt")).toBeNull();
    expect(pur.receiptPath("", "IMG_1.JPG")?.mime).toBe("image/jpeg");
    const r = await t.asUser(owner, (tx) => pur.registerDocument(tx, { kind: "receipt", storagePath: p.path, filename: "nordstrom.pdf", mime: p.mime, sha256: sha(), aiConfigured: false, userId: owner }));
    expect(r.status).toBe("created"); docId = r.id;
    const d = await t.asUser(owner, (tx) => pur.getDocument(tx, docId));
    expect(d).toMatchObject({ extract_status: "not_configured", lot_id: null, sha256: sha(), duplicate_of: null });
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from purchase_lots`))[0].n).toBe(0);
    expect((await t.asUser(owner, (tx) => pur.listUnmatchedDocuments(tx))).map((x) => x.id)).toEqual([docId]);
  });
  it("blocks an exact duplicate (same bytes) and points at the original", async () => {
    const r = await t.asUser(owner, (tx) => pur.registerDocument(tx, { storagePath: "documents/2024/other.pdf", filename: "copy.pdf", mime: "application/pdf", sha256: sha(), aiConfigured: false, userId: owner }));
    expect(r.status).toBe("duplicate");
    if (r.status !== "duplicate") throw new Error("expected duplicate");
    expect(r.original.id).toBe(docId);
    const dup = await t.asUser(owner, (tx) => pur.getDocument(tx, r.id));
    expect(dup!.duplicate_of).toBe(docId);
    // the copy never shows as an unmatched receipt and can never become a purchase
    expect((await t.asUser(owner, (tx) => pur.listUnmatchedDocuments(tx))).length).toBe(1);
    await expect(t.asUser(owner, (tx) => pur.verifyReceipt(tx, r.id, { purchase: { costBasis: "verified", totalCents: 100 } }, owner))).rejects.toThrow(/copy of a receipt/i);
  });
  it("keeps AI output as a suggestion: nothing becomes a purchase until a person verifies", async () => {
    const hi = (value: unknown) => ({ value, confidence: "high" as const });
    const status = await t.asUser(owner, (tx) => pur.saveExtraction(tx, docId, { ok: true, model: "test-model", data: {
      supplier: hi("Nordstrom Rack"), purchase_date: hi("2024-05-02"), total_cents: hi(21398), merchandise_cents: hi(19000), shipping_cents: hi(999), tax_cents: hi(1899),
      discount_cents: hi(500), payment_method: { value: "Visa", confidence: "low" }, lines: [{ description: "Dress", quantity: 4, unit_price_cents: 4750, confidence: "medium" }] } as never }));
    expect(status).toBe("extracted");
    const rows = await t.asUser(owner, (tx) => tx`select (select count(*)::int from purchase_lots) as lots, (select count(*)::int from ai_suggestions where kind = 'receipt' and status = 'pending') as pending`);
    expect(rows[0]).toEqual({ lots: 0, pending: 1 });
    expect((await t.asUser(owner, (tx) => pur.getDocument(tx, docId)))!.extracted!.ai!.supplier.value).toBe("Nordstrom Rack");
  });
  it("refuses amounts that don't add up, then verification creates the purchase with exact amounts", async () => {
    await expect(t.asUser(owner, (tx) => pur.verifyReceipt(tx, docId, { purchase: { supplierName: "Nordstrom Rack", purchaseDate: "2024-05-02", costBasis: "verified", merchandiseCents: 19000, shippingCents: 999, taxCents: 1899, discountCents: 500, totalCents: 21400 } }, owner)))
      .rejects.toThrow(/off by \$0\.02/);
    const r = await t.asUser(owner, (tx) => pur.verifyReceipt(tx, docId, {
      purchase: { supplierName: "  nordstrom  rack ", purchaseDate: "2024-05-02", costBasis: "verified", totalCents: 21398, shippingCents: 999, taxCents: 1899, discountCents: 500, paymentMethod: "Visa" },
      lines: [{ description: "Dress", quantity: 4, unitPriceCents: 4750 }, { description: "", quantity: null, unitPriceCents: null }] }, owner));
    expect(r.status).toBe("created");
    if (r.status !== "created") throw new Error("expected created");
    lotId = r.lotId;
    const lot = (await t.asUser(owner, (tx) => tx`select l.*, s.name as supplier from purchase_lots l join suppliers s on s.id = l.supplier_id where l.id = ${lotId}`))[0];
    expect(lot).toMatchObject({ merchandise_cents: 19000, shipping_cents: 999, tax_cents: 1899, discount_cents: 500, total_landed_cents: 21398, cost_basis: "verified", qty_purchased: 4, supplier: "nordstrom rack", created_by: owner });
    const d = (await t.asUser(owner, (tx) => pur.getDocument(tx, docId)))!;
    expect(d).toMatchObject({ extract_status: "verified", lot_id: lotId, verified_by: owner });
    expect(d.verified_at).toBeInstanceOf(Date);
    expect((d.extracted!.verified as { lines: unknown[] }).lines).toEqual([{ description: "Dress", quantity: 4, unit_price_cents: 4750 }]);
    expect(d.extracted!.ai).toBeTruthy(); // the original AI reading is kept next to what she confirmed
    expect((await t.asUser(owner, (tx) => tx`select status, reviewed_by from ai_suggestions where kind = 'receipt'`))[0]).toEqual({ status: "accepted", reviewed_by: owner });
    await expect(t.asUser(owner, (tx) => pur.verifyReceipt(tx, docId, { purchase: { costBasis: "verified", totalCents: 1 } }, owner))).rejects.toThrow(/already attached/i);
    expect((await t.asUser(owner, (tx) => pur.listUnmatchedDocuments(tx))).length).toBe(0);
  });
  it("flags a probable duplicate (same supplier, date and total) and lets her decide", async () => {
    const mk = (s: string) => t.asUser(owner, (tx) => pur.registerDocument(tx, { storagePath: `documents/2024/${s}.jpg`, filename: `${s}.jpg`, mime: "image/jpeg", sha256: pur.sha256Hex(bytes(s)), aiConfigured: false, userId: owner }));
    const photo = await mk("photo of the same receipt"), other = await mk("a genuinely different purchase");
    const same = { supplierName: "NORDSTROM RACK", purchaseDate: "2024-05-02", costBasis: "verified" as const, totalCents: 21398 };
    const warn = await t.asUser(owner, (tx) => pur.verifyReceipt(tx, photo.id, { purchase: same }, owner));
    expect(warn.status).toBe("probable_duplicate");
    if (warn.status !== "probable_duplicate") throw new Error("expected warning");
    expect(warn.matches.map((m) => m.id)).toEqual([lotId]);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from purchase_lots`))[0].n).toBe(1); // nothing was created by the warning
    // decision 1: it is the same purchase, so attach the photo to it
    const att = await t.asUser(owner, (tx) => pur.verifyReceipt(tx, photo.id, { purchase: same, decision: { attachTo: lotId } }, owner));
    expect(att).toEqual({ status: "attached", lotId });
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from documents where lot_id = ${lotId}`))[0].n).toBe(2);
    // decision 2: it really is a second purchase, so create it anyway
    const made = await t.asUser(owner, (tx) => pur.verifyReceipt(tx, other.id, { purchase: same, decision: "new" }, owner));
    expect(made.status).toBe("created");
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from purchase_lots`))[0].n).toBe(2);
    // a different total is not flagged
    expect(await t.asUser(owner, (tx) => pur.probableDuplicates(tx, { supplierName: "Nordstrom Rack", purchaseDate: "2024-05-02", totalCents: 21399 }))).toEqual([]);
  });
});

describe("acceptance: allocating costs", () => {
  let lotId: string, items: { id: string; item_code: string }[];
  const costs = () => t.asUser(owner, (tx) => tx<{ id: string; cost_cents: number | null; cost_status: string; method: string | null }[]>`
    select i.id, c.cost_cents, c.cost_status, c.method from items i join item_costs c on c.item_id = i.id where i.lot_id = ${lotId} order by i.item_seq`);
  it("splits by retail price so the parts add up exactly, and the preview matches what is saved", async () => {
    await t.asUser(owner, async (tx) => {
      lotId = (await pur.createPurchase(tx, { supplierName: "Lulus", purchaseDate: "2025-01-10", costBasis: "verified", merchandiseCents: 10000, shippingCents: 1001, taxCents: 0, discountCents: 0, qtyPurchased: 3 }, owner)).id;
      items = [];
      for (const retail of [9900, 4900, 2900]) {
        const p = (await tx`insert into products(name, retail_cents) values (${"P" + retail}, ${retail}) returning id`)[0].id;
        items.push(...(await core.createItems(tx, { count: 1, productId: p, lotId })));
      }
    });
    const pre = await t.asUser(owner, (tx) => pur.previewAllocation(tx, lotId, "by_retail"));
    expect(pre).toMatchObject({ method: "by_retail", fellBack: false, totalCents: 11001, sumCents: 11001, exact: true });
    const before = await costs();
    expect(before.every((c) => c.cost_cents === null)).toBe(true); // a preview writes nothing
    const r = await t.asUser(owner, (tx) => pur.applyAllocation(tx, lotId, "by_retail", owner));
    expect(r.check).toMatchObject({ totalCents: 11001, allocatedCents: 11001, differenceCents: 0, unknownItems: 0, exact: true });
    const after = await costs();
    expect(after.map((c) => c.cost_cents)).toEqual(pre.rows.map((x) => x.newCents));
    expect(after.reduce((s, c) => s + c.cost_cents!, 0)).toBe(11001);
    expect(after[0].cost_cents!).toBeGreaterThan(after[1].cost_cents!); // pricier item carries more cost
    expect(after.every((c) => c.cost_status === "verified" && c.method === "by_retail")).toBe(true);
  });
  it("keeps a cost set by hand and re-spreads the rest so the total is still exact", async () => {
    await t.asUser(owner, (tx) => pur.overrideItemCost(tx, lotId, items[2].id, 1234, "verified", owner));
    const c = await costs();
    expect(c[2]).toMatchObject({ cost_cents: 1234, method: "manual" });
    expect(c.reduce((s, x) => s + x.cost_cents!, 0)).toBe(11001);
    expect(c[0].cost_cents! + c[1].cost_cents!).toBe(11001 - 1234);
    const got = (await t.asUser(owner, (tx) => pur.getPurchase(tx, lotId)))!;
    expect(got.check.exact).toBe(true);
    // more by hand than the purchase cost is refused and nothing changes
    await expect(t.asUser(owner, (tx) => pur.overrideItemCost(tx, lotId, items[1].id, 999999, "verified", owner))).rejects.toThrow(/more than this purchase/i);
    expect((await costs()).reduce((s, x) => s + x.cost_cents!, 0)).toBe(11001);
    // undoing the by-hand cost puts the item back into the shared split
    await t.asUser(owner, (tx) => pur.clearItemOverride(tx, lotId, items[2].id, owner));
    const back = await costs();
    expect(back[2].method).toBe("by_retail"); expect(back.reduce((s, x) => s + x.cost_cents!, 0)).toBe(11001);
  });
  it("falls back to an even split, and says so, when a retail price is missing", async () => {
    await t.asUser(owner, async (tx) => { items.push(...(await core.createItems(tx, { count: 1, quickName: "no retail price", lotId }))); });
    const pre = await t.asUser(owner, (tx) => pur.previewAllocation(tx, lotId, "by_retail"));
    expect(pre).toMatchObject({ method: "equal", fellBack: true, exact: true });
    const r = await t.asUser(owner, (tx) => pur.applyAllocation(tx, lotId, "by_retail", owner));
    expect(r.fellBack).toBe(true);
    const c = await costs();
    expect(c.map((x) => x.cost_cents)).toEqual([2751, 2750, 2750, 2750]);
  });
  it("by hand: shows the difference until the hand-entered costs add up", async () => {
    await t.asUser(owner, (tx) => pur.applyAllocation(tx, lotId, "manual", owner));
    await t.asUser(owner, async (tx) => { for (const [k, cents] of [5000, 3000, 2000, 1000].entries()) await pur.overrideItemCost(tx, lotId, items[k].id, cents, "verified", owner); });
    let got = (await t.asUser(owner, (tx) => pur.getPurchase(tx, lotId)))!;
    expect(got.check).toMatchObject({ allocatedCents: 11000, differenceCents: 1, exact: false });
    await t.asUser(owner, (tx) => pur.overrideItemCost(tx, lotId, items[3].id, 1001, "verified", owner));
    got = (await t.asUser(owner, (tx) => pur.getPurchase(tx, lotId)))!;
    expect(got.check).toMatchObject({ differenceCents: 0, exact: true });
  });
  it("editing the purchase amounts re-spreads item costs", async () => {
    await t.asUser(owner, async (tx) => {
      for (const it of items) await pur.clearItemOverride(tx, lotId, it.id, owner);
      await pur.applyAllocation(tx, lotId, "equal", owner);
      const r = await pur.updatePurchase(tx, lotId, { supplierName: "Lulus", purchaseDate: "2025-01-10", costBasis: "estimated", merchandiseCents: 8000, shippingCents: 0, taxCents: 0, discountCents: 0 }, owner);
      expect(r).toEqual({ totalCents: 8000, itemsRecosted: 4 });
    });
    const c = await costs();
    expect(c.map((x) => x.cost_cents)).toEqual([2000, 2000, 2000, 2000]);
    expect(c.every((x) => x.cost_status === "estimated")).toBe(true);
  });
});

describe("acceptance: unknown cost is not zero", () => {
  it("an 'I don't know what I paid' purchase leaves its items unknown", async () => {
    await t.asUser(owner, async (tx) => {
      const lot = await pur.createPurchase(tx, { supplierName: "Estate sale", costBasis: "unknown", merchandiseCents: 0, shippingCents: 0 }, owner);
      const row = (await tx`select merchandise_cents, total_landed_cents, cost_basis from purchase_lots where id = ${lot.id}`)[0];
      expect(row).toEqual({ merchandise_cents: null, total_landed_cents: null, cost_basis: "unknown" });
      const its = await core.createItems(tx, { count: 3, quickName: "estate blouse", lotId: lot.id });
      const pre = await pur.previewAllocation(tx, lot.id, "equal");
      expect(pre.totalCents).toBeNull(); expect(pre.rows.every((r) => r.newCents === null)).toBe(true); expect(pre.exact).toBe(false);
      const r = await pur.applyAllocation(tx, lot.id, "equal", owner);
      expect(r.totalCents).toBeNull();
      const c = await tx`select cost_cents, cost_status from item_costs where item_id in ${tx(its.map((i) => i.id))}`;
      expect(c.every((x) => x.cost_cents === null && x.cost_status === "unknown")).toBe(true);
      const got = (await pur.getPurchase(tx, lot.id))!;
      expect(got.check).toMatchObject({ totalCents: null, unknownItems: 3, differenceCents: null, exact: false });
      // selling one keeps profit empty rather than pretending the cost was zero
      const s = await core.recordSale(tx, { itemId: its[0].id, grossCents: 2500, noOrder: true });
      expect((await tx`select profit_cents from v_sale_profit where sale_id = ${s.saleId}`)[0].profit_cents).toBeNull();
    });
  });
});

describe("attaching existing items and the cost queue", () => {
  let lotA: string, loose: { id: string; item_code: string; item_seq: number }[];
  it("attaches scanned items and ranges to a purchase and re-spreads the cost", async () => {
    await t.asUser(owner, async (tx) => {
      loose = await core.createItems(tx, { count: 6, quickName: "vintage tee" });
      await core.reserveLabels(tx, 1);
      lotA = (await pur.createPurchase(tx, { supplierName: "Goodwill", purchaseDate: "2023-08-01", costBasis: "estimated", merchandiseCents: 1000 }, owner)).id;
      const r = await pur.attachItems(tx, lotA, `${loose[0].item_code} ${loose[1].item_seq}-${loose[3].item_seq}, ITM-999999, nope`, owner);
      expect(r).toMatchObject({ attached: 4, alreadyHere: 0, notFound: ["NOPE", "ITM-999999"], costKnown: true });
      const c = await tx`select c.cost_cents, c.cost_status from item_costs c join items i on i.id = c.item_id where i.lot_id = ${lotA}`;
      expect(c.map((x) => x.cost_cents)).toEqual([250, 250, 250, 250]); expect(c.every((x) => x.cost_status === "estimated")).toBe(true);
      expect((await tx`select qty_received from purchase_lots where id = ${lotA}`)[0].qty_received).toBe(4);
      // an item already in another purchase is left where it is
      const other = (await pur.createPurchase(tx, { supplierName: "Goodwill", costBasis: "unknown" }, owner)).id;
      const again = await pur.attachItems(tx, other, loose[0].item_code, owner);
      expect(again.attached).toBe(0); expect(again.inOtherPurchase.length).toBe(1);
      // taking one out gives its share back to the others
      await pur.detachItem(tx, lotA, loose[3].id, owner);
      const after = await tx`select c.cost_cents from item_costs c join items i on i.id = c.item_id where i.lot_id = ${lotA} order by i.item_seq`;
      expect(after.map((x) => x.cost_cents)).toEqual([334, 333, 333]);
      expect((await tx`select cost_cents, cost_status from item_costs where item_id = ${loose[3].id}`)[0]).toEqual({ cost_cents: null, cost_status: "unknown" });
    });
  });
  it("groups unknown-cost items, settles a group in one step, and remembers 'still unknown'", async () => {
    const before = await t.asUser(owner, (tx) => pur.costProgress(tx));
    expect(before.verified + before.estimated + before.unknown).toBe(before.total);
    const byName = await t.asUser(owner, (tx) => pur.costQueue(tx, "name"));
    const tees = byName.find((g) => g.key === "name:vintage tee")!;
    expect(tees.count).toBe(3); // 6 made, 3 still in the Goodwill purchase with a cost
    // split one total across the group exactly, as an estimate
    const r = await t.asUser(owner, (tx) => pur.setGroupCost(tx, "name", tees.key, { cents: 1000, mode: "total", status: "estimated" }, owner));
    expect(r).toEqual({ items: 3, totalCents: 1000 });
    const c = await t.asUser(owner, (tx) => tx`select cost_cents, cost_status from item_costs where item_id in ${tx(tees.itemIds)} order by cost_cents desc`);
    expect(c.map((x) => x.cost_cents)).toEqual([334, 333, 333]); expect(c.every((x) => x.cost_status === "estimated")).toBe(true);
    await expect(t.asUser(owner, (tx) => pur.setGroupCost(tx, "name", tees.key, { cents: 1, mode: "each", status: "verified" }, owner))).rejects.toThrow(/already been taken care of/i);
    // "still unknown": the estate items leave the queue but stay unknown
    const byPurchase = await t.asUser(owner, (tx) => pur.costQueue(tx, "purchase"));
    const estate = byPurchase.find((g) => g.label.startsWith("Estate sale"))!;
    expect(estate.count).toBe(3); expect(estate.sold).toBe(1);
    expect(byPurchase[0].sold).toBeGreaterThan(0); // groups holding sold items come first
    await t.asUser(owner, (tx) => pur.skipGroup(tx, "purchase", estate.key, owner));
    expect((await t.asUser(owner, (tx) => pur.costQueue(tx, "purchase"))).find((g) => g.key === estate.key)).toBeUndefined();
    const prog = await t.asUser(owner, (tx) => pur.costProgress(tx));
    expect(prog.setAside).toBe(3); expect(prog.unknown).toBe(before.unknown - 3); expect(prog.estimated).toBe(before.estimated + 3);
    expect(await t.asUser(owner, (tx) => pur.bringBackSkipped(tx))).toBe(3);
    // assign a group to a purchase with a known cost
    await t.asUser(owner, async (tx) => {
      const lot = (await pur.createPurchase(tx, { supplierName: "Estate sale", purchaseDate: "2022-06-01", costBasis: "verified", merchandiseCents: 900 }, owner)).id;
      const key = (await pur.costQueue(tx, "name")).find((g) => g.key === "name:estate blouse")!.key;
      const a = await pur.assignGroupToPurchase(tx, "name", key, lot, owner);
      expect(a.attached).toBe(0); expect(a.inOtherPurchase.length).toBe(3); // they belong to the unknown-cost estate purchase already, so they are not silently moved
    });
  });
});

describe("access", () => {
  it("lets the accountant read purchases and receipts but change nothing; floor staff see none of it", async () => {
    const list = await t.asUser(accountant, (tx) => pur.listPurchases(tx));
    expect(list.length).toBeGreaterThan(2);
    expect(list.find((l) => l.supplier_name === "Estate sale" && l.cost_basis === "unknown")!.total_landed_cents).toBeNull();
    await expect(t.asUser(accountant, (tx) => pur.createPurchase(tx, { supplierName: "X", costBasis: "verified", merchandiseCents: 100 }, accountant))).rejects.toThrow();
    await expect(t.asUser(accountant, (tx) => pur.registerDocument(tx, { storagePath: "documents/2024/z.pdf", sha256: "abc", aiConfigured: false }))).rejects.toThrow();
    expect(await denied(t.asUser(assistant, (tx) => pur.listPurchases(tx)))).toBe(true);
    expect(await denied(t.asUser(assistant, (tx) => pur.listUnmatchedDocuments(tx)))).toBe(true);
    expect(await denied(t.asUser(assistant, (tx) => pur.costQueue(tx, "name")))).toBe(true);
    expect((await t.asUser(assistant, (tx) => pur.costProgress(tx))).total).toBe(0);
    expect(await denied(t.asUser(assistant, (tx) => tx`select * from cost_review_skips`))).toBe(true);
    await expect(t.asUser(assistant, (tx) => tx`insert into cost_review_skips(item_id) select id from items limit 1`)).rejects.toThrow();
  });
});

describe("screens and form actions (rendered on the server against the real database; not a browser test)", () => {
  const as = (userId: string, role: string) => { who.ctx = { userId, profile: { role, display_name: role }, canFin: true, isAdmin: role === "owner", db: <T,>(fn: (tx: never) => Promise<T>) => t.asUser(userId, fn as never) }; };
  const html = async (node: unknown) => renderToStaticMarkup((await node) as never);
  const sp = <T,>(v: T) => Promise.resolve(v);
  const redirected = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { const d = String((e as { digest?: string }).digest ?? ""); if (!d.startsWith("NEXT_REDIRECT")) throw e; return d.split(";")[2]; } };
  const form = (o: Record<string, string | File>) => { const fd = new FormData(); for (const [k, v] of Object.entries(o)) fd.set(k, v); return fd; };
  let lotId: string;

  it("renders the purchases list, new, detail, edit, costs and receipts screens", async () => {
    as(owner, "owner");
    const list = await html((await import("@/app/(app)/purchases/page")).default({ searchParams: sp({}) }));
    expect(list).toContain("Estate sale"); expect(list).toContain("Cost unknown"); expect(list).toContain("Best guess"); expect(list).toContain("New purchase");
    expect(list).not.toContain("$0.00"); // an unknown total is shown as Unknown, never as zero
    expect(await html((await import("@/app/(app)/purchases/page")).default({ searchParams: sp({ q: "zzz-nothing" }) }))).toContain("Nothing matches that search");
    expect(await html((await import("@/app/(app)/purchases/new/page")).default())).toContain("I don&#x27;t know what I paid");
    lotId = (await t.asUser(owner, (tx) => tx`select l.id from purchase_lots l join suppliers s on s.id = l.supplier_id where s.name = 'Lulus'`))[0].id;
    const Detail = (await import("@/app/(app)/purchases/[id]/page")).default;
    const detail = await html(Detail({ params: sp({ id: lotId }), searchParams: sp({ method: "by_retail" }) }));
    expect(detail).toContain("Split the cost across items"); expect(detail).toContain("Adds up to"); expect(detail).toContain("no retail price"); expect(detail).toContain("Add items you");
    expect(await html(Detail({ params: sp({ id: lotId }), searchParams: sp({}) }))).toContain("Everything adds up exactly");
    const unknownLot = (await t.asUser(owner, (tx) => tx`select id from purchase_lots where cost_basis = 'unknown' order by lot_seq limit 1`))[0].id;
    const u = await html(Detail({ params: sp({ id: unknownLot }), searchParams: sp({}) }));
    expect(u).toContain("It is not counted as $0 anywhere"); expect(u).not.toContain("Split the cost across items");
    expect(await html((await import("@/app/(app)/purchases/[id]/edit/page")).default({ params: sp({ id: lotId }) }))).toContain("Save changes");
    const Costs = (await import("@/app/(app)/purchases/costs/page")).default;
    for (const by of ["purchase", "product", "name"]) { const c = await html(Costs({ searchParams: sp({ by }) })); expect(c).toContain("How far along you are"); expect(c).toContain("Still unknown. Set aside for now"); }
    const rec = await html((await import("@/app/(app)/purchases/receipts/page")).default());
    expect(rec).toContain("AI help isn&#x27;t set up"); expect(rec).toContain("Nothing waiting");
  });

  it("uploads a receipt through the form action, refuses the same file again, and only creates a purchase after she confirms", async () => {
    as(owner, "owner");
    const A = await import("@/app/(app)/purchases/actions");
    const file = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5, 6, 7])], "thrift.jpg", { type: "image/jpeg" });
    const to = await redirected(A.uploadReceiptAction(null, form({ file: file(), kind: "receipt" })));
    expect(to).toMatch(/^\/purchases\/receipts\/[0-9a-f-]{36}$/);
    const docId = to!.split("/").pop()!;
    const doc = (await t.asUser(owner, (tx) => pur.getDocument(tx, docId)))!;
    expect(doc).toMatchObject({ extract_status: "not_configured", mime: "image/jpeg", lot_id: null }); // no AI key in tests: manual entry path
    expect(doc.storage_path).toMatch(/^documents\/\d{4}\/[0-9a-f-]{36}\.jpg$/);
    const { getFile } = await import("@/lib/storage");
    expect(pur.sha256Hex(await getFile(doc.storage_path))).toBe(doc.sha256);
    const again = await A.uploadReceiptAction(null, form({ file: file(), kind: "receipt" }));
    expect(again).toMatchObject({ ok: true, data: { duplicate: { href: `/purchases/receipts/${docId}` } } });
    const Review = (await import("@/app/(app)/purchases/receipts/[id]/page")).default;
    const page = await html(Review({ params: sp({ id: docId }) }));
    expect(page).toContain("AI help isn&#x27;t set up"); expect(page).toContain("Create the purchase"); expect(page).toContain(`/api/files/${doc.storage_path}`);
    const lotsBefore = (await t.asUser(owner, (tx) => tx`select count(*)::int as n from purchase_lots`))[0].n;
    const base = { supplier: "Thrift Town", purchase_date: "2025-02-02", cost_basis: "verified", total: "43.21", shipping: "", tax: "3.21", discount: "", line_count: "1", line_desc_0: "Jeans", line_qty_0: "2", line_price_0: "20.00", intent: "verify" };
    expect(await A.verifyReceiptAction(docId, form(base))).toMatchObject({ ok: false, error: expect.stringMatching(/Tick the box/) });
    expect(await A.verifyReceiptAction(docId, form({ ...base, checked: "on", total: "12.3.4" }))).toMatchObject({ ok: false, error: expect.stringMatching(/doesn't look like an amount/) });
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from purchase_lots`))[0].n).toBe(lotsBefore);
    const dest = await redirected(A.verifyReceiptAction(docId, form({ ...base, checked: "on" })));
    const made = (await t.asUser(owner, (tx) => tx`select id, merchandise_cents, tax_cents, total_landed_cents, qty_purchased from purchase_lots order by lot_seq desc limit 1`))[0];
    expect(dest).toBe(`/purchases/${made.id}?saved=1`);
    expect(made).toMatchObject({ merchandise_cents: 4000, tax_cents: 321, total_landed_cents: 4321, qty_purchased: 2 });
    expect(await html(Review({ params: sp({ id: docId }) }))).toContain("Checked and attached");
    // a receipt with an AI reading: the review screen shows the values as suggestions with confidence, and still nothing is a purchase
    const ai = await t.asUser(owner, async (tx) => {
      const r = await pur.registerDocument(tx, { storagePath: "documents/2025/ai-sample.jpg", filename: "ai.jpg", mime: "image/jpeg", sha256: pur.sha256Hex(bytes("ai sample")), aiConfigured: true, userId: owner });
      expect((await pur.getDocument(tx, r.id))!.extract_status).toBe("pending");
      await pur.saveExtraction(tx, r.id, { ok: true, model: "m", data: { supplier: { value: "Zara", confidence: "low" }, purchase_date: { value: "not a date", confidence: "high" }, total_cents: { value: 5999, confidence: "high" },
        merchandise_cents: { value: null, confidence: "low" }, shipping_cents: { value: -5, confidence: "low" }, tax_cents: { value: 499, confidence: "medium" }, discount_cents: { value: null, confidence: "low" },
        payment_method: { value: null, confidence: "low" }, lines: [{ description: "Blazer", quantity: 1, unit_price_cents: 5500, confidence: "medium" }] } as never });
      return r.id;
    });
    const sug = await html(Review({ params: sp({ id: ai }) }));
    for (const text of ["These are AI suggestions, not facts", "AI is guessing. Please check", "AI is fairly sure", 'value="Zara"', 'value="59.99"', 'value="4.99"', 'value="Blazer"', 'value="55.00"']) expect(sug, text).toContain(text);
    expect(sug).not.toContain("not a date"); expect(sug).not.toContain('value="-0.05"'); // malformed AI values are dropped, left for her to type
    const failed = await t.asUser(owner, async (tx) => { const r = await pur.registerDocument(tx, { storagePath: "documents/2025/f.jpg", sha256: pur.sha256Hex(bytes("fail sample")), aiConfigured: true, userId: owner }); return [r.id, await pur.saveExtraction(tx, r.id, { ok: false, reason: "failed", message: "x" })]; });
    expect(failed[1]).toBe("failed");
    await t.asUser(owner, async (tx) => { await pur.discardDocument(tx, failed[0]); await pur.discardDocument(tx, ai); expect(await pur.getDocument(tx, ai)).toBeNull(); });
    // quick entry of the same supplier, date and total warns first, then saves when she confirms
    const quick = { supplier: "thrift town", purchase_date: "2025-02-02", cost_basis: "verified", merchandise: "40.00", tax: "3.21" };
    const warn = await A.createPurchaseAction(form(quick));
    expect(warn).toMatchObject({ ok: true, data: { duplicates: [{ id: made.id }] } });
    expect(await redirected(A.createPurchaseAction(form({ ...quick, confirm_duplicate: "1" })))).toMatch(/^\/purchases\/[0-9a-f-]{36}\?saved=1$/);
    const unk = await redirected(A.createPurchaseAction(form({ supplier: "Garage sale", cost_basis: "unknown", merchandise: "0" })));
    expect((await t.asUser(owner, (tx) => tx`select merchandise_cents, cost_basis from purchase_lots where id = ${unk!.split("/")[2].split("?")[0]}`))[0]).toEqual({ merchandise_cents: null, cost_basis: "unknown" });
  });

  it("allocation, by-hand cost and attach actions work from form data; a view-only accountant is refused", async () => {
    as(owner, "owner");
    const A = await import("@/app/(app)/purchases/actions");
    expect(await A.applyAllocationAction(lotId, form({ method: "equal" }))).toMatchObject({ ok: true, data: { message: expect.stringMatching(/adds up exactly/) } });
    const item = (await t.asUser(owner, (tx) => tx`select id from items where lot_id = ${lotId} order by item_seq limit 1`))[0].id;
    expect(await A.overrideItemCostAction(lotId, item, form({ intent: "set", cost: "5.00", estimated: "on" }))).toMatchObject({ ok: true });
    expect((await t.asUser(owner, (tx) => tx`select cost_cents, cost_status, method from item_costs where item_id = ${item}`))[0]).toEqual({ cost_cents: 500, cost_status: "estimated", method: "manual" });
    expect((await t.asUser(owner, (tx) => pur.getPurchase(tx, lotId)))!.check.exact).toBe(true);
    expect(await A.overrideItemCostAction(lotId, item, form({ intent: "set", cost: "abc" }))).toMatchObject({ ok: false });
    expect(await A.attachItemsAction(lotId, form({ codes: "ITM-999998" }))).toMatchObject({ ok: true, data: { message: expect.stringMatching(/Not found: ITM-999998/) } });
    as(accountant, "accountant");
    expect(await A.applyAllocationAction(lotId, form({ method: "equal" }))).toMatchObject({ ok: false, error: expect.stringMatching(/can't change/) });
    expect(await A.createPurchaseAction(form({ supplier: "X", cost_basis: "verified", merchandise: "1.00" }))).toMatchObject({ ok: false });
    const list = await html((await import("@/app/(app)/purchases/page")).default({ searchParams: sp({}) }));
    expect(list).toContain("Thrift Town"); expect(list).not.toContain("New purchase");
  });
});
