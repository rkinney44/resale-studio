// THE PRACTICE RESTORE. A realistic studio is built with the app's own functions in one environment (a database and a
// storage folder), backed up over HTTP through the real /api/backup route handlers by the real pull tool, restored
// into a completely separate environment (another database, another storage folder), and checked.
// Nothing here is mocked: two real Postgres databases, real files on disk, a real HTTP server and a real child process.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "child_process";
import { createHash, randomUUID } from "crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import type { Server } from "http";
import os from "os";
import path from "path";
import { zipSync } from "fflate";
import { DB_SUFFIX, createDb, testDb, testDbName, testStorageDir } from "./helpers";
import type { Tx } from "@/lib/db";

const root = path.resolve(__dirname, "..");
const name = "backup";
const sourceDir = testStorageDir(name);
const work = path.join(os.tmpdir(), `rs-backup-test-${name}${DB_SUFFIX}`);
const pulled = path.join(work, "pulled");
const targetDir = path.join(work, "target-storage");
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
/** Repeatable "photo" bytes of any size: the same seed always gives the same bytes, so restored files can be compared exactly. */
function bytes(seed: number, size: number): Buffer {
  const out = Buffer.alloc(size); let x = (seed * 2654435761) >>> 0;
  out[0] = 0xff; out[1] = 0xd8; out[2] = 0xff;
  for (let i = 3; i < size; i++) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; out[i] = x >>> 24; }
  return out;
}

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let backup: typeof import("@/server/backup");
let restore: typeof import("../tools/backup/lib/restore");
let owner: string, accountant: string, formerHelper: string;
let server: Server, base: string, token: string;
let targetUrl: string;
const timings: string[] = [];
const made: { bigPhoto?: { path: string; sha: string; item: string }; receipt?: { path: string; sha: string }; label?: { path: string; sha: string; order: string }; orphan?: string; ghost?: string } = {};

