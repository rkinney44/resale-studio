import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import Papa from "papaparse";
import { unzipSync, strFromU8 } from "fflate";
import { createDb, testDb, testDbName } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let ex: typeof import("@/server/exports");
let core: typeof import("@/server/core");
let storage: typeof import("@/lib/storage");
let owner: string, assistant: string, accountant: string;
const SECRET_COST = 987654; // a cost no other number in the data looks like

const concat = (chunks: Uint8Array[]) => { const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0)); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; };
const rowsOf = (text: string) => Papa.parse<Record<string, string>>(text.replace(/^﻿/, ""), { header: true, skipEmptyLines: true }).data;
async function exportAs(user: string) {
  const chunks: Uint8Array[] = [];
  // as the route does it: the owner's download is read with the privileged connection so it is complete; everyone else's under their own sign-in
  const manifest = user === owner ? await t.asService((tx) => ex.completeExport(tx, (c) => chunks.push(c), { userId: user, everything: true }))
    : await t.asUser(user, (tx) => ex.completeExport(tx, (c) => chunks.push(c), { userId: user }));
  const files = unzipSync(concat(chunks));
  return { manifest, files, text: (name: string) => strFromU8(files[name]) };
}

beforeAll(async () => {
  t = await testDb("exports");
  ex = await import("@/server/exports"); core = await import("@/server/core"); storage = await import("@/lib/storage");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant"); accountant = await t.makeUser("accountant");
  await t.asUser(owner, async (tx) => {
    const loc = (await tx`insert into locations(code, kind) values ('B-01-01','bin') returning id`)[0].id;
    const product = (await tx`insert into products(name, brand, description) values ('=Wrap "Dress", long', 'Lulus', ${"line one\nline two"}) returning id`)[0].id;
    const variant = (await tx`insert into variants(product_id, size, color) values (${product}, 'M', '') returning id`)[0].id;
    const sup = (await tx`insert into suppliers(name) values ('Via Trading') returning id`)[0].id;
    const lot = (await tx`insert into purchase_lots(supplier_id, purchase_date, merchandise_cents, cost_basis) values (${sup}, '2026-03-04', ${SECRET_COST * 3}, 'verified') returning id`)[0].id;
    const items = await core.createItems(tx, { count: 3, productId: product, variantId: variant, lotId: lot, locationId: loc, userId: owner });
    await core.allocateLotCosts(tx, lot, owner);
    await core.createItems(tx, { count: 1, quickName: "mystery" });
    await core.reserveLabels(tx, 2, owner);
    await tx`update items set status = 'missing' where id = ${items[2].id}`;
    const ch = (await tx`select id from channels where key = 'ebay'`)[0].id;
    await core.recordSale(tx, { itemId: items[0].id, channelId: ch, grossCents: 4000, marketplaceFeeCents: 300, processingFeeCents: 100, order: { externalOrderId: "EB-1", buyer: "sam" } });
  });
});

