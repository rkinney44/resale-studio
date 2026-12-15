// Wave 2 integration: rules that span several modules and the 0920 migration.
// Real Postgres, real migrations, real row level security.
import { beforeAll, describe, expect, it } from "vitest";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let listings: typeof import("@/server/listings");
let imp: typeof import("@/server/imports");
let orders: typeof import("@/server/orders");
let owner: string, fulfill: string, assistant: string;
let product: string, variant: string, ebay: string;

beforeAll(async () => {
  t = await testDb("integration");
  core = await import("@/server/core"); listings = await import("@/server/listings"); imp = await import("@/server/imports"); orders = await import("@/server/orders");
  owner = await t.makeUser("owner"); fulfill = await t.makeUser("fulfillment_assistant"); assistant = await t.makeUser("inventory_assistant");
  await t.asUser(owner, async (tx) => {
    ebay = (await tx`select id from channels where key = 'ebay'`)[0].id;
    await tx`update channels set enabled = true, account_status = 'active' where id = ${ebay}`;
    product = (await tx`insert into products(name, brand) values ('Ribbed Tank', 'Aerie') returning id`)[0].id;
    variant = (await tx`insert into variants(product_id, size) values (${product}, 'S') returning id`)[0].id;
  });
});

describe("v_items (0920)", () => {
  it("photo_path is the display copy when there is one, the original stays in original_photo_path, keywords are there", async () => {
    await t.asUser(owner, async (tx) => {
      const [it1] = await core.createItems(tx, { count: 1, quickName: "Photo test" });
      await tx`update items set keywords = ${["linen", "summer"]}::text[] where id = ${it1.id}`;
      await tx`insert into photos (item_id, storage_path, sort) values (${it1.id}, ${`photos/${it1.item_code}/a.heic`}, 1)`;
      let v = (await tx`select photo_path, original_photo_path, keywords from v_items where id = ${it1.id}`)[0];
      expect(v).toEqual({ photo_path: `photos/${it1.item_code}/a.heic`, original_photo_path: `photos/${it1.item_code}/a.heic`, keywords: ["linen", "summer"] });
      await tx`update photos set display_path = ${`photos/${it1.item_code}/a.view.jpg`} where item_id = ${it1.id}`;
      v = (await tx`select photo_path, original_photo_path from v_items where id = ${it1.id}`)[0];
      expect(v).toEqual({ photo_path: `photos/${it1.item_code}/a.view.jpg`, original_photo_path: `photos/${it1.item_code}/a.heic` });
      // the new columns are at the end, so older "select *" readers keep their column positions
      const cols = (await tx`select column_name from information_schema.columns where table_name = 'v_items' order by ordinal_position`).map((r) => r.column_name);
      expect(cols.slice(-3)).toEqual(["age_days", "original_photo_path", "keywords"]);
    });
  });
  it("app.inv_search_ids is gone; the page/total pair remains", async () => {
    await t.asUser(owner, async (tx) => {
      expect((await tx`select to_regprocedure('app.inv_search_ids(jsonb)') is null as gone`)[0].gone).toBe(true);
      expect((await tx`select to_regprocedure('app.inv_search_page(jsonb)') is not null as here`)[0].here).toBe(true);
    });
  });
});

describe("app.inv_progress shelf space (0920)", () => {
  it("counts a limit once, at the most specific level that has one", async () => {
    await t.asUser(owner, async (tx) => {
      const before = (await tx`select app.inv_progress() as p`)[0].p;
      const shelf = (await tx`insert into locations (code, kind, capacity) values ('ZZ-01', 'shelf', 50) returning id`)[0].id;
      const b1 = (await tx`insert into locations (code, kind, capacity, parent_id) values ('ZZ-01-01', 'bin', 10, ${shelf}) returning id`)[0].id;
      await tx`insert into locations (code, kind, capacity, parent_id) values ('ZZ-01-02', 'bin', 12, ${shelf})`;
      const lone = (await tx`insert into locations (code, kind, capacity) values ('ZZ-02', 'shelf', 5) returning id`)[0].id;
      await core.createItems(tx, { count: 3, quickName: "Shelved", locationId: b1 });
      await core.createItems(tx, { count: 2, quickName: "Shelved", locationId: lone });
      await core.createItems(tx, { count: 4, quickName: "On the shelf itself", locationId: shelf }); // the shelf's own limit doesn't count, so neither do these
      const p = (await tx`select app.inv_progress() as p`)[0].p;
      // bins 10 + 12 and the lone shelf 5; the shelf's 50 is ignored because its bins have limits
      expect(Number(p.capacity_total) - Number(before.capacity_total ?? 0)).toBe(27);
      expect(Number(p.capacity_used) - Number(before.capacity_used ?? 0)).toBe(5);
    });
  });
});