const newDb = (db: string): string => createDb(db); // unique per process, dropped when this file ends
function run(cmd: string, args: string[], input?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: root, env: { ...process.env } });
    let out = "";
    p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
    if (input !== undefined) p.stdin.end(input); else p.stdin.end();
    p.on("close", (code) => resolve({ code: code ?? -1, out }));
  });
}
/** Run work in the TARGET database as a signed-in user, exactly as the app does (row level security applies). */
async function asTargetUser<T>(sql: ReturnType<typeof restore.connect>, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (raw) => {
    const tx = raw as unknown as Tx;
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role: "authenticated" })}, true), set_config('app.user_id', ${userId}, true)`;
    await tx`set local role authenticated`;
    return fn(tx);
  }) as Promise<T>;
}
const latestFolder = () => path.join(pulled, readdirSync(pulled).filter((f) => /^\d{4}-/.test(f)).sort().pop()!);

beforeAll(async () => {
  rmSync(sourceDir, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  t = await testDb(name);
  core = await import("@/server/core"); backup = await import("@/server/backup"); restore = await import("../tools/backup/lib/restore");
  owner = await t.makeUser("owner"); accountant = await t.makeUser("accountant"); formerHelper = await t.makeUser("inventory_assistant", { active: false });
  // small parts, so the run has several file parts like a real library would (the defaults are 100 MB or 300 files)
  process.env.BACKUP_PART_MAX_FILES = "12"; process.env.BACKUP_PART_MAX_BYTES = String(5_000_000);
  const { backupServer } = await import("../tools/backup/local-serve");
  server = await backupServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 240_000);
afterAll(async () => { await new Promise((r) => server?.close(r)); });

describe("a realistic studio", () => {
  it("is built with the app's own functions: purchase, 120 items, shelves, photos, receipts, sales, refunds, a write-off, listings, a shipping label", async () => {
    const { putFile } = await import("@/lib/storage");
    const photos = await import("@/server/photos");
    const purchases = await import("@/server/purchases");
    const orders = await import("@/server/orders");
    const listings = await import("@/server/listings");
    await t.asUser(owner, async (tx) => {
      for (const c of ["A-01-01", "A-01-02", "A-02-01", "B-01-01", "B-01-02", "B-02-01"]) await tx`insert into locations(code, kind, capacity) values (${c}, 'bin', 40)`;
      const bins = await tx<{ id: string }[]>`select id from locations order by code`;
      await tx`update channels set enabled = true, account_status = 'active', fee_percent_bp = 800, processing_percent_bp = 290, processing_fixed_cents = 30 where key in ('whatnot','ebay','poshmark')`;
      const ch = Object.fromEntries((await tx`select key, id from channels`).map((c) => [c.key, c.id])) as Record<string, string>;
      // settings changes
      await tx`insert into settings(key, value) values ('business', ${tx.json({ name: "Kaitlyn's Closet", timezone: "America/Chicago" } as never)}) on conflict (key) do update set value = settings.value || excluded.value`;
      await tx`insert into settings(key, value) values ('environment', '"production"'::jsonb) on conflict (key) do update set value = excluded.value`;

      // a purchase with landed cost, allocated across its items
      const lot = await purchases.createPurchase(tx, { supplierName: "Bella Wholesale", purchaseDate: "2026-10-03", merchandiseCents: 90000, shippingCents: 4500, taxCents: 0, discountCents: 1500, qtyPurchased: 100, costBasis: "verified" }, owner);
      const dress = (await tx`insert into products(name, brand, category, retail_cents, suggested_price_cents, upc) values ('Wrap Midi Dress','Lulus','Dresses',6800,3800,'012345678905') returning id`)[0].id as string;
      const lines = [];
      for (const [size, color] of [["S", "Sage"], ["M", "Sage"], ["L", "Sage"], ["M", "Blush"]]) lines.push({ variantId: (await tx`insert into variants(product_id, size, color) values (${dress}, ${size}, ${color}) returning id`)[0].id as string, qty: 25 });
      const items = await core.createBatch(tx, { productId: dress, lotId: lot.id, lines, condition: "new_with_tags", userId: owner });
      await core.allocateLotCosts(tx, lot.id, owner);
      for (let i = 0; i < items.length; i++) if (i % 5 !== 4) await core.moveItems(tx, [items[i].id], bins[i % bins.length].id);
      const bag = (await tx`insert into products(name, brand, category) values ('Leather Crossbody','Coach','Handbags') returning id`)[0].id as string;
      const bags = await core.createItems(tx, { count: 12, productId: bag, condition: "good", locationId: bins[2].id, userId: owner });   // cost unknown on purpose
      await core.createItems(tx, { count: 8, quickName: "Mixed denim, needs sorting", userId: owner });
      await core.reserveLabels(tx, 10, owner);
      await core.setItemCost(tx, bags[0].id, 4000, "estimated", owner);

      // photos, written through the app's photo path (putFile underneath), with known bytes
      for (let i = 0; i < 28; i++) await photos.savePhoto(tx, { itemId: items[i].id, itemCode: items[i].item_code, data: bytes(i + 1, 20_000 + i * 997), mime: "image/jpeg", shotType: i % 2 ? "back" : "front", userId: owner, aiCopy: i % 4 === 0 ? bytes(1000 + i, 4000) : null });
      const big = bytes(777, 3_400_000);                                                                                   // a real phone photo is several megabytes
      const bigRow = await photos.savePhoto(tx, { itemId: bags[0].id, itemCode: bags[0].item_code, data: big, mime: "image/jpeg", shotType: "front", userId: owner });
      const bigPath = (await tx`select storage_path from photos where id = ${bigRow.id}`)[0].storage_path as string;
      made.bigPhoto = { path: bigPath, sha: sha(big), item: bags[0].item_code };
      await photos.savePhoto(tx, { itemId: bags[1].id, itemCode: bags[1].item_code, data: bytes(778, 60_000), mime: "image/heic", filename: "IMG_0042.HEIC", shotType: "front", userId: owner, displayCopy: bytes(779, 30_000) });

      // a receipt and an invoice, stored as documents and attached to the purchase
      const receipt = Buffer.concat([Buffer.from("%PDF-1.4\n"), bytes(5, 180_000)]);
      const rPath = await putFile(`documents/2026/${randomUUID()}.pdf`, receipt, "application/pdf");
      const reg = await purchases.registerDocument(tx, { kind: "receipt", storagePath: rPath, filename: "bella-receipt.pdf", mime: "application/pdf", sha256: sha(receipt), aiConfigured: false, userId: owner });
      await tx`update documents set lot_id = ${lot.id} where id = ${reg.id}`;
      made.receipt = { path: rPath, sha: sha(receipt) };
      const invoice = Buffer.concat([Buffer.from("%PDF-1.4\n"), bytes(6, 90_000)]);
      const iPath = await putFile(`documents/2026/${randomUUID()}.pdf`, invoice, "application/pdf");
      await purchases.registerDocument(tx, { kind: "invoice", storagePath: iPath, filename: "bella-invoice.pdf", mime: "application/pdf", sha256: sha(invoice), aiConfigured: false, userId: owner });

      // listings: a single listing live in two places, and one quantity listing that covers three identical units
      await tx`insert into listings(item_id, channel_id, status, title, price_cents, approved_by, approved_at, published_at) values
                 (${items[40].id}, ${ch.ebay}, 'active', 'Lulus Wrap Midi Dress Sage M NWT', 3800, ${owner}, now(), now()),
                 (${items[40].id}, ${ch.poshmark}, 'active', 'Lulus Wrap Midi Dress Sage M', 4000, ${owner}, now(), now()),
                 (${items[41].id}, null, 'draft', 'Lulus Wrap Midi Dress Sage M', 3800, null, null, null)`;
      await tx`update items set status = 'listed', listed_at = now() where id = ${items[40].id}`;
      const single = await listings.createDraft(tx, { itemId: items[42].id, channelId: ch.ebay });                       // a draft made the way the Listings screen makes one
      expect(single.existing).toBe(false);
      const multi = (await tx`insert into listings(product_id, variant_id, channel_id, status, title, quantity, price_cents) values (${dress}, ${lines[3].variantId}, ${ch.poshmark}, 'active', 'Blush M, three available', 3, 3600) returning id`)[0].id as string;
      for (const it of items.slice(75, 78)) await tx`insert into listing_items(listing_id, item_id) values (${multi}, ${it.id})`;
      await tx`update items set status = 'listed', listed_at = now() where id = any(${items.slice(75, 78).map((i) => i.id)}::uuid[])`;

      // sales across marketplaces, months and cost situations
      const day = (iso: string) => new Date(`${iso}T18:00:00Z`);
      const sold: string[] = [];
      for (let i = 0; i < 9; i++) sold.push((await core.recordSale(tx, { itemId: items[i].id, channelId: ch.whatnot, grossCents: 3400 + i * 200, shippingChargedCents: 599, shippingCostCents: 480, soldAt: day(i < 3 ? "2026-10-20" : i < 6 ? "2026-11-14" : "2026-12-05"), order: { externalOrderId: `WN-10${i}`, buyer: `buyer${i}` }, userId: owner })).saleId);
      const ebay = await core.recordSale(tx, { itemId: items[40].id, channelId: ch.ebay, grossCents: 4200, marketplaceFeeCents: 546, processingFeeCents: 152, soldAt: day("2026-12-08"), order: { externalOrderId: "EB-555", buyer: "sam" }, userId: owner });   // leaves a take-down to-do for Poshmark
      await core.recordSale(tx, { itemId: bags[2].id, channelId: ch.direct, grossCents: 9500, noOrder: true, soldAt: day("2026-12-10"), userId: owner });   // unknown cost
      await core.recordSale(tx, { itemId: bags[0].id, channelId: ch.direct, grossCents: 12000, noOrder: true, soldAt: day("2026-11-28"), userId: owner });  // estimated cost
      // refunds: one partial (buyer keeps it), one full with the item back on the shelf
      await core.recordRefund(tx, { saleId: sold[1], amountCents: 500, reason: "small stain", userId: owner });
      await core.recordRefund(tx, { saleId: sold[4], amountCents: 3400 + 4 * 200 + 599, feeRefundCents: 336, returnShippingCents: 520, itemReturned: true, restock: true, reason: "didn't fit", userId: owner });
      // fulfillment progress, and a shipping label file on one order
      await tx`update orders set status = 'shipped', shipped_at = now() - interval '2 days', tracking = '9400100000000000000000', carrier = 'USPS' where external_order_id in ('WN-100','WN-102')`;
      await tx`update items set status = 'shipped' where id in (select item_id from sales s join orders o on o.id = s.order_id where o.status = 'shipped')`;
      const label = Buffer.concat([Buffer.from("%PDF-1.4\n"), bytes(9, 45_000)]);
      const lPath = await putFile(`documents/2026/${randomUUID()}.pdf`, label, "application/pdf");
      const labelOrder = (await tx`select id from orders where external_order_id = 'EB-555'`)[0].id as string;
      await orders.attachLabel(tx, labelOrder, { storagePath: lPath, filename: "label-EB-555.pdf", mime: "application/pdf", sha256: sha(label), userId: owner });
      made.label = { path: lPath, sha: sha(label), order: labelOrder };
      void ebay;
      // a write-off, money in and out, and a correction to a cost
      await core.writeOffItem(tx, items[90].id, "donated", { note: "church sale", userId: owner });
      await tx`insert into expenses(spent_on, category, amount_cents, vendor) values ('2026-11-03', 'packaging', 4599, 'Uline'), ('2026-12-02', 'software', 1900, 'Label app')`;
      await tx`insert into payouts(channel_id, paid_on, amount_cents, external_ref) values (${ch.whatnot}, '2026-11-20', 11000, 'PO-1')`;
      await tx`insert into owner_equity(happened_on, kind, amount_cents, note) values ('2026-10-01', 'contribution', 150000, 'Getting started')`;
      await core.setItemCost(tx, items[50].id, 1234, "verified", owner);
    });
    // an import, so import history is part of the business being backed up
    const imp = await import("@/server/imports");
    const parsed = imp.parseCsv("Product Name,Brand,Size,Quantity\nImported tee,Madewell,M,3\n");
    await t.asUser(owner, (tx) => imp.commitImport(tx, "inventory", { parsed, mapping: imp.autoMap("inventory", parsed.headers), filename: "tees.csv", userId: owner }));
    // loose ends a real studio has: a stored file no record points to, a record whose file is gone, an upload in flight
    made.orphan = "photos/ITM-000001/left-behind.jpg"; writeFileSync(path.join(sourceDir, made.orphan), bytes(31, 9000));
    mkdirSync(path.join(sourceDir, "uploads/tmp"), { recursive: true }); writeFileSync(path.join(sourceDir, "uploads/tmp", randomUUID()), bytes(32, 500));
    made.ghost = "photos/ITM-000003/vanished.jpg";
    await t.asService((tx) => tx`insert into photos(item_id, storage_path, shot_type, sort) select id, ${made.ghost!}, 'other', 9 from items where item_code = 'ITM-000003'`);

    const n = (await t.asService((tx) => tx`select (select count(*)::int from items) as items, (select count(*)::int from photos) as photos, (select count(*)::int from documents) as documents,
      (select count(*)::int from sales) as sales, (select count(*)::int from refunds) as refunds, (select count(*)::int from write_offs) as write_offs, (select count(*)::int from listings) as listings,
      (select count(*)::int from listing_items) as listing_items, (select count(*)::int from audit_log) as audit, (select count(*)::int from tasks) as tasks, (select count(*)::int from import_batches) as imports`))[0];
    expect(n.items).toBe(100 + 12 + 8 + 10 + 3);
    expect(n).toMatchObject({ photos: 31, documents: 3, sales: 12, refunds: 2, write_offs: 1, imports: 1 });
    expect(n.listings).toBeGreaterThanOrEqual(4); expect(n.listing_items).toBe(3); expect(n.audit).toBeGreaterThan(300); expect(n.tasks).toBeGreaterThanOrEqual(1);
  }, 240_000);
});

describe("full backup over HTTP, with the pull tool", () => {
  it("only the owner's token opens /api/backup, and only the owner can make one", async () => {
    expect((await fetch(`${base}/api/backup/runs`, { headers: { Authorization: "Bearer rsb_not-a-real-token-not-a-real-token-not-a-real-token" } })).status).toBe(401);
    // settings are writable by partners, but this key is the owner's alone (database trigger)
    const partner = await t.makeUser("partner", { fin: false });
    await expect(t.asUser(partner, (tx) => backup.createBackupToken(tx, partner))).rejects.toThrow(/Only the owner/);
    await expect(t.asUser(partner, (tx) => tx`insert into settings(key, value) values ('environment', '"development"') on conflict (key) do update set value = excluded.value`)).rejects.toThrow(/Only the owner/);
    const first = (await t.asUser(owner, (tx) => backup.createBackupToken(tx, owner))).token;
    token = (await t.asUser(owner, (tx) => backup.createBackupToken(tx, owner))).token;             // replacing it turns the first one off
    expect((await fetch(`${base}/api/backup/runs`, { headers: { Authorization: `Bearer ${first}` } })).status).toBe(401);
    expect((await fetch(`${base}/api/backup/runs`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
    // only a fingerprint is stored, never the token
    const stored = JSON.stringify((await t.asService((tx) => tx`select value from settings where key = 'backup_token'`))[0].value);
    expect(stored).not.toContain(token); expect(stored).toContain(sha(token));
    // the backup tables are the owner's: the accountant (who sees all the money) can't read them
    expect((await t.asUser(accountant, (tx) => tx`select count(*)::int as n from backup_runs`))[0].n).toBe(0);
    expect(await t.asUser(owner, (tx) => backup.backupStatus(tx))).toMatchObject({ lastCompleteAt: null, nudge: true });
  });

  it("pull.mjs downloads every part, verifies every checksum against the manifests, and the run is recorded as complete", async () => {
    const t0 = Date.now();
    const r = await run(process.execPath, ["tools/backup/pull.mjs", "--url", base, "--token", token, "--dest", pulled]);
    timings.push(`pull (backup over HTTP + checksum check): ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    expect(r.out).toMatch(/Backup complete and verified/);
    // exit code 3 = complete, with a warning that a file was unreadable on the server; none are, so 0. The ghost row is a WARNING line only.
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/WARNING: 1 record\(s\) point to a file that was already missing/);
    const dir = latestFolder();
    const info = JSON.parse(readFileSync(path.join(dir, "backup.json"), "utf8"));
    expect(info.verified).toBe(true);
    expect(info.parts.length).toBeGreaterThanOrEqual(4);                                           // the database part and several file parts
    expect(info.parts[0]).toMatchObject({ part: 0, kind: "database" });
    const total = info.parts.reduce((s: number, p: { bytes: number }) => s + p.bytes, 0);
    timings.push(`backup size on disk: ${(total / 1e6).toFixed(2)} MB in ${info.parts.length} parts (${info.rows} database rows, ${info.files} stored files, ${(info.file_bytes / 1e6).toFixed(2)} MB of files)`);
    // no part is larger than the limits set for this run (5 MB or 12 files), except a part holding one oversize file
    const list = readFileSync(path.join(dir, "files-manifest.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const perPart = new Map<number, number>(); for (const f of list) perPart.set(f.part, (perPart.get(f.part) ?? 0) + 1);
    expect(Math.max(...perPart.values())).toBeLessThanOrEqual(12);
    // every stored file is listed with its size, checksum and the row that points to it
    const big = list.find((f) => f.path === made.bigPhoto!.path);
    expect(big).toMatchObject({ bytes: 3_400_000, sha256: made.bigPhoto!.sha }); expect(big.refs[0]).toMatchObject({ table: "photos", column: "storage_path" });
    expect(list.find((f) => f.path === made.receipt!.path)).toMatchObject({ sha256: made.receipt!.sha, mime: "application/pdf" });
    expect(list.find((f) => f.path === made.label!.path).refs[0]).toMatchObject({ table: "documents" });
    expect(list.filter((f) => /\.ai\.jpg$/.test(f.path)).every((f) => f.refs[0].derived && f.refs[0].table === "photos")).toBe(true);   // AI copies ride along with their photo
    expect(list.filter((f) => /\.ai\.jpg$/.test(f.path)).length).toBe(7);
    expect(list.find((f) => /\.view\.jpg$/.test(f.path)).refs[0]).toMatchObject({ table: "photos", column: "display_path" });          // the display copy of the HEIC photo
    expect(list.find((f) => f.path === made.orphan)).toMatchObject({ orphan: true });                                                    // kept, and flagged
    expect(list.some((f) => f.path.startsWith("uploads/tmp/"))).toBe(false);                                                             // an upload in flight is not business data
    expect(list.length).toBe(28 + 7 + 1 + 2 + 3 + 1);
    // the server's own record of the run
    const runRow = (await t.asService((tx) => tx`select status, via, parts, file_count, manifest_sha256, files_manifest_sha256, finished_at, problems from backup_runs where id = ${info.run_id}`))[0];
    expect(runRow).toMatchObject({ status: "complete", via: "token", parts: info.parts.length, file_count: list.length, manifest_sha256: info.manifest_sha256, files_manifest_sha256: info.files_manifest_sha256 });
    expect(runRow.problems).toMatchObject({ files_without_rows: 1, rows_without_files: 1, temporary: 1, unreadable_files: 0 });
    expect(await t.asUser(owner, (tx) => backup.backupStatus(tx))).toMatchObject({ daysAgo: 0, nudge: false, message: "Last full backup: today." });
    expect(await t.asUser(owner, (tx) => backup.backupStatus(tx, new Date(Date.now() + 8 * 86_400_000)))).toMatchObject({ daysAgo: 8, nudge: true });
    // a floor helper can be told the date (for Home) without being able to read the backup tables
    expect((await t.asUser(accountant, (tx) => backup.backupStatus(tx))).daysAgo).toBe(0);
  }, 240_000);

  it("the database part holds every table in the schema, the sign-in map without passwords, the orphan report and the figures", async () => {
    const reader = await backup.folderReader(latestFolder());
    try {
      const m = await reader.manifest();
      const tables = (await t.asService((tx) => tx`select table_name as n from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`)).map((r) => r.n).sort();
      expect(m.tables.map((x) => x.name).sort()).toEqual(tables);                                    // schema-driven: whatever tables exist, including ones other modules add
      for (const must of ["audit_log", "settings", "listings", "listing_items", "locations", "sales", "refunds", "purchase_lots", "item_costs", "expenses", "payouts", "import_batches", "import_batch_entities", "write_offs", "finance_exceptions", "documents", "photos"]) expect(tables).toContain(must);
      const users = JSON.parse((await reader.entry("auth_users.json")).toString("utf8"));
      expect(users.length).toBe(4); expect(Object.keys(users[0]).sort()).toEqual(["active", "email", "id", "role"]);
      const everything = (await Promise.all(m.tables.map((x) => reader.entry(x.file)))).map((b) => b.toString("utf8")).join("\n") + (await reader.entry("auth_users.json")).toString("utf8");
      expect(everything).not.toMatch(/encrypted_password|\$2[aby]\$/);                              // no password hashes anywhere
      const orphans = JSON.parse((await reader.entry("orphans.json")).toString("utf8"));
      expect(orphans.files_without_rows).toEqual([{ path: made.orphan, bytes: 9000 }]);
      expect(orphans.rows_without_files).toEqual([expect.objectContaining({ table: "photos", column: "storage_path", path: made.ghost })]);
      expect(m.figures.periods.map((p) => p.label)).toEqual(["all time", "December 2026", "November 2026", "October 2026"]);
      expect(m.figures.periods[0].summary.salesCount).toBe(12);
      expect(m.figures.periods.slice(1).reduce((s, p) => s + p.summary.salesCount, 0)).toBe(12);
      expect(m.audit.rows).toBeGreaterThan(300);
      expect((await backup.checkBackupFolder(reader, { manifest_sha256: reader.info.manifest_sha256 })).ok).toBe(true);
    } finally { reader.close(); }
  });
});