describe("everyday exports", () => {
  it("inventory CSV has every item; cost columns only for people who may see costs", async () => {
    const full = await t.asUser(owner, (tx) => ex.inventoryCsv(tx, { canFin: true }));
    const rows = rowsOf(full.csv);
    expect(full.rows).toBe(6); expect(rows.length).toBe(6);
    expect(rows[0]).toMatchObject({ item_number: "ITM-000001", status: "sold", brand: "Lulus", size: "M", shelf: "B-01-01", purchase_number: "LOT-000001", cost: (SECRET_COST / 100).toFixed(2), cost_is: "verified" });
    expect(rows[0].product).toBe(`'=Wrap "Dress", long`);                   // quoted correctly, and not runnable as a formula
    expect(rows[3]).toMatchObject({ product: "mystery", cost: "", cost_is: "not known" }); // unknown cost is blank, never 0
    const plain = await t.asUser(assistant, (tx) => ex.inventoryCsv(tx, { canFin: false }));
    expect(plain.csv).not.toMatch(/cost/i); expect(plain.csv).not.toContain(String(SECRET_COST / 100));
    expect(rowsOf(plain.csv).length).toBe(6);
    // even if the page passed the wrong flag, the database refuses to hand costs to this person
    await expect(t.asUser(assistant, async (tx) => { const r = await ex.inventoryCsv(tx, { canFin: true }); if (!r.csv.includes(String(SECRET_COST / 100))) throw new Error("no costs came out"); })).rejects.toThrow();
    const onShelf = await t.asUser(owner, (tx) => ex.inventoryCsv(tx, { canFin: false, filter: { status: "on_hand", shelf: "b-01-01" } }));
    expect(rowsOf(onShelf.csv).map((r) => r.item_number)).toEqual(["ITM-000002"]);
  });
  it("label CSV has exactly the label columns, filtered", async () => {
    const all = await t.asUser(assistant, (tx) => ex.labelsCsv(tx, { status: "all", from: 1, to: 3 }));
    expect(all.csv.replace(/^﻿/, "").split("\r\n")[0]).toBe("item_number,barcode_value,name,size,color");
    expect(rowsOf(all.csv).map((r) => [r.item_number, r.barcode_value, r.size])).toEqual([["ITM-000001", "ITM-000001", "M"], ["ITM-000002", "ITM-000002", "M"], ["ITM-000003", "ITM-000003", "M"]]);
    expect((await t.asUser(assistant, (tx) => ex.labelsCsv(tx, { status: "reserved_label" }))).rows).toBe(2);
    expect((await t.asUser(assistant, (tx) => ex.labelsCsv(tx, { purchase: "lot-1", status: "all" }))).rows).toBe(3);
    await expect(t.asUser(assistant, (tx) => ex.labelsCsv(tx, { status: "nonsense" }))).rejects.toThrow();
  });
  it("audit exports: by shelf, missing, movement history", async () => {
    const shelves = rowsOf((await t.asUser(assistant, (tx) => ex.auditCsv(tx, "shelves"))).csv);
    expect(shelves.map((r) => [r.shelf, r.item_number])).toEqual([["B-01-01", "ITM-000002"], ["(no shelf yet)", "ITM-000004"]]);
    const missing = rowsOf((await t.asUser(assistant, (tx) => ex.auditCsv(tx, "missing"))).csv);
    expect(missing.map((r) => [r.item_number, r.last_known_shelf])).toEqual([["ITM-000003", "B-01-01"]]);
    const moves = rowsOf((await t.asUser(owner, (tx) => ex.auditCsv(tx, "movements"))).csv);
    expect(moves.length).toBe(3); expect(moves[0]).toMatchObject({ item_number: "ITM-000001", to_shelf: "B-01-01", moved_by: "owner" });
  });
});

