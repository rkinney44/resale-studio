import { beforeAll, describe, expect, it } from "vitest";
import type { Tx } from "@/lib/db";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let inv: typeof import("@/server/inventory");
let intake: typeof import("@/server/intake");
let labels: typeof import("@/server/labels");
let loc: typeof import("@/server/locations");
let owner: string, assistant: string;

const row = <T,>(userId: string, fn: (tx: Tx) => Promise<T>) => t.asUser(userId, fn);
const itemBy = (code: string) => t.asService(async (tx) => (await tx`select * from items where item_code = ${code}`)[0]);

beforeAll(async () => {
  t = await testDb("intake");
  core = await import("@/server/core"); inv = await import("@/server/inventory"); intake = await import("@/server/intake");
  labels = await import("@/server/labels"); loc = await import("@/server/locations");
  owner = await t.makeUser("owner");
});

describe("first run: getting organized is where a new studio starts", () => {
  it("walks the owner from an empty studio through shelves, bin labels, a label roll, a helper and the first scan", async () => {
    expect(await row(owner, (tx) => intake.firstRunState(tx))).toEqual({ isFirstRun: true, step: 1 });

    // 1. shelves and bins
    await row(owner, (tx) => loc.createUnit(tx, { unit: "A", shelves: 2, binsPerShelf: 2, capacity: 10 }));
    expect(await row(owner, (tx) => intake.firstRunState(tx))).toEqual({ isFirstRun: false, step: 2 });

    // 2. bin labels: opening the PDF is not enough, she has to say they printed
    const job = await row(owner, (tx) => labels.createLabelJob(tx, { kind: "location", codes: ["A-01-01", "A-01-02", "A-02-01", "A-02-02"], format: "dk1209", symbology: "code128", userId: owner }));
    expect(job.label_count).toBe(4);
    expect((await row(owner, (tx) => intake.welcomeState(tx))).step).toBe(2);
    await row(owner, (tx) => labels.confirmLabelJob(tx, job.id, true, owner));
    expect((await row(owner, (tx) => intake.welcomeState(tx))).step).toBe(3);

    // 3. a roll of numbered labels
    await row(owner, (tx) => labels.reserveLabelRun(tx, 20, owner));
    const s3 = await row(owner, (tx) => intake.welcomeState(tx));
    expect(s3).toMatchObject({ step: 4, labelsWaiting: 20, helpers: 0, hasItems: false });

    // 4. a helper with no money access
    assistant = await t.makeUser("inventory_assistant");
    expect((await row(owner, (tx) => intake.welcomeState(tx))).step).toBe(5);

    // 5. the first item scanned in finishes setup
    const first = await row(owner, async (tx) => (await tx`select item_code from items where status = 'reserved_label' order by item_seq limit 1`)[0].item_code as string);
    await row(assistant, (tx) => intake.floorSave(tx, { labelCode: first, quick: { name: "Floral maxi dress" }, binCode: "A-01-01", userId: assistant }));
    expect(await row(owner, (tx) => intake.firstRunState(tx))).toEqual({ isFirstRun: false, step: 6 });
    expect((await row(owner, (tx) => intake.welcomeState(tx))).done).toEqual({ shelves: true, binLabels: true, itemLabels: true, helper: true, scanning: true });
  });

  it("lets her skip steps or say 'not now', and only the owner or a partner can", async () => {
    await expect(row(assistant, (tx) => intake.setWelcomeFlag(tx, "dismissed"))).rejects.toThrow();
    await row(owner, (tx) => intake.setWelcomeFlag(tx, "helper_skipped"));
    await row(owner, (tx) => intake.setWelcomeFlag(tx, "dismissed"));
    const flags = await t.asService(async (tx) => (await tx`select value from settings where key = 'recovery.welcome'`)[0].value);
    expect(flags).toEqual({ helper_skipped: true, dismissed: true }); // flags add up, one doesn't wipe another
    // a helper is never treated as "first run", whatever the studio looks like
    expect((await row(assistant, (tx) => intake.firstRunState(tx))).isFirstRun).toBe(false);
  });
});