describe("Check my backup, as the Import & Export page runs it", () => {
  it("from an uploaded database part and files list, the site that was just backed up matches; and a later change shows up", async () => {
    const dir = latestFolder();
    const info = JSON.parse(readFileSync(path.join(dir, "backup.json"), "utf8"));
    const reader = backup.databaseZipReader(readFileSync(path.join(dir, info.parts[0].file)), readFileSync(path.join(dir, "files-manifest.ndjson"), "utf8"));
    try {
      const store = backup.localStore(sourceDir);
      const files = await reader.files();
      const check = () => t.asService(async (tx) => {
        await tx`set transaction isolation level repeatable read, read only`;
        return backup.summarize([...(await backup.verifyDatabase(tx, reader)), await backup.verifyFileLinks(tx, store, files, await backup.knownMissingFiles(reader))]);
      });
      // downloading the parts changed the backup's own bookkeeping after the snapshot; that is not a difference in the business
      const clean = await check();
      expect(clean.checks.filter((c) => !c.ok)).toEqual([]);
      // files are checked a few at a time, as the page does
      let differences: string[] = [], checked = 0;
      for (let at = 0; at < files.length; at += 15) { const r = await backup.verifyFiles(store, files.slice(at, at + 15)); differences = differences.concat(r.differences); checked += r.checked; }
      expect(differences).toEqual([]); expect(checked).toBe(files.length);
      // one new expense after the backup: the check says exactly that
      await t.asUser(owner, (tx) => tx`insert into expenses(spent_on, category, amount_cents, vendor) values ('2026-12-14', 'packaging', 700, 'Tape')`);
      const later = await check();
      expect(later.ok).toBe(false);
      expect(backup.reportText(later)).toMatch(/expenses: 3 rows here, 2 in the backup/);
      expect(backup.reportText(later)).toMatch(/December 2026: expensesCents is \d+, backup has \d+/);
      await t.asService(async (tx) => { await tx`set local session_replication_role = replica`; await tx`delete from expenses where vendor = 'Tape'`; await tx`delete from audit_log where entity = 'expenses' and after ->> 'vendor' = 'Tape'`; });
    } finally { reader.close(); }
  }, 120_000);
});