describe("complete business data export", () => {
  it("contains every table with the right row counts, a manifest and a restore script", async () => {
    const { manifest, files, text } = await exportAs(owner);
    const tables = (await t.asService((tx) => tx`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'schema_migrations' order by 1`)).map((r) => r.table_name as string); // the migration runner's own record belongs to each database and is left out on purpose
    expect(tables.length).toBeGreaterThan(30);
    expect(manifest.tables.map((x) => x.name).sort()).toEqual(tables);
    expect(manifest.skipped).toEqual([]); expect(manifest.complete).toBe(true);
    for (const name of tables) {
      const real = (await t.asService((tx) => tx`select count(*)::int as n from ${tx(name)}`))[0].n;
      const entry = manifest.tables.find((x) => x.name === name)!;
      expect(entry.rows, name).toBe(real);
      expect(rowsOf(text(`${name}.csv`)).length, name).toBe(real);
    }
    expect(JSON.parse(text("manifest.json")).tables.length).toBe(tables.length);
    expect(Object.keys(files)).toContain("restore.sql");
    const costs = rowsOf(text("item_costs.csv"));
    expect(costs.filter((c) => c.cost_cents === String(SECRET_COST)).length).toBe(3);
    expect(costs.filter((c) => c.cost_cents === "").length).toBe(3);        // unknown stays empty, not 0
    expect(rowsOf(text("products.csv"))[0]).toMatchObject({ name: '=Wrap "Dress", long', description: "line one\nline two" }); // data export is exact, not spreadsheet-escaped
    expect(manifest.sequences.find((s) => s.name === "item_seq")?.last_value).toBe(6);
  });
  it("gives a person without financial access no financial tables and no cost anywhere", async () => {
    const { manifest, files } = await exportAs(assistant);
    const names = manifest.tables.map((x) => x.name);
    for (const fin of ["item_costs", "sales", "refunds", "purchase_lots", "expenses", "payouts", "documents", "bank_transactions", "audit_log", "owner_equity"]) {
      expect(names, fin).not.toContain(fin);
      expect(Object.keys(files), fin).not.toContain(`${fin}.csv`);
      expect(manifest.skipped.map((s) => s.name), fin).toContain(fin);
    }
    expect(names).toContain("items"); expect(names).toContain("products");
    expect(manifest.complete).toBe(false);
    const everything = Object.values(files).map((f) => strFromU8(f)).join("\n");
    expect(everything).not.toContain(String(SECRET_COST)); expect(everything).not.toContain(String(SECRET_COST * 3));
    // they see only their own team row
    expect(manifest.tables.find((x) => x.name === "profiles")).toMatchObject({ rows: 1, sees: "some" });
    // the accountant (financial access, read only) does get the money tables
    const acc = await exportAs(accountant);
    expect(acc.manifest.tables.map((x) => x.name)).toContain("sales");
    expect(strFromU8(acc.files["item_costs.csv"])).toContain(String(SECRET_COST));
  });
  it("restores into a new, empty database with identical rows and counters", async () => {
    const { manifest, files } = await exportAs(owner);
    const dir = mkdtempSync(path.join(os.tmpdir(), "rs-restore-"));
    for (const [name, data] of Object.entries(files)) writeFileSync(path.join(dir, name), data);
    const url = createDb(testDbName("exports_restore"));
    const psql = (args: string[]) => execFileSync("psql", [url, "-v", "ON_ERROR_STOP=1", "-q", "-At", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    psql(["-f", "restore.sql"]);
    for (const tb of manifest.tables) expect(Number(psql(["-c", `select count(*) from public."${tb.name}"`]).trim()), tb.name).toBe(tb.rows);
    expect(psql(["-c", "select item_code || '|' || status from items order by item_seq"]).trim().split("\n")).toEqual(["ITM-000001|sold", "ITM-000002|in_stock", "ITM-000003|missing", "ITM-000004|in_stock", "ITM-000005|reserved_label", "ITM-000006|reserved_label"]);
    expect(psql(["-c", `select name from products`]).trim()).toBe('=Wrap "Dress", long');
    expect(psql(["-c", `select size || '|' || (color = '')::text from variants`]).trim()).toBe("M|true");                // empty text came back as empty text, not null
    expect(psql(["-c", "select count(*) from item_costs where cost_cents is null"]).trim()).toBe("3");                   // unknown came back as unknown
    expect(psql(["-c", "select profit_cents from v_sale_profit"]).trim()).toBe(String(4000 - 300 - 100 - SECRET_COST));
    expect(psql(["-c", "select nextval('item_seq')"]).trim()).toBe("7");                                                 // numbers carry on; none reused
    expect(psql(["-c", "select count(*) from audit_log"]).trim()).toBe(String(manifest.tables.find((x) => x.name === "audit_log")!.rows)); // restore wrote no extra history
    // and it refuses to load on top of existing data
    expect(() => psql(["-f", "restore.sql"])).toThrow(/already has data/);
  });
});

describe("download streaming", () => {
  it("streams the complete export through the route's stream helper into a valid zip, with slow readers", async () => {
    const lib = await import("@/app/api/data/_lib");
    const res = lib.zipResponse("resale-studio-data", lib.pushStream((push, drain) => t.asService((tx) => ex.completeExport(tx, push, { userId: owner, drain, everything: true }))));
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="resale-studio-data-\d{4}-\d{2}-\d{2}\.zip"$/);
    const reader = res.body!.getReader(); const got: Uint8Array[] = [];
    for (;;) { const { done, value } = await reader.read(); if (done) break; got.push(value); await new Promise((r) => setTimeout(r, 1)); }
    const files = unzipSync(concat(got));
    expect(JSON.parse(strFromU8(files["manifest.json"])).complete).toBe(true);
    expect(rowsOf(strFromU8(files["items.csv"])).length).toBe(6);
    // a failure while producing surfaces as a broken download, not a silent short file
    const bad = lib.pushStream(async (push) => { push(new Uint8Array([1, 2, 3])); throw new Error("boom"); });
    await expect(new Response(bad).arrayBuffer()).rejects.toThrow();
  });
});

describe("photo backup", () => {
  it("splits photos into chunks and zips originals untouched with an index", async () => {
    const bytes = (n: number, fill: number) => Buffer.alloc(n, fill);
    await t.asUser(owner, async (tx) => {
      const items = await tx<{ id: string; item_code: string }[]>`select id, item_code from items where item_seq <= 3 order by item_seq`;
      let i = 0;
      for (const it of items) for (const shot of ["front", "back"]) {
        const p = await storage.putFile(`photos/${it.item_code}/${shot}-${i}.jpg`, bytes(1000 + i, i), "image/jpeg");
        await tx`insert into photos(item_id, storage_path, shot_type, bytes, sort) values (${it.id}, ${p}, ${shot}, ${1000 + i}, ${i})`; i++;
      }
      await tx`insert into photos(item_id, storage_path, shot_type, sort) values (${items[2].id}, 'photos/gone/missing.jpg', 'tag', 99)`; // a file that isn't in storage
      const product = (await tx`select id from products limit 1`)[0].id;
      const p = await storage.putFile(`photos/product/stock.png`, bytes(500, 7), "image/png");
      await tx`insert into photos(product_id, storage_path, shot_type, bytes) values (${product}, ${p}, 'stock', 500)`;
    });
    const chunks = await t.asUser(assistant, (tx) => ex.photoChunks(tx, { maxPhotos: 4 }));
    expect(chunks.map((c) => [c.scope, c.from, c.to, c.things, c.photos])).toEqual([["items", 1, 2, 2, 4], ["items", 3, 3, 1, 3], ["products", 1, 1, 1, 1]]);
    expect(chunks[1].sizeEstimated).toBe(true);
    const list = await t.asUser(assistant, (tx) => ex.photoList(tx, { scope: "items", from: 3, to: 3 }));
    const out: Uint8Array[] = [];
    const res = await ex.photoZip(list, (p) => storage.getFile(p), (c) => out.push(c));
    expect(res).toEqual({ written: 2, missing: 1 });
    const files = unzipSync(concat(out));
    expect(Object.keys(files).sort()).toEqual(["ITM-000003/01-front.jpg", "ITM-000003/02-back.jpg", "photos.csv"]);
    expect(Buffer.from(files["ITM-000003/01-front.jpg"]).equals(bytes(1004, 4))).toBe(true);   // byte for byte the original
    const index = rowsOf(strFromU8(files["photos.csv"]));
    expect(index.map((r) => [r.item_number, r.shot, r.file, !!r.problem])).toEqual([["ITM-000003", "front", "ITM-000003/01-front.jpg", false], ["ITM-000003", "back", "ITM-000003/02-back.jpg", false], ["ITM-000003", "tag", "", true]]);
    const prod = await t.asUser(assistant, (tx) => ex.photoList(tx, { scope: "products", from: 1, to: 1 }));
    expect(prod.map((p) => p.file)).toEqual(["PRD-000001/01-stock.png"]);
  });
});