describe("batches: labels by batch, never by number range", () => {
  it("keeps two batches created at the same moment apart, even when their item numbers interleave", async () => {
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), atGate = new Promise<void>((r) => { reached = r; });
    // Person A's transaction pauses right after its first group of items is created, before the second.
    const pauseAfterFirstInsert = (tx: Tx): Tx => {
      let seen = 0;
      return new Proxy(tx, {
        apply(target, self, args) {
          const q = Reflect.apply(target as never, self, args);
          const strings = args[0] as unknown;
          if (Array.isArray(strings) && "raw" in strings && strings.join(" ").includes("insert into items") && ++seen === 1) {
            return (async () => { const r = await q; reached(); await gate; return r; })();
          }
          return q;
        },
      }) as Tx;
    };
    const a = row(owner, (tx) => intake.intakeBatchTracked(pauseAfterFirstInsert(tx), {
      newProduct: { name: "Ribbed tank", brand: "Aerie" }, userId: owner, cells: [{ size: "S", qty: 3 }, { size: "M", qty: 3 }],
    }));
    await atGate; // A has made 3 items and is still inside its transaction
    const B = await row(assistant, (tx) => intake.intakeBatchTracked(tx, { newProduct: { name: "Denim jacket", brand: "Levi's" }, userId: assistant, cells: [{ size: "L", qty: 4 }] }));
    release();
    const A = await a;

    expect([A.count, B.count]).toEqual([6, 4]);
    expect(A.contiguous).toBe(false); // the numbers really did interleave
    const seq = (c: string) => Number(c.slice(4));
    expect(B.codes.every((c) => seq(c) > seq(A.firstCode) && seq(c) < seq(A.lastCode))).toBe(true);

    // the old way: a range from A's first to last number picks up all of B's items too
    const byRange = await row(owner, (tx) => labels.loadItemLabels(tx, { from: A.firstCode, to: A.lastCode }));
    expect(byRange.length).toBe(10);
    // the new way: each batch prints exactly its own items, by id or by its BAT number
    const forA = await row(owner, (tx) => labels.loadItemLabels(tx, { batch: A.batchId }));
    const forB = await row(assistant, (tx) => labels.loadItemLabels(tx, { batch: B.batchCode.toLowerCase() }));
    expect(forA.map((l) => l.code)).toEqual(A.codes);
    expect(forB.map((l) => l.code)).toEqual(B.codes);
    expect(forA.every((l) => l.name === "Aerie Ribbed tank")).toBe(true);
    expect(forB.every((l) => l.name === "Levi's Denim jacket")).toBe(true);
    expect(A.batchCode).toMatch(/^BAT-\d{6}$/); expect(A.batchCode).not.toBe(B.batchCode);

    const rows = await t.asService((tx) => tx`select batch_code, kind, item_count, created_by, product_id is not null as has_product from intake_batches where id in ${tx([A.batchId, B.batchId])} order by item_count desc`);
    expect(rows.map((r) => [r.kind, r.item_count, r.created_by, r.has_product])).toEqual([["intake", 6, owner, true], ["intake", 4, assistant, true]]);
    const stamped = await t.asService((tx) => tx`select intake_batch_id, count(*)::int as n from items where intake_batch_id in ${tx([A.batchId, B.batchId])} group by 1`);
    expect(stamped.map((r) => r.n).sort()).toEqual([4, 6]);
    await expect(row(owner, (tx) => labels.loadItemLabels(tx, { batch: "BAT-999999" }))).rejects.toThrow(/batch wasn't found/);
  });

  it("ties a batch to a purchase and keeps the purchase's received count right, even for a helper", async () => {
    const lot = await row(owner, async (tx) => (await tx`insert into purchase_lots(merchandise_cents, qty_purchased, cost_basis) values (50000, 12, 'verified') returning id, lot_code`)[0]);
    const r = await row(assistant, (tx) => intake.intakeBatchTracked(tx, { newProduct: { name: "Linen pants" }, lotId: lot.id, userId: assistant, cells: [{ qty: 5 }] }));
    const after = await t.asService(async (tx) => (await tx`select qty_received from purchase_lots where id = ${lot.id}`)[0].qty_received);
    expect(after).toBe(5);
    const mine = await row(assistant, (tx) => labels.loadItemLabels(tx, { batch: r.batchId }));
    expect(mine.every((l) => l.purchase === lot.lot_code)).toBe(true);
    await expect(row(assistant, (tx) => intake.intakeBatchTracked(tx, { newProduct: { name: "X" }, lotId: "00000000-0000-4000-8000-000000000000", userId: assistant, cells: [{ qty: 1 }] }))).rejects.toThrow(/purchase couldn't be found/);
  });
});

describe("the guided save", () => {
  it("saves with nothing but a label: no cost, no listing, no photo, no description", async () => {
    const run = await row(assistant, (tx) => labels.reserveLabelRun(tx, 5, assistant));
    const r = await row(assistant, (tx) => intake.floorSave(tx, { labelCode: run.codes[0], userId: assistant }));
    expect(r).toMatchObject({ item_code: run.codes[0], activated: true, locationCode: null, name: "Unidentified item", productId: null });
    const item = await itemBy(run.codes[0]);
    expect(item).toMatchObject({ status: "in_stock", location_id: null, product_id: null });
    expect(item.received_at).toBeTruthy();
    const cost = await t.asService(async (tx) => (await tx`select cost_cents, cost_status from item_costs where item_id = ${item.id}`)[0]);
    expect(cost).toMatchObject({ cost_cents: null, cost_status: "unknown" }); // unknown, never zero
  });

  it("prefills everything shared when adding more of a product, and asks only what differs per piece", async () => {
    const first = await row(assistant, (tx) => intake.floorSave(tx, {
      newProduct: { name: "Wrap dress", brand: "Lulus", category: "Dress" }, size: "M", color: "Sage", condition: "like_new", defects: "small snag at hem", binCode: "A-01-02", userId: assistant,
    }));
    expect(first).toMatchObject({ activated: false, locationCode: "A-01-02", name: "Wrap dress" });
    const pre = await row(assistant, (tx) => intake.productPrefill(tx, first.productId!));
    expect(pre).toEqual({ lastCondition: "like_new", onHand: 1 });
    const pick = await row(assistant, (tx) => inv.getProductPick(tx, first.productId!));
    expect(pick).toMatchObject({ name: "Wrap dress", brand: "Lulus", category: "Dress" });
    expect(pick!.variants.map((v) => [v.size, v.color])).toEqual([["M", "Sage"]]);

    // the second piece: same product, only its own size, condition and flaw; put on a preprinted label this time
    const label = await row(assistant, async (tx) => (await tx`select item_code from items where status = 'reserved_label' order by item_seq limit 1`)[0].item_code as string);
    const second = await row(assistant, (tx) => intake.floorSave(tx, { labelCode: label, productId: first.productId, size: "L", color: "Sage", condition: "good", userId: assistant }));
    expect(second).toMatchObject({ item_code: label, activated: true, productId: first.productId, name: "Wrap dress" });
    const rows = await t.asService((tx) => tx`select i.item_code, i.condition, i.defects, v.size from items i join variants v on v.id = i.variant_id where i.product_id = ${first.productId} order by i.item_seq`);
    // (the preprinted label has the lower number, so it sorts first)
    expect(rows.map((r) => [r.item_code, r.condition, r.defects, r.size]).sort()).toEqual([[first.item_code, "like_new", "small snag at hem", "M"], [label, "good", null, "L"]].sort());
    expect((await t.asService((tx) => tx`select 1 from products where name = 'Wrap dress'`)).length).toBe(1); // the product was not entered twice
  });

  it("refuses a label that is already on something, and an unknown bin, without saving anything", async () => {
    const used = await row(assistant, async (tx) => (await tx`select item_code from items where status = 'in_stock' order by item_seq limit 1`)[0].item_code as string);
    await expect(row(assistant, (tx) => intake.floorSave(tx, { labelCode: used, userId: assistant }))).rejects.toThrow(/already on another item/);
    const before = await t.asService(async (tx) => (await tx`select count(*)::int as n from items`)[0].n);
    await expect(row(assistant, (tx) => intake.floorSave(tx, { quick: { name: "Scarf" }, binCode: "Z-99-99", userId: assistant }))).rejects.toThrow(/no bin called Z-99-99/);
    expect(await t.asService(async (tx) => (await tx`select count(*)::int as n from items`)[0].n)).toBe(before);
  });
});

describe("undo last", () => {
  it("puts a preprinted label back to unused and removes the photo taken for it", async () => {
    const label = await row(assistant, async (tx) => (await tx`select item_code from items where status = 'reserved_label' order by item_seq limit 1`)[0].item_code as string);
    const saved = await row(assistant, (tx) => intake.floorSave(tx, { labelCode: label, quick: { name: "Oops", size: "M" }, condition: "good", binCode: "A-02-01", userId: assistant }));
    await row(assistant, (tx) => inv.addPhoto(tx, { itemId: saved.id, storagePath: `photos/${label}/x.jpg`, userId: assistant }));
    const u = await row(assistant, (tx) => intake.undoLast(tx, saved.id));
    expect(u).toEqual({ mode: "label_released", itemCode: label, photoPaths: [`photos/${label}/x.jpg`] });
    expect(await itemBy(label)).toMatchObject({ status: "reserved_label", quick_name: null, quick_attrs: {}, condition: null, location_id: null, received_at: null });
    expect((await t.asService((tx) => tx`select 1 from photos where item_id = ${saved.id}`)).length).toBe(0);
    // the label works again
    const again = await row(assistant, (tx) => intake.floorSave(tx, { labelCode: label, quick: { name: "Right one" }, userId: assistant }));
    expect(again.item_code).toBe(label);
  });

  it("retires a freshly made number instead of reusing it", async () => {
    const saved = await row(assistant, (tx) => intake.floorSave(tx, { quick: { name: "Mistake" }, binCode: "A-02-02", userId: assistant }));
    const u = await row(assistant, (tx) => intake.undoLast(tx, saved.id));
    expect(u.mode).toBe("number_retired");
    expect(await itemBy(saved.item_code)).toMatchObject({ status: "removed", location_id: null });
    const next = await row(assistant, (tx) => intake.floorSave(tx, { quick: { name: "Next" }, userId: assistant }));
    expect(Number(next.item_code.slice(4))).toBeGreaterThan(Number(saved.item_code.slice(4)));
    await expect(row(assistant, (tx) => intake.undoLast(tx, saved.id))).rejects.toThrow(/changed since you saved it/);
  });

  it("only undoes your own save, only for 15 minutes, and never an item that is listed or sold", async () => {
    const mine = await row(assistant, (tx) => intake.floorSave(tx, { quick: { name: "Mine" }, userId: assistant }));
    await expect(row(owner, (tx) => intake.undoLast(tx, mine.id))).rejects.toThrow(/last 15 minutes/); // someone else's save
    await t.asService((tx) => tx`update items set created_at = now() - interval '16 minutes' where id = ${mine.id}`);
    await expect(row(assistant, (tx) => intake.undoLast(tx, mine.id))).rejects.toThrow(/last 15 minutes/);
    const listed = await row(owner, (tx) => intake.floorSave(tx, { quick: { name: "Listed" }, userId: owner }));
    await row(owner, (tx) => tx`insert into listings (item_id, status, title) values (${listed.id}, 'draft', 'Listed')`);
    await expect(row(owner, (tx) => intake.undoLast(tx, listed.id))).rejects.toThrow(/listing or a sale/);
    const photographer = await t.makeUser("photographer");
    await expect(row(photographer, (tx) => intake.undoLast(tx, mine.id))).rejects.toThrow();
  });
});

describe("resolve missing info", () => {
  it("counts and queues items missing a bin, a photo, a product or a size, one at a time, and each fix removes it", async () => {
    const before = await row(assistant, (tx) => intake.missingCounts(tx));
    const a = await row(assistant, (tx) => intake.floorSave(tx, { quick: { name: "Mystery sweater" }, userId: assistant }));
    const after = await row(assistant, (tx) => intake.missingCounts(tx));
    expect([after.bin - before.bin, after.photos - before.photos, after.product - before.product, after.size - before.size]).toEqual([1, 1, 1, 1]);

    // walk the bin queue to this item using "skip"
    let cur = await row(assistant, (tx) => intake.nextMissing(tx, "bin"));
    const seen: string[] = [];
    while (cur && cur.id !== a.id) { seen.push(cur.item_code); cur = await row(assistant, (tx) => intake.nextMissing(tx, "bin", cur!.item_seq)); }
    expect(cur).toMatchObject({ id: a.id, display_name: "Mystery sweater", location_code: null, size: null, product_id: null, sizes: [] });
    expect(new Set(seen).size).toBe(seen.length); // skipping never shows the same item twice

    await row(assistant, (tx) => inv.moveToBin(tx, [a.id], "A-01-01"));
    await row(assistant, (tx) => intake.setItemSize(tx, a.id, " xl "));
    await row(assistant, (tx) => inv.addPhoto(tx, { itemId: a.id, storagePath: `photos/${a.item_code}/1.jpg`, userId: assistant }));
    const fixed = await row(assistant, (tx) => intake.missingCounts(tx));
    expect([fixed.bin, fixed.photos, fixed.size, fixed.product]).toEqual([before.bin, before.photos, before.size, before.product + 1]);
    expect(await itemBy(a.item_code)).toMatchObject({ quick_attrs: { name: "Mystery sweater", size: "xl" }, quick_name: "Mystery sweater size xl" });

    // with a product, the size becomes one of the product's sizes and the color is kept
    const p = await row(assistant, (tx) => intake.floorSave(tx, { newProduct: { name: "Plain tee" }, color: "White", userId: assistant }));
    const q = await row(assistant, (tx) => intake.nextMissing(tx, "size", Number(p.item_code.slice(4)) - 1));
    expect(q).toMatchObject({ id: p.id, color: "White", size: null });
    await row(assistant, (tx) => intake.setItemSize(tx, p.id, "S"));
    const v = await t.asService(async (tx) => (await tx`select v.size, v.color from items i join variants v on v.id = i.variant_id where i.id = ${p.id}`)[0]);
    expect(v).toMatchObject({ size: "S", color: "White" });
    await expect(row(assistant, (tx) => intake.setItemSize(tx, p.id, "  "))).rejects.toThrow(/size/);
    // a handbag has no size to chase
    const bag = await row(assistant, (tx) => intake.floorSave(tx, { newProduct: { name: "Crossbody bag", photoTemplate: "handbag" }, userId: assistant }));
    const sizeQueue: string[] = [];
    for (let c = await row(assistant, (tx) => intake.nextMissing(tx, "size")); c; c = await row(assistant, (tx) => intake.nextMissing(tx, "size", c!.item_seq))) sizeQueue.push(c.id);
    expect(sizeQueue).not.toContain(bag.id);
  });
});

describe("backlog progress", () => {
  it("counts items by the day they were inventoried on the business's calendar, and shows what's left only from her own estimate", async () => {
    const b0 = await row(owner, (tx) => intake.backlog(tx, 14));
    expect(b0.days.length).toBe(14);
    const today = await t.asService(async (tx) => (await tx`select app.today()::text as d`)[0].d as string);
    expect(b0.days[13].day).toBe(today);
    expect(b0.estimate).toBeNull(); expect(b0.left).toBeNull(); // nothing invented
    expect(b0.today).toBe(b0.days[13].count);
    expect(b0.today).toBeGreaterThan(0);

    // a label printed three days ago and scanned onto an item today counts today, not three days ago
    const run = await row(assistant, (tx) => labels.reserveLabelRun(tx, 3, assistant));
    await t.asService((tx) => tx`update items set created_at = now() - interval '3 days' where item_code in ${tx(run.codes)}`);
    expect((await row(owner, (tx) => intake.backlog(tx))).today).toBe(b0.today); // blank labels are not inventory
    await row(assistant, (tx) => intake.floorSave(tx, { labelCode: run.codes[0], userId: assistant }));
    const b1 = await row(assistant, (tx) => intake.backlog(tx));
    expect(b1.today).toBe(b0.today + 1);
    expect(b1.days[10].count).toBe(b0.days[10].count);
    // an item that really was inventoried three days ago lands on that day
    await row(assistant, (tx) => intake.floorSave(tx, { labelCode: run.codes[1], userId: assistant }));
    await t.asService((tx) => tx`update items set received_at = now() - interval '3 days' where item_code = ${run.codes[1]}`);
    const b2 = await row(owner, (tx) => intake.backlog(tx));
    expect(b2.days[10].count).toBe(b0.days[10].count + 1);
    expect(b2.today).toBe(b0.today + 1);
    expect(b2.thisWeek).toBe(b2.days.slice(-7).reduce((s, d) => s + d.count, 0));

    // "today" follows the owner's time zone setting, not the server clock
    await t.asService((tx) => tx`insert into settings(key, value) values ('business', '{"timezone":"Pacific/Kiritimati"}') on conflict (key) do update set value = settings.value || excluded.value`);
    const far = await t.asService(async (tx) => (await tx`select app.today()::text as d`)[0].d as string);
    expect((await row(owner, (tx) => intake.backlog(tx))).days[13].day).toBe(far);
    await t.asService((tx) => tx`update settings set value = value - 'timezone' where key = 'business'`);

    await expect(row(assistant, (tx) => intake.setRecoveryEstimate(tx, 3000))).rejects.toThrow(/owner or a partner/);
    await expect(row(owner, (tx) => intake.setRecoveryEstimate(tx, 0))).rejects.toThrow(/whole number/);
    await row(owner, (tx) => intake.setRecoveryEstimate(tx, 3000));
    const b3 = await row(assistant, (tx) => intake.backlog(tx));
    expect(b3.estimate).toBe(3000);
    expect(b3.left).toBe(3000 - b3.inventoried);
    await row(owner, (tx) => intake.setRecoveryEstimate(tx, 1));
    expect((await row(owner, (tx) => intake.backlog(tx))).left).toBe(0); // never negative
    await row(owner, (tx) => intake.setRecoveryEstimate(tx, null));
    expect((await row(owner, (tx) => intake.backlog(tx))).estimate).toBeNull();
  });
});

describe("the helper's whole day works with no access to money", () => {
  it("completes scan, describe, photo, bin, undo, fix-up and label printing with every financial table locked away", async () => {
    // Stronger than row level security alone: take away the signed-in role's table rights on every financial table.
    // Any statement in the helper path that so much as names one of them now fails loudly instead of returning nothing.
    const fin = await t.asService(async (tx) => (await tx<{ tablename: string }[]>`
      select distinct tablename from pg_policies where schemaname = 'public' and cmd = 'SELECT' and qual ilike '%can_fin%'`).map((r) => r.tablename));
    for (const must of ["purchase_lots", "item_costs", "sales", "refunds", "expenses", "payouts", "owner_equity", "bank_transactions", "documents", "audit_log"]) expect(fin).toContain(must);
    const lot = await t.asService(async (tx) => (await tx`insert into purchase_lots(merchandise_cents, qty_purchased, cost_basis) values (12345, 3, 'verified') returning id, lot_code`)[0]);
    await t.asService(async (tx) => { for (const table of fin) await tx`revoke all on ${tx(table)} from authenticated`; });
    try {
      await expect(row(assistant, (tx) => tx`select 1 from item_costs limit 1`)).rejects.toThrow(/permission denied/); // the lock is real
      const helper = assistant;

      // landing: what the helper's screen loads
      const state = await row(helper, (tx) => intake.welcomeState(tx));
      expect(state.isOwner).toBe(false);
      expect((await row(helper, (tx) => intake.firstRunState(tx))).isFirstRun).toBe(false);
      const left = await row(helper, (tx) => labels.labelsLeft(tx));
      await row(helper, (tx) => inv.intakeSuggestions(tx));
      await row(helper, (tx) => intake.backlog(tx));
      const progress = await row(helper, (tx) => inv.recoveryProgress(tx, { canFin: false }));
      expect(progress.verifiedCost).toBeNull(); expect(progress.unmatchedReceipts).toBeNull();
      await row(helper, (tx) => loc.storageOverview(tx));
      await row(helper, (tx) => labels.listRolls(tx));
      await row(helper, (tx) => inv.searchProducts(tx, "", 5));
      await row(helper, (tx) => inv.listPurchases(tx)); // the money-free purchase list
      await row(helper, (tx) => labels.getLabelSettings(tx));
      const count = await row(helper, async (tx) => loc.startAuditDraft(tx, (await inv.resolveBin(tx, "A-02-02")).id, helper));
      await row(helper, (tx) => loc.saveAudit(tx, { locationId: count.location.id, scanned: [], userId: helper, auditId: count.auditId }));

      // the loop: scan the label, say what it is, photo, scan the bin
      const label = left.next!;
      expect((await row(helper, (tx) => inv.recoveryCheckLabel(tx, label))).state).toBe("ready");
      expect((await row(helper, (tx) => inv.resolveBin(tx, "LOC:A-01-01"))).code).toBe("A-01-01");
      const saved = await row(helper, (tx) => intake.floorSave(tx, { labelCode: label, quick: { name: "Cardigan", brand: "J.Crew", category: "Sweater", size: "M" }, condition: "good", userId: helper }));
      await row(helper, (tx) => inv.addPhoto(tx, { itemId: saved.id, storagePath: `photos/${label}/a.jpg`, userId: helper }));
      expect((await row(helper, (tx) => inv.moveToBin(tx, [saved.id], "A-01-01"))).locationCode).toBe("A-01-01");
      expect(await row(helper, (tx) => inv.scanLookup(tx, label))).toMatchObject({ kind: "item", item: { location_code: "A-01-01" } });
      // a purchase label scanned at the table ties the item to the purchase without the helper reading the purchase
      expect(await row(helper, (tx) => core.resolveScan(tx, lot.lot_code))).toMatchObject({ kind: "lot", id: lot.id });
      const tied = await row(helper, (tx) => intake.floorSave(tx, { newProduct: { name: "Silk scarf" }, lotId: lot.id, binCode: "A-01-02", userId: helper }));
      expect(await t.asService(async (tx) => (await tx`select qty_received from purchase_lots where id = ${lot.id}`)[0].qty_received)).toBe(1);
      // a batch of identical things, tied to the same purchase
      const batch = await row(helper, (tx) => intake.intakeBatchTracked(tx, { productId: tied.productId, lotId: lot.id, userId: helper, cells: [{ size: "One size", qty: 2 }] }));
      expect(await t.asService(async (tx) => (await tx`select qty_received from purchase_lots where id = ${lot.id}`)[0].qty_received)).toBe(3);

      // undo, the fix-up queue, and printing with "did these print?"
      const oops = await row(helper, (tx) => intake.floorSave(tx, { quick: { name: "Wrong thing" }, userId: helper }));
      expect((await row(helper, (tx) => intake.undoLast(tx, oops.id))).mode).toBe("number_retired");
      await row(helper, (tx) => intake.missingCounts(tx));
      for (const kind of intake.MISSING_KINDS) await row(helper, (tx) => intake.nextMissing(tx, kind));
      await row(helper, (tx) => intake.setItemSize(tx, saved.id, "L"));
      const job = await row(helper, (tx) => labels.createLabelJob(tx, { kind: "item", items: { batch: batch.batchId }, format: "dk1209", symbology: "code128", userId: helper }));
      const part = await row(helper, (tx) => labels.loadJobLabels(tx, job, 1));
      expect(part.labels.length).toBe(2);
      expect(part.labels[0]).toMatchObject({ purchase: lot.lot_code }); // the purchase number prints; nothing about what it cost
      expect((await row(helper, (tx) => labels.confirmLabelJob(tx, job.id, true, helper))).recorded).toBe(2);
      await row(helper, (tx) => labels.printHistory(tx, batch.codes[0]));
      await row(helper, (tx) => labels.recentLabelGroups(tx));
      const lots = await row(helper, (tx) => labels.loadLotLabels(tx, [lot.lot_code]));
      expect(lots.labels[0]).toEqual({ kind: "lot", code: lot.lot_code, supplier: null, date: null, count: 3 });
      await row(helper, (tx) => loc.markMissing(tx, [saved.id], { locationCode: "A-01-01" }));
      expect((await itemBy(label)).status).toBe("missing");
    } finally {
      await t.asService(async (tx) => { for (const table of fin) await tx`grant select, insert, update, delete on ${tx(table)} to authenticated`; });
    }
    // and with rights restored, row level security alone still shows the helper nothing
    for (const table of ["item_costs", "purchase_lots", "sales", "documents"]) expect((await row(assistant, (tx) => tx`select 1 from ${tx(table)} limit 1`)).length).toBe(0);
  });
});