describe("restore into a separate environment", () => {
  let sql: ReturnType<typeof restore.connect>;
  let store: ReturnType<typeof backup.localStore>;
  let reader: Awaited<ReturnType<typeof backup.folderReader>>;
  beforeAll(() => {
    targetUrl = newDb(testDbName(`${name}_target`));                                                    // a different database: migrated, otherwise empty
    sql = restore.connect(targetUrl); store = backup.localStore(targetDir);                         // a different storage folder: does not exist yet
  }, 240_000);
  afterAll(async () => { reader?.close(); await sql?.end({ timeout: 5 }); });

  it("restores, and verify finds zero differences", async () => {
    expect(targetUrl).not.toBe(process.env.DATABASE_URL); expect(path.resolve(targetDir)).not.toBe(path.resolve(sourceDir)); expect(existsSync(targetDir)).toBe(false);
    reader = await backup.folderReader(latestFolder());
    const log: string[] = [];
    const r = await restore.restoreBackup(reader, { sql, store, auth: { mode: "local" }, ref: testDbName(`${name}_target`) }, { environment: "development", log: (l) => log.push(l) });
    timings.push(`restore into a fresh database and folder: ${(r.ms.total / 1000).toFixed(1)} s (check backup ${r.ms.check} ms, files ${r.ms.files} ms, database ${r.ms.database} ms, sign-ins ${r.ms.signIns} ms, verify ${r.ms.verify} ms); ${r.rows} rows in ${r.tables} tables, ${r.files} files, ${(r.fileBytes / 1e6).toFixed(2)} MB`);
    writeFileSync(path.join(os.tmpdir(), "rs-backup-practice.txt"), [...timings, "", ...log, "", restore.reportText(r.report, "Restore check")].join("\n") + "\n");
    expect(restore.reportText(r.report)).toMatch(/PASS/);
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.report.differences).toBe(0);
    expect(r.report.checks.map((c) => c.name)).toEqual([
      "Every table has the same rows", "Every item keeps its photos, shelf, product, size, purchase and cost status", "Every sale keeps its item, order, refunds and computed profit",
      "Report totals match the figures recorded at backup time", "Change history is complete", "Settings match", "Counters continue after the highest restored number",
      "Every photo, receipt and label row points to its file", "Every stored file has exactly the bytes in the backup"]);
    expect(r.triggerMode).toBe("replica");
    expect(r.signIns.created.length).toBe(3); expect(r.signIns.skipped.length).toBe(1);             // the turned-off helper gets no sign-in back
    expect(r.signIns.created.length + r.signIns.skipped.length).toBe(4);
  }, 240_000);

  it("restored photographs, documents, inventory and financial records are still attached to each other (checked independently of the verify tool)", async () => {
    // the multi-megabyte photo: same bytes, attached to the same item, which still has its estimated cost and its sale
    expect(sha(readFileSync(path.join(targetDir, made.bigPhoto!.path)))).toBe(made.bigPhoto!.sha);
    const bag = (await sql`select i.item_code, i.status, p.name, c.cost_cents, c.cost_status, (select count(*)::int from photos ph where ph.item_id = i.id) as photos, vp.profit_cents
      from photos ph join items i on i.id = ph.item_id join products p on p.id = i.product_id join item_costs c on c.item_id = i.id left join v_sale_profit vp on vp.item_id = i.id where ph.storage_path = ${made.bigPhoto!.path}`)[0];
    expect(bag).toMatchObject({ item_code: made.bigPhoto!.item, status: "shipped", name: "Leather Crossbody", cost_cents: 4000, cost_status: "estimated", photos: 1 });
    const bagSource = (await t.asService((tx) => tx`select vp.profit_cents from v_sale_profit vp join items i on i.id = vp.item_id where i.item_code = ${made.bigPhoto!.item}`))[0];
    expect(bag.profit_cents).toBe(bagSource.profit_cents); expect(Number(bag.profit_cents)).toBeGreaterThan(0);
    // the receipt: same bytes, still on the purchase, whose items still carry their share of the landed cost
    expect(sha(readFileSync(path.join(targetDir, made.receipt!.path)))).toBe(made.receipt!.sha);
    const lot = (await sql`select l.lot_code, l.total_landed_cents, s.name as supplier, (select count(*)::int from items i where i.lot_id = l.id) as items,
      (select sum(c.cost_cents)::int from items i join item_costs c on c.item_id = i.id where i.lot_id = l.id) as cost_sum from documents d join purchase_lots l on l.id = d.lot_id join suppliers s on s.id = l.supplier_id where d.storage_path = ${made.receipt!.path}`)[0];
    expect(lot).toMatchObject({ lot_code: "LOT-000001", total_landed_cents: 93000, supplier: "Bella Wholesale", items: 100 });
    expect(lot.cost_sum).toBe(93000 - Math.floor(93000 / 100) + 1234);                               // the split still adds up, with the one corrected cost
    // the shipping label: same bytes, still on its order, whose sale still has its real fees
    expect(sha(readFileSync(path.join(targetDir, made.label!.path)))).toBe(made.label!.sha);
    const ord = (await sql`select o.external_order_id, o.buyer, d.kind, s.marketplace_fee_cents, s.fees_estimated, i.item_code from orders o join documents d on d.id = o.label_document_id join sales s on s.order_id = o.id join items i on i.id = s.item_id where o.id = ${made.label!.order}`)[0];
    expect(ord).toMatchObject({ external_order_id: "EB-555", buyer: "sam", kind: "shipping_label", marketplace_fee_cents: 546, fees_estimated: false });
    // the sale it belongs to still has its take-down to-do pointing at the Poshmark listing
    expect((await sql`select t.kind, t.status, l.status as listing from tasks t join listings l on l.id = t.listing_id join items i on i.id = t.item_id where i.item_code = ${ord.item_code}`)[0]).toEqual({ kind: "delist", status: "open", listing: "delist_needed" });
    // the refund with restock, the write-off and the unknown-cost sale all survive as they were
    expect((await sql`select count(*)::int as n from v_sale_profit where profit_cents is null`)[0].n).toBe(1);
    expect((await sql`select i.status, w.kind from write_offs w join items i on i.id = w.item_id`)[0]).toEqual({ status: "donated", kind: "donated" });
    // loading did not write a second history: the audit log is exactly the source's, to the row
    const a = (await t.asService((tx) => tx`select count(*)::int as n, max(id)::int as top from audit_log`))[0], b = (await sql`select count(*)::int as n, max(id)::int as top from audit_log`)[0];
    expect(b).toEqual(a);
    expect((await sql`select count(*)::int as n from item_movements`)[0].n).toBe((await t.asService((tx) => tx`select count(*)::int as n from item_movements`))[0].n);
    // the copy knows it is a copy: not flagged production, and production's backup token does not work on it
    expect((await sql`select value from settings where key = 'environment'`)[0].value).toBe("development");
    expect((await sql`select count(*)::int as n from settings where key = 'backup_token'`)[0].n).toBe(0);
    // the target keeps its own record of applied migrations
    expect((await sql`select count(*)::int as n from schema_migrations`)[0].n).toBeGreaterThan(10);
  });

  it("the restored copy works as the app: the owner signs in by the same id, and the next item number continues after the highest one", async () => {
    const top = Number((await sql`select max(item_seq) as n from items`)[0].n);
    expect((await sql`select email from auth.users where id = ${owner}`).length).toBe(1);
    expect((await sql`select encrypted_password from auth.users where id = ${owner}`)[0].encrypted_password).toBeNull();   // no password travels: the person resets it
    const made2 = await asTargetUser(sql, owner, async (tx) => {
      const before = (await tx`select count(*)::int as n from audit_log`)[0].n;
      const items = await core.createItems(tx, { count: 2, quickName: "first items after the restore", userId: owner });
      const sale = await core.recordSale(tx, { itemId: items[0].id, grossCents: 1500, noOrder: true, userId: owner });
      return { items, sale, audited: (await tx`select count(*)::int as n from audit_log`)[0].n - before, lot: (await tx`insert into purchase_lots(merchandise_cents) values (100) returning lot_code`)[0].lot_code };
    });
    expect(made2.items.map((i) => i.item_seq)).toEqual([top + 1, top + 2]);                          // never a reused number
    expect(made2.lot).toBe("LOT-000002");
    expect(made2.audited).toBeGreaterThan(0);                                                        // triggers are back on
    // a turned-off person still sees nothing in the copy: row level security is in force there too
    expect((await asTargetUser(sql, formerHelper, (tx) => tx`select count(*)::int as n from items`))[0].n).toBe(0);
    // ...and verify now reports exactly what was just changed, nothing else
    const again = await restore.verifyEnvironment({ sql, store }, reader);
    expect(again.ok).toBe(false);
    const failing = again.checks.filter((c) => !c.ok).map((c) => c.name);
    expect(failing).toContain("Every table has the same rows"); expect(failing).toContain("Report totals match the figures recorded at backup time");
    expect(failing).not.toContain("Every stored file has exactly the bytes in the backup");
  });

  it("refuses a target that holds data; wipes only a development target, only with the flag and the typed project ref; never production", async () => {
    const target = { sql, store, auth: { mode: "local" as const }, ref: testDbName(`${name}_target`) };
    const count = async () => (await sql`select count(*)::int as n from items`)[0].n as number;
    const before = await count();
    await expect(restore.restoreBackup(reader, target, { environment: "development" })).rejects.toThrow(/not empty.*--wipe-development.*Nothing was changed/s);
    await expect(restore.restoreBackup(reader, target, { environment: "development", wipeDevelopment: true, typedRef: "something-else" })).rejects.toThrow(/type its project ref exactly/);
    await expect(restore.restoreBackup(reader, target, { environment: "production", wipeDevelopment: true, typedRef: target.ref })).rejects.toThrow(/only works together with --environment development/);
    await sql`update settings set value = '"production"' where key = 'environment'`;
    await expect(restore.restoreBackup(reader, target, { environment: "development", wipeDevelopment: true, typedRef: target.ref })).rejects.toThrow(/flagged as production.*never replaces a production database/s);
    expect(await count()).toBe(before);                                                              // every refusal left it alone
    await sql`update settings set value = '"development"' where key = 'environment'`;
    writeFileSync(path.join(targetDir, "photos/ITM-000001/stray.jpg"), bytes(99, 100));              // a file from the old contents
    // with the flag and the right ref, and this time forcing the trigger path that needs no special privilege
    const r = await restore.restoreBackup(reader, target, { environment: "development", wipeDevelopment: true, typedRef: target.ref, triggerMode: "alter" });
    expect(r.triggerMode).toBe("alter"); expect(r.report.ok).toBe(true); expect(r.report.differences).toBe(0); expect(r.filesRemoved).toBe(1);
    expect(await count()).toBe(before - 2);                                                          // back to exactly the backup
    expect((await sql`select count(*)::int as n from pg_trigger where not tgisinternal and tgenabled = 'D'`)[0].n).toBe(0);   // every trigger switched back on
    timings.push(`second restore (wipe-development, ALTER TABLE ... DISABLE TRIGGER USER path): ${(r.ms.total / 1000).toFixed(1)} s`);
  }, 240_000);

  it("as a role that is not a superuser (like Supabase's postgres role), auto mode falls back to the ALTER TABLE path and still verifies clean", async () => {
    const db = testDbName(`${name}_plain`);
    const url = newDb(db);
    const admin = restore.connect(url);
    try {
      // a login role with no superuser rights that owns the app's tables and sequences, as "postgres" does on Supabase
      await admin.unsafe(`
        do $$ begin if not exists (select 1 from pg_roles where rolname = 'rs_plain_owner') then create role rs_plain_owner login nosuperuser; end if; end $$;
        grant authenticated, anon to rs_plain_owner;
        grant all on schema public, app, auth to rs_plain_owner;
        grant all on all tables in schema auth to rs_plain_owner;
        do $$ declare r record; begin
          for r in select c.relname, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'S', 'v') and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('a', 'i') and c.relkind = 'S') loop
            execute format('alter %s public.%I owner to rs_plain_owner', case r.relkind when 'r' then 'table' when 'S' then 'sequence' else 'view' end, r.relname);
          end loop;
        end $$;`);
      const plain = restore.connect(url.replace("postgres@", "rs_plain_owner@"));
      try {
        expect((await plain`select rolsuper from pg_roles where rolname = current_user`)[0].rolsuper).toBe(false);
        await expect(plain.begin((tx) => tx`set local session_replication_role = replica`)).rejects.toThrow(/permission denied/);   // this role really may not
        const log: string[] = [];
        const r = await restore.restoreBackup(reader, { sql: plain, store: backup.localStore(path.join(work, "plain-storage")), auth: { mode: "local" }, ref: db }, { environment: "development", log: (l) => log.push(l) });
        expect(log.join("\n")).toMatch(/session_replication_role is not allowed for this role.*using ALTER TABLE/);
        expect(r.triggerMode).toBe("alter"); expect(r.report.ok).toBe(true); expect(r.report.differences).toBe(0);
        timings.push(`third restore (non-superuser role, automatic fallback to ALTER TABLE): ${(r.ms.total / 1000).toFixed(1)} s`);
      } finally { await plain.end({ timeout: 5 }); }
    } finally { await admin.end({ timeout: 5 }); }
  }, 240_000);

  it("the command-line verify tool agrees (exit code 0, PASS)", async () => {
    const r = await run(process.execPath, ["tools/backup/verify.mjs", "--backup", latestFolder(), "--database-url", targetUrl, "--storage-dir", targetDir]);
    expect(r.out).toMatch(/Backup folder check: pass/); expect(r.out).toMatch(/Environment check: PASS/); expect(r.out).toMatch(/No differences found/);
    expect(r.code).toBe(0);
  }, 120_000);
});