describe("one definition of available", () => {
  it("What's Available and v_availability agree, and a return is not available until inspected", async () => {
    const items = await t.asUser(owner, (tx) => core.createItems(tx, { count: 3, productId: product, variantId: variant }));
    await t.asUser(owner, (tx) => tx`update items set status = 'returned' where id = ${items[2].id}`);
    await t.asUser(owner, async (tx) => {
      const view = (await tx`select available, returned from v_availability where product_id = ${product} and variant_id = ${variant}`)[0];
      const stock = (await listings.getAvailability(tx, { q: "Ribbed Tank" })).rows.find((r) => r.variant_id === variant)!;
      expect(view).toEqual({ available: 2, returned: 1 });
      expect(stock.available).toBe(view.available);
      expect(stock.returned).toBe(view.returned);
    });
  });
  it("matching a sale to a returned item that hasn't been checked is refused unless asked for", async () => {
    const sale = await t.asUser(owner, (tx) => core.recordSale(tx, { productId: product, variantId: variant, channelId: ebay, grossCents: 1800, order: { externalOrderId: "EB-INT-1" } }));
    expect(sale.needsUnit).toBe(true);
    const returned = (await t.asUser(owner, (tx) => tx`select id from items where product_id = ${product} and status = 'returned'`))[0].id as string;
    await expect(t.asUser(fulfill, (tx) => core.bindSaleItem(tx, sale.saleId, returned))).rejects.toThrow(/hasn't been checked yet/);
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${returned}`))[0].status).toBe("returned");
    const ok = await t.asUser(fulfill, (tx) => core.bindSaleItem(tx, sale.saleId, returned, { allowUninspectedReturn: true }));
    expect(ok.mismatch).toBe(false);
    expect((await t.asUser(owner, (tx) => tx`select item_id from sales where id = ${sale.saleId}`))[0].item_id).toBe(returned);
  });
});

describe("sales import and holds", () => {
  it("a row for an item on hold goes to Needs review with a clear reason; the hold stays and no sale is made", async () => {
    const [held] = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "Held jacket" }));
    await t.asUser(owner, (tx) => orders.holdItem(tx, held.item_code, { reason: "Saved for Jenna", userId: owner }));
    const csv = `Item Number,Date Sold,Sold Price,Marketplace,Order ID\n${held.item_code},2026-03-05,42.00,eBay,EB-HOLD-1\n`;
    const parsed = imp.parseCsv(csv);
    const mapping = imp.autoMap("sales", parsed.headers);
    const check = await t.asUser(owner, (tx) => imp.validateImport(tx, "sales", parsed, mapping));
    expect(check.review).toBe(1);
    expect(check.preview[0]).toMatchObject({ status: "review" });
    expect(check.preview[0].message).toMatch(/is on hold/);
    const r = await t.asUser(owner, (tx) => imp.commitImport(tx, "sales", { parsed, mapping, userId: owner }));
    expect(r.imported).toBe(0);
    expect(r.review).toBe(1);
    expect(r.errors[0]).toMatchObject({ needs_review: true, kind: "item_on_hold" });
    await t.asUser(owner, async (tx) => {
      expect((await tx`select status from items where id = ${held.id}`)[0].status).toBe("reserved");
      expect((await tx`select count(*)::int as n from sales where item_id = ${held.id}`)[0].n).toBe(0);
      const exc = await tx`select kind, source, summary, status from finance_exceptions where kind = 'item_on_hold'`;
      expect(exc).toHaveLength(1);
      expect(exc[0]).toMatchObject({ source: "sales_import", status: "open" });
      expect(exc[0].summary).toMatch(new RegExp(`${held.item_code} is on hold`));
    });
  });
  it("floor staff cannot see the review list", async () => {
    expect((await t.asUser(assistant, (tx) => tx`select count(*)::int as n from finance_exceptions`))[0].n).toBe(0);
  });
});

describe("listing to-dos go to Listings to Update", () => {
  it("Work links them to /listings/tasks, does not close them generically, and they finish there", async () => {
    const tasks = await import("@/server/tasks");
    const [it1] = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "Quantity tee" }));
    const ids = await t.asUser(owner, async (tx) => {
      const listing = (await listings.createDraft(tx, { itemId: it1.id, channelId: ebay })).id;
      const out: Record<string, string> = {};
      for (const kind of ["update_quantity", "pause_listing", "resume_listing", "delist"])
        out[kind] = (await tx`insert into tasks (kind, title, urgency, item_id, listing_id) values (${kind}, ${`Do ${kind}`}, 'normal', ${it1.id}, ${listing}) returning id`)[0].id;
      return out;
    });
    await t.asUser(owner, async (tx) => {
      const q = await tasks.buildQueue(tx, { canFin: true });
      for (const id of Object.values(ids)) expect(q.entries.find((e) => e.key === `task:${id}`)?.href, id).toBe("/listings/tasks");
      const todos = (await tasks.openTodos(tx)).map((x) => x.id);
      for (const id of Object.values(ids)) expect(todos).not.toContain(id);
      expect(await tasks.completeTask(tx, ids.update_quantity, owner)).toBe(false);
      expect((await tx`select status from tasks where id = ${ids.update_quantity}`)[0].status).toBe("open");
      // the real way: Listings to Update
      await listings.completeUpdateTask(tx, ids.update_quantity, owner);
      expect((await tx`select status from tasks where id = ${ids.update_quantity}`)[0].status).toBe("done");
    });
  });
});

describe("AI listing drafts keep their confidence", () => {
  it("applyAiDraft stores the confidence per field and draftConfidence reads it back", async () => {
    await t.asUser(owner, async (tx) => {
      const [it1] = await core.createItems(tx, { count: 1, quickName: "AI tee" });
      const id = (await listings.createDraft(tx, { itemId: it1.id, channelId: ebay })).id;
      await listings.applyAiDraft(tx, id, { title: "Aerie Ribbed Tank S", description: "Soft ribbed tank.", keywords: ["tank"], confidence: { title: "high", description: "medium", keywords: "low" } }, "test-model");
      const l = (await tx`select ai_fields from listings where id = ${id}`)[0];
      expect(listings.draftConfidence(l.ai_fields)).toEqual({ title: "high", description: "medium", keywords: "low" });
      expect(listings.pendingAiFields(l.ai_fields).sort()).toEqual(["description", "keywords", "title"]);
      expect(listings.draftConfidence({ _confidence: { title: "certain" } })).toEqual({});
    });
  });
});