describe("corruption is caught", () => {
  it("one damaged file in a copy of the backup: the folder check names it, and restore refuses before touching anything", async () => {
    const copy = path.join(work, "copy-bad-file"); cpSync(latestFolder(), copy, { recursive: true });
    const info = JSON.parse(readFileSync(path.join(copy, "backup.json"), "utf8"));
    const list = readFileSync(path.join(copy, "files-manifest.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const victim = list.find((f) => f.path === made.receipt!.path);
    const partFile = path.join(copy, info.parts.find((p: { part: number }) => p.part === victim.part).file);
    const zip = readFileSync(partFile);
    const at = zip.indexOf(Buffer.from(`files/${victim.path}`)) + `files/${victim.path}`.length + 5000;   // somewhere inside that file's stored bytes
    zip[at] ^= 0xff; writeFileSync(partFile, zip);                                                          // one flipped byte; the zip's size is unchanged
    const reader = await backup.folderReader(copy);
    try {
      const c = await backup.checkBackupFolder(reader, { manifest_sha256: info.manifest_sha256 });
      expect(c.ok).toBe(false); expect(c.problems).toEqual([`${victim.path}: contents do not match the checksum in the files manifest (the file is damaged or was changed).`]);
      const url = newDb(testDbName(`${name}_refused`)); const s2 = restore.connect(url);
      try {
        await expect(restore.restoreBackup(reader, { sql: s2, store: backup.localStore(path.join(work, "refused-storage")), auth: { mode: "local" }, ref: "x" }, { environment: "development" })).rejects.toThrow(/did not pass its own checks, so nothing was restored/);
        expect((await s2`select count(*)::int as n from items`)[0].n).toBe(0); expect(existsSync(path.join(work, "refused-storage"))).toBe(false);
      } finally { await s2.end({ timeout: 5 }); }
    } finally { reader.close(); }
    const cli = await run(process.execPath, ["tools/backup/pull.mjs", "--check", copy]);              // the zero-dependency tool says the same
    expect(cli.code).toBe(1); expect(cli.out).toMatch(new RegExp(`PROBLEM: ${victim.path.replace(/[.]/g, "\\.")}: contents do not match`)); expect(cli.out).toMatch(/FAIL: 1 problem/);
  }, 240_000);

  it("one changed row in a copy of the backup: caught, even when the edit keeps the zip valid", async () => {
    const copy = path.join(work, "copy-bad-row"); cpSync(latestFolder(), copy, { recursive: true });
    const info = JSON.parse(readFileSync(path.join(copy, "backup.json"), "utf8"));
    const dbFile = path.join(copy, info.parts[0].file);
    const { openZip, fileSource } = await import("../tools/backup/lib/zip.mjs");
    const z = openZip(fileSource(dbFile));
    const entries: Record<string, Uint8Array> = {};
    for (const e of z.entries) entries[e.name] = z.read(e.name);
    z.close();
    // someone edits one sale's price inside the backup: $34.00 becomes $3,400.00
    const lines = Buffer.from(entries["db/sales.ndjson"]).toString("utf8").split("\n");
    const i = lines.findIndex((l) => l.includes('"gross_cents": 3400,'));
    expect(i).toBeGreaterThanOrEqual(0);
    lines[i] = lines[i].replace('"gross_cents": 3400,', '"gross_cents": 340000,');
    entries["db/sales.ndjson"] = Buffer.from(lines.join("\n"));
    const rebuilt = zipSync(entries); writeFileSync(dbFile, rebuilt);
    writeFileSync(path.join(copy, "backup.json"), JSON.stringify({ ...info, parts: info.parts.map((p: { part: number; bytes: number }) => (p.part === 0 ? { ...p, bytes: rebuilt.length } : p)) }));
    const reader = await backup.folderReader(copy);
    try {
      const c = await backup.checkBackupFolder(reader, { manifest_sha256: info.manifest_sha256 });
      expect(c.ok).toBe(false); expect(c.problems).toEqual(["db/sales.ndjson: contents do not match the manifest checksum (the file is damaged or was changed)."]);
    } finally { reader.close(); }
    const cli = await run(process.execPath, ["tools/backup/pull.mjs", "--check", copy]);
    expect(cli.code).toBe(1); expect(cli.out).toMatch(/PROBLEM: db\/sales\.ndjson: contents do not match the manifest checksum/);
    // and a careful forger who also rewrites the manifest's checksum is caught by the checksum the server recorded for the manifest itself
    const m = JSON.parse(Buffer.from(entries["manifest.json"]).toString("utf8"));
    m.tables.find((x: { name: string }) => x.name === "sales").sha256 = sha(entries["db/sales.ndjson"]);
    entries["manifest.json"] = Buffer.from(JSON.stringify(m, null, 1));
    const forged = zipSync(entries); writeFileSync(dbFile, forged);
    writeFileSync(path.join(copy, "backup.json"), JSON.stringify({ ...info, parts: info.parts.map((p: { part: number; bytes: number }) => (p.part === 0 ? { ...p, bytes: forged.length } : p)) }));
    const r2 = await backup.folderReader(copy);
    try { expect((await backup.checkBackupFolder(r2, { manifest_sha256: info.manifest_sha256 })).problems).toEqual(["manifest.json does not match the checksum recorded for this backup."]); } finally { r2.close(); }
  }, 120_000);

  it("one damaged file and one changed row in the RESTORED environment: verify lists both, by name", async () => {
    const sql = restore.connect(targetUrl); const reader = await backup.folderReader(latestFolder());
    try {
      const store = backup.localStore(targetDir);
      expect((await restore.verifyEnvironment({ sql, store }, reader)).ok).toBe(true);               // clean to begin with
      const file = path.join(targetDir, made.bigPhoto!.path);
      const data = readFileSync(file); data[1_700_000] ^= 0x01; writeFileSync(file, data);           // a single bit, in the middle of a 3.4 MB photo
      const sale = (await sql`select s.id, i.item_code from sales s join items i on i.id = s.item_id where s.gross_cents = 3400 limit 1`)[0];
      await sql.begin(async (tx) => { await tx`set local session_replication_role = replica`; await tx`update sales set gross_cents = 3500 where id = ${sale.id}`; });   // quietly, no audit entry
      const report = await restore.verifyEnvironment({ sql, store }, reader);
      const text = restore.reportText(report, "Environment check");
      writeFileSync(path.join(os.tmpdir(), "rs-backup-corruption.txt"), text + "\n");
      expect(report.ok).toBe(false);
      expect(text).toContain(`${made.bigPhoto!.path}: the stored file's contents differ from the backup (3400000 bytes here, 3400000 in the backup)`);
      expect(text).toContain(`sales row ${sale.id}: gross_cents is 3500, backup has 3400`);
      expect(text).toMatch(new RegExp(`sale ${sale.id}: profit\\.gross_cents is 3500, backup has 3400; .*profit\\.profit_cents is \\d+, backup has \\d+`));   // the profit the app computes for that sale changed too
      expect(text).toMatch(/all time: grossSalesCents is \d+, backup has \d+/);                      // and so did the report totals
      const byName = Object.fromEntries(report.checks.map((c) => [c.name, c.ok]));
      expect(byName).toMatchObject({ "Every table has the same rows": false, "Every sale keeps its item, order, refunds and computed profit": false, "Report totals match the figures recorded at backup time": false,
        "Every stored file has exactly the bytes in the backup": false, "Every item keeps its photos, shelf, product, size, purchase and cost status": true, "Change history is complete": true, "Settings match": true });
      // put both back, and it passes again
      data[1_700_000] ^= 0x01; writeFileSync(file, data);
      await sql.begin(async (tx) => { await tx`set local session_replication_role = replica`; await tx`update sales set gross_cents = 3400 where id = ${sale.id}`; });
      expect((await restore.verifyEnvironment({ sql, store }, reader)).ok).toBe(true);
    } finally { reader.close(); await sql.end({ timeout: 5 }); }
  }, 240_000);
});

describe("the next backup", () => {
  it("knows every file's checksum from the first run, and says so if a stored file's bytes have changed since", async () => {
    const file = path.join(sourceDir, made.label!.path);
    const data = readFileSync(file); data[100] ^= 0x10; writeFileSync(file, data);                   // bit rot in the source's storage
    const r = await run(process.execPath, ["tools/backup/pull.mjs", "--url", base, "--token", token, "--dest", pulled, "--keep-daily", "1", "--keep-weekly", "0", "--keep-monthly", "0"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`WARNING: ${made.label!.path}: its contents changed since an earlier backup (stored files should never change)`);
    // retention: asked to keep one dated copy, the older one from this same day is removed
    expect(r.out).toMatch(/removed older copy/); expect(readdirSync(pulled).filter((f) => /^\d{4}-/.test(f)).length).toBe(1);
    const runRow = (await t.asService((tx) => tx`select problems from backup_runs where status = 'complete' order by started_at desc limit 1`))[0];
    expect(runRow.problems).toMatchObject({ files_changed_since_last_backup: 1 });
    data[100] ^= 0x10; writeFileSync(file, data);
    expect(statSync(file).size).toBe(data.length);
  }, 240_000);

  it("a revoked token stops working at once", async () => {
    await t.asUser(owner, (tx) => backup.revokeBackupToken(tx));
    expect((await fetch(`${base}/api/backup/runs`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    const r = await run(process.execPath, ["tools/backup/pull.mjs", "--url", base, "--token", token, "--dest", pulled]);
    expect(r.code).toBe(1); expect(r.out).toMatch(/BACKUP FAILED.*401.*token isn't valid/s);
    expect(readdirSync(pulled).filter((f) => /^\d{4}-/.test(f)).length).toBe(1);                     // a failed run never removes a good copy
  });
});

describe("retention", () => {
  it("keeps the newest copy of each of the last 7 days, 5 weeks and 12 months that have one", async () => {
    const { retention } = await import("../tools/backup/pull.mjs");
    const folders: string[] = [];
    for (let d = 0; d < 400; d++) { const day = new Date(Date.UTC(2026, 11, 15) - d * 86_400_000).toISOString().slice(0, 10); folders.push(`${day}_020000_aaaaaaaa`); if (d % 50 === 0) folders.push(`${day}_140000_bbbbbbbb`); }
    const plan = retention(folders, { daily: 7, weekly: 5, monthly: 12 });
    expect(plan.keep.length + plan.remove.length).toBe(folders.length);
    expect(plan.keep.slice(0, 7).map((f: string) => f.slice(0, 10))).toEqual(["2026-12-15", "2026-12-14", "2026-12-13", "2026-12-12", "2026-12-11", "2026-12-10", "2026-12-09"]);
    expect(plan.keep[0]).toBe("2026-12-15_140000_bbbbbbbb");                                        // the later of two on the same day
    expect(new Set(plan.keep.map((f: string) => f.slice(0, 7))).size).toBe(12);                      // one for each of twelve months
    expect(plan.keep.length).toBeLessThanOrEqual(7 + 5 + 12); expect(plan.keep.length).toBeGreaterThanOrEqual(20);
    expect(retention(["2026-12-15_020000_aaaaaaaa"], { daily: 0, weekly: 0, monthly: 0 }).keep.length).toBe(1);   // never removes the only copy
    writeFileSync(path.join(os.tmpdir(), "rs-backup-practice-timings.txt"), timings.join("\n") + "\n");
  });
});
