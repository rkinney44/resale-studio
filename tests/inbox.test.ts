// "Add from a file": recognising files, reading them (with and without AI), and saving entries through the app's
// existing write paths, against a real Postgres database under row level security.
// The AI provider is replaced by a small HTTP server inside this file (as in ai.test.ts): that proves the app's own
// handling of an answer, and nothing about the real provider. Reading real receipts with a real key stays "Built, not yet run".
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import { renderToStaticMarkup } from "react-dom/server";
import { strToU8, zipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { testDb, denied } from "./helpers";
import type { Tx } from "@/lib/db";

const who = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/auth", () => ({
  requireFin: async () => who.ctx, requireUser: async () => who.ctx, getCtx: async () => who.ctx,
  can: (c: { isAdmin: boolean; canFin: boolean }, area: string) => (area === "finance" ? c.isAdmin && c.canFin : true),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
// rendering a page that holds a client component outside a browser: only the router hook is replaced
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {}, push() {}, replace() {} }) }));

type Scripted = { status?: number; body?: unknown };
let server: http.Server; let script: Scripted[] = []; let seen: Record<string, unknown>[] = [];
const reply = (obj: unknown): Scripted => ({ status: 200, body: { id: "m", type: "message", role: "assistant", content: [{ type: "text", text: JSON.stringify(obj) }], stop_reason: "end_turn", usage: { input_tokens: 900, output_tokens: 200 } } });
const S = (value: unknown, confidence = "high") => ({ value, confidence });

let t: Awaited<ReturnType<typeof testDb>>;
let I: typeof import("@/server/inbox");
let core: typeof import("@/server/core");
let storage: typeof import("@/lib/storage");
let owner: string, partner: string, accountant: string;
const helpers: Record<string, string> = {};
const db = (u: string) => <T,>(fn: (tx: Tx) => Promise<T>): Promise<T> => t.asUser(u, fn);

function aiOn() { process.env.ANTHROPIC_API_KEY = "test-key-not-real"; process.env.AI_MODEL = "stand-in-model"; }
function aiOff() { delete process.env.ANTHROPIC_API_KEY; delete process.env.AI_MODEL; }

/** Put bytes in storage and register them as an inbox file, the way the upload action does. */
async function addFile(name: string, bytes: Uint8Array | string, user = owner) {
  const data = Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes);
  const ft = I.fileTypeOf(null, name)!;
  const path = I.inboxPath(ft.ext);
  await storage.putFile(path, data, ft.mime);
  const r = await t.asUser(user, (tx) => I.registerInboxFile(tx, { storagePath: path, filename: name, mime: ft.mime, bytes: data.byteLength, sha256: I.sha256Hex(data), fileType: ft.type, userId: user }));
  return { r, path, id: r.status === "created" ? r.id : null };
}
async function entriesOf(fileId: string) { return (await t.asUser(owner, (tx) => I.getInboxFile(tx, fileId)))!; }
const JPEG = (seed: string) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new TextEncoder().encode(seed)]);

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try { seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { seen.push({}); }
      const s = script.shift() ?? { status: 500, body: { type: "error", error: { type: "api_error", message: "unscripted" } } };
      res.writeHead(s.status ?? 200, { "content-type": "application/json" }); res.end(JSON.stringify(s.body ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t = await testDb("inbox");
  process.env.AI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.AI_RETRY_BASE_MS = "5"; process.env.AI_TIMEOUT_MS = "2000"; process.env.AI_MAX_ATTEMPTS = "1";
  aiOff();
  I = await import("@/server/inbox"); core = await import("@/server/core"); storage = await import("@/lib/storage");
  owner = await t.makeUser("owner"); partner = await t.makeUser("partner", { fin: true }); accountant = await t.makeUser("accountant");
  for (const r of ["inventory_assistant", "photographer", "fulfillment_assistant"] as const) helpers[r] = await t.makeUser(r);
});
afterAll(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); aiOff(); });
beforeEach(() => { script = []; seen = []; aiOff(); });

describe("what kind of file is it", () => {
  it("takes photos, PDFs, spreadsheets and text by name or type, and refuses anything else", () => {
    expect(I.fileTypeOf("image/heic", "IMG_1.HEIC")).toMatchObject({ type: "photo", mime: "image/heic" });
    expect(I.fileTypeOf("", "statement.pdf")).toMatchObject({ type: "pdf" });
    expect(I.fileTypeOf("application/vnd.ms-excel", "bank.csv")).toMatchObject({ type: "csv" });
    expect(I.fileTypeOf("", "Report.xlsx")).toMatchObject({ type: "xlsx" });
    expect(I.fileTypeOf("", "old.xls")).toMatchObject({ type: "xls" });
    expect(I.fileTypeOf("text/plain", "email.txt")).toMatchObject({ type: "txt" });
    expect(I.fileTypeOf("application/zip", "x.zip")).toBeNull();
    expect(I.inboxPath("jpg")).toMatch(/^documents\/\d{4}\/[0-9a-f-]{36}\.jpg$/); // documents/ is served to people cleared for money only
  });

  it("recognises each spreadsheet by its column names", async () => {
    const { FINANCIAL_REPORT_COLUMNS } = await import("@/server/whatnot");
    expect(I.sniffSpreadsheet([...FINANCIAL_REPORT_COLUMNS])).toBe("whatnot_report");
    expect(I.sniffSpreadsheet(["Posting Date", "Description", "Amount", "Type", "Balance"])).toBe("bank_lines");
    expect(I.sniffSpreadsheet(["Transaction Date", "Post Date", "Description", "Category", "Debit", "Credit"])).toBe("bank_lines");
    expect(I.sniffSpreadsheet(["Item number", "Date sold", "Sale price", "Where sold"])).toBe("sales");
    expect(I.sniffSpreadsheet(["Supplier", "Date", "Merchandise", "Shipping", "Tax"])).toBe("purchases");
    expect(I.sniffSpreadsheet(["Name", "Brand", "Size", "Condition"])).toBe("inventory");
    expect(I.sniffSpreadsheet(["Foo", "Bar", "Baz"])).toBeNull();
    expect(I.sniffSpreadsheet(["Only one"])).toBeNull();
  });

  it("turns the first sheet of an Excel workbook into CSV, dates included, and refuses the old .xls format plainly", async () => {
    const { xlsxToCsv, isOldExcel } = await import("@/server/sheets");
    const xlsx = zipSync({
      "xl/workbook.xml": strToU8(`<workbook><sheets><sheet name="Statement" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`),
      "xl/sharedStrings.xml": strToU8(`<sst><si><t>Date</t></si><si><t>Description</t></si><si><t>Amount</t></si><si><t>Coffee, &amp; cake</t></si></sst>`),
      "xl/styles.xml": strToU8(`<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`),
      "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
        <row r="2"><c r="A2" s="1"><v>46000</v></c><c r="B2" t="s"><v>3</v></c><c r="C2"><v>-12.5</v></c></row><row r="3"><c r="A3" s="1"><v>46001</v></c><c r="C3"><v>40</v></c></row></sheetData></worksheet>`),
      "xl/worksheets/sheet2.xml": strToU8(`<worksheet><sheetData/></worksheet>`),
    });
    const out = xlsxToCsv(xlsx);
    expect(out).toMatchObject({ sheet: "Statement", rows: 2, sheets: 2 });
    expect(out.csv).toBe(`Date,Description,Amount\r\n2025-12-09,"Coffee, & cake",-12.5\r\n2025-12-10,,40\r\n`);
    expect(isOldExcel(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0]))).toBe(true);
    expect(() => xlsxToCsv(new Uint8Array([1, 2, 3, 4]))).toThrow(/doesn't look like an Excel workbook/);

    // through the inbox: the workbook is read as a bank statement and a CSV copy is kept beside the original
    const f = await addFile("statement.xlsx", xlsx);
    await I.processInboxFile(db(owner), f.id!, { userId: owner });
    const got = await entriesOf(f.id!);
    expect(got.file).toMatchObject({ status: "needs_review", detected: "bank_lines" });
    expect(got.file.note).toMatch(/2 sheets\. Only the first one \("Statement"\)/);
    expect(got.file.csv_path).toMatch(/\.sheet\.csv$/);
    expect(new TextDecoder().decode(await storage.getFile(got.file.csv_path!))).toContain("2025-12-09");
    expect(got.entries).toMatchObject([{ kind: "bank_lines", data: { route: "bank_lines" }, source: "sniff" }]);
    expect(I.handoffPath(got.file)).toBe(got.file.csv_path);

    const old = await addFile("old.xls", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 9, 9]));
    await I.processInboxFile(db(owner), old.id!, { userId: owner });
    expect((await entriesOf(old.id!)).file).toMatchObject({ status: "failed", error: expect.stringMatching(/older Excel format/) });
  });
});

describe("without an AI key", () => {
  it("a photo lands for review with a 'What is this?' entry and nothing guessed", async () => {
    const f = await addFile("receipt.jpg", JPEG("no ai"));
    expect(f.r.status).toBe("created");
    expect((await I.processInboxFile(db(owner), f.id!, { userId: owner })).status).toBe("needs_review");
    const got = await entriesOf(f.id!);
    expect(got.file).toMatchObject({ status: "needs_review", ai_state: "not_configured" });
    expect(got.entries).toMatchObject([{ kind: "unknown", source: "manual", status: "proposed", data: {} }]);
    expect(seen).toHaveLength(0); // nothing was sent anywhere
  });
  it("each CSV route is recognised; an unknown spreadsheet asks her to choose", async () => {
    const bank = await addFile("chase.csv", "Posting Date,Description,Amount\n12/01/2026,USPS,-9.65\n");
    const wn = await addFile("whatnot.csv", "transaction_completed_at_utc,order_id,transaction_type,original_item_price,commission_fee,processing_fee,ledger_transaction_id\n2026-12-01,1,ORDER_EARNINGS,10,1,0.5,a\n");
    const sales = await addFile("sold.csv", "Item number,Date sold,Price\nITM-000001,2026-12-01,20\n");
    const odd = await addFile("odd.csv", "Foo,Bar\n1,2\n");
    for (const f of [bank, wn, sales, odd]) await I.processInboxFile(db(owner), f.id!, { userId: owner });
    expect((await entriesOf(bank.id!)).entries[0]).toMatchObject({ kind: "bank_lines", data: { route: "bank_lines" } });
    expect((await entriesOf(wn.id!)).entries[0]).toMatchObject({ kind: "whatnot_report", data: { route: "whatnot_report" } });
    expect((await entriesOf(sales.id!)).entries[0]).toMatchObject({ kind: "csv_import", data: { route: "sales" } });
    const o = await entriesOf(odd.id!);
    expect(o.file).toMatchObject({ ai_state: "not_configured", note: expect.stringMatching(/Choose what it is/) });
    expect(o.entries[0]).toMatchObject({ kind: "unknown", data: { route: null } });
    // a spreadsheet entry can't be "saved" directly: it goes through the importer's own preview
    await expect(t.asUser(owner, (tx) => I.saveEntry(tx, (o.entries[0]).id, { kind: "bank_lines", data: {} }, owner))).rejects.toThrow(/import screen/);
  });
});

describe("with AI (stand-in provider)", () => {
  it("reads a document with two transactions; fields it couldn't read stay null; usage is recorded", async () => {
    aiOn();
    script = [reply({
      doc_type: S("purchase_receipt"),
      transactions: [
        { kind: "purchase", date: S("2026-12-02"), counterparty: S("Goodwill"), total_cents: S(4329), merchandise_cents: S(null, "low"), shipping_cents: S(null, "low"), tax_cents: S(330, "medium"),
          fees_cents: S(null, "low"), discount_cents: S(null, "low"), order_number: S(null, "low"), item_number: S(null, "low"), item_title: S(null, "low"), payment_method: S("Visa"), direction: S(null, "low"),
          fees_printed: false, lines: [{ description: "Dress", quantity: 2, unit_price_cents: 1999, confidence: "high" }] },
        { kind: "expense", date: S("2026-12-02"), counterparty: S("Goodwill"), total_cents: S(599, "low"), merchandise_cents: S(null, "low"), shipping_cents: S(null, "low"), tax_cents: S(null, "low"),
          fees_cents: S(null, "low"), discount_cents: S(null, "low"), order_number: S(null, "low"), item_number: S(null, "low"), item_title: S(null, "low"), payment_method: S(null, "low"), direction: S(null, "low"), lines: [] },
      ],
      unreadable: "The bottom line is cut off",
    })];
    const f = await addFile("goodwill.jpg", JPEG("two transactions"));
    await I.processInboxFile(db(owner), f.id!, { userId: owner });
    const got = await entriesOf(f.id!);
    expect(got.file).toMatchObject({ status: "needs_review", ai_state: "read", detected: "purchase_receipt" });
    expect(got.file.note).toMatch(/The AI said: The bottom line is cut off/);
    expect(got.entries).toHaveLength(2);
    expect(got.entries[0]).toMatchObject({ kind: "purchase", source: "ai", data: { counterparty: "Goodwill", total_cents: 4329, merchandise_cents: null, shipping_cents: null, tax_cents: 330, fees_printed: false }, confidence: { total_cents: "high", tax_cents: "medium" } });
    expect(got.entries[0].confidence.merchandise_cents).toBeUndefined(); // no confidence badge for a value it didn't give
    expect(got.entries[1]).toMatchObject({ kind: "expense", data: { total_cents: 599 } });
    const sent = seen[0] as { messages: { content: { type: string; source?: { media_type: string } }[] }[] };
    expect(sent.messages[0].content[0]).toMatchObject({ type: "image", source: { media_type: "image/jpeg" } });
    const use = await t.asService((tx) => tx`select kind, ok from ai_usage order by created_at desc limit 1`);
    expect(use[0]).toMatchObject({ kind: "document", ok: true });
  });

  it("sends at most 100 PDF pages and says which were skipped", async () => {
    aiOn();
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 103; i++) pdf.addPage([200, 200]);
    script = [reply({ doc_type: S("sales_report"), transactions: [] })];
    const f = await addFile("report.pdf", await pdf.save());
    await I.processInboxFile(db(owner), f.id!, { userId: owner });
    const got = await entriesOf(f.id!);
    expect(got.file.note).toMatch(/103 pages\. Only the first 100 were read; pages 101 to 103 were skipped/);
    expect(got.file.note).toMatch(/didn't find any amounts/);
    expect(got.entries).toMatchObject([{ kind: "unknown" }]);
    const sent = seen[0] as { messages: { content: { type: string; source: { data: string } }[] }[] };
    const doc = sent.messages[0].content[0];
    expect(doc.type).toBe("document");
    expect((await PDFDocument.load(Buffer.from(doc.source.data, "base64"))).getPageCount()).toBe(100);
  });

  it("asks the AI about an unknown spreadsheet using only the header and a few rows", async () => {
    aiOn();
    const rows = Array.from({ length: 50 }, (_, i) => `2026-11-${String((i % 28) + 1).padStart(2, "0")},Thing ${i},secret-row-${i}`).join("\n");
    script = [reply({ route: S("purchases", "medium"), reason: "Looks like things bought" })];
    const f = await addFile("mystery.csv", `When,What,Code\n${rows}\n`);
    await I.processInboxFile(db(owner), f.id!, { userId: owner });
    const got = await entriesOf(f.id!);
    expect(got.entries[0]).toMatchObject({ kind: "csv_import", source: "ai", data: { route: "purchases", route_reason: "Looks like things bought" }, confidence: { route: "medium" } });
    const text = JSON.stringify(seen[0]);
    expect(text).toContain("secret-row-4"); expect(text).not.toContain("secret-row-5"); // header plus five sample rows, never the whole file
  });

  it("a failed AI answer still leaves the file ready to fill in by hand", async () => {
    aiOn();
    script = [{ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "bad" } } }];
    const f = await addFile("blurry.jpg", JPEG("ai fails"));
    await I.processInboxFile(db(owner), f.id!, { userId: owner });
    const got = await entriesOf(f.id!);
    expect(got.file).toMatchObject({ status: "needs_review", ai_state: "failed" });
    expect(got.entries).toMatchObject([{ kind: "unknown", source: "manual" }]);
  });
});

describe("saving entries into the books", () => {
  async function fileWithEntry(name: string) {
    const f = await addFile(name, JPEG(name + Math.random()));
    await I.processInboxFile(db(owner), f.id!, { userId: owner });
    const got = await entriesOf(f.id!);
    return { fileId: f.id!, entryId: got.entries[0].id, path: f.path };
  }
  const save = (u: string, entryId: string, kind: string, data: Record<string, unknown>, decision: unknown = null) =>
    t.asUser(u, (tx) => I.saveEntry(tx, entryId, { kind: kind as never, data }, u, decision as never));

  it("purchase: created through the receipt path with the file attached; the file is then done", async () => {
    const e = await fileWithEntry("haul.jpg");
    const r = await save(owner, e.entryId, "purchase", { counterparty: "Thrift Town", date: "2026-12-03", total_cents: 5000, tax_cents: 400, cost_basis: "verified", lines: [{ description: "Tops", quantity: 4, unit_price_cents: null }] });
    expect(r).toMatchObject({ status: "saved", entity: "purchase_lots" });
    const lot = (await t.asUser(owner, (tx) => tx`select l.merchandise_cents, l.tax_cents, l.total_landed_cents, l.cost_basis, l.qty_purchased, d.storage_path, d.extract_status from purchase_lots l join documents d on d.lot_id = l.id where l.id = ${(r as { id: string }).id}`))[0];
    expect(lot).toMatchObject({ merchandise_cents: 4600, tax_cents: 400, total_landed_cents: 5000, cost_basis: "verified", qty_purchased: 4, storage_path: e.path, extract_status: "verified" });
    expect((await entriesOf(e.fileId)).file.status).toBe("done");
  });

  it("purchase with unknown cost stays unknown (NULL), never zero", async () => {
    const e = await fileWithEntry("unknown-cost.jpg");
    const r = await save(owner, e.entryId, "purchase", { counterparty: "Estate sale", date: "2026-12-04", total_cents: 0, merchandise_cents: 0, cost_basis: "unknown" });
    const lot = (await t.asUser(owner, (tx) => tx`select merchandise_cents, total_landed_cents, cost_basis from purchase_lots where id = ${(r as { id: string }).id}`))[0];
    expect(lot).toEqual({ merchandise_cents: null, total_landed_cents: null, cost_basis: "unknown" });
  });

  it("expense, payout, owner money and sales tax payment each write their own record; an expense keeps the file", async () => {
    const ch = (await t.asService((tx) => tx`select id from channels order by sort limit 1`))[0].id as string;
    const ex = await fileWithEntry("supplies.jpg");
    const r1 = await save(owner, ex.entryId, "expense", { counterparty: "Uline", date: "2026-12-05", total_cents: 2599, category: "shipping_supplies" });
    const exp = (await t.asUser(owner, (tx) => tx`select e.amount_cents, e.category, e.vendor, d.storage_path from expenses e join documents d on d.id = e.document_id where e.id = ${(r1 as { id: string }).id}`))[0];
    expect(exp).toMatchObject({ amount_cents: 2599, category: "shipping_supplies", vendor: "Uline", storage_path: ex.path });
    await expect(save(owner, (await fileWithEntry("nocat.jpg")).entryId, "expense", { date: "2026-12-05", total_cents: 100 })).rejects.toThrow(/what kind of expense/i);

    const po = await fileWithEntry("payout.jpg");
    const r2 = await save(owner, po.entryId, "payout", { date: "2026-12-06", total_cents: 12000, channel_id: ch, order_number: "PO-1" });
    expect((await t.asUser(owner, (tx) => tx`select amount_cents, channel_id, external_ref from payouts where id = ${(r2 as { id: string }).id}`))[0]).toMatchObject({ amount_cents: 12000, channel_id: ch, external_ref: "PO-1" });

    const ow = await fileWithEntry("owner.jpg");
    await expect(save(owner, ow.entryId, "owner_money", { date: "2026-12-06", total_cents: 5000 })).rejects.toThrow(/put money in or took money out/);
    const r3 = await save(owner, ow.entryId, "owner_money", { date: "2026-12-06", total_cents: 5000, direction: "in" });
    expect((await t.asUser(owner, (tx) => tx`select kind, amount_cents from owner_equity where id = ${(r3 as { id: string }).id}`))[0]).toEqual({ kind: "contribution", amount_cents: 5000 });

    const tax = await fileWithEntry("tax.jpg");
    const r4 = await save(owner, tax.entryId, "tax_payment", { date: "2026-12-07", total_cents: 3141, period_note: "October and November" });
    expect((await t.asUser(owner, (tx) => tx`select amount_cents, period_note from sales_tax_remittances where id = ${(r4 as { id: string }).id}`))[0]).toEqual({ amount_cents: 3141, period_note: "October and November" });
  });

  it("sale: one matching unit is bound; several identical ones stay unbound; none raises 'This sale needs its item'", async () => {
    const items = await t.asUser(owner, async (tx) => {
      const p1 = (await tx`insert into products(name, brand) values ('Silk Slip Dress', 'Reformation') returning id`)[0].id as string;
      const p2 = (await tx`insert into products(name) values ('Plain White Tee') returning id`)[0].id as string;
      const one = await core.createItems(tx, { count: 1, productId: p1 });
      const many = await core.createItems(tx, { count: 3, productId: p2 });
      return { one: one[0], p2, many };
    });
    const a = await fileWithEntry("sale-one.jpg");
    const r1 = await save(owner, a.entryId, "sale", { item_title: "Reformation Silk Slip Dress", merchandise_cents: 8800, date: "2026-12-08", order_number: "W-1", fees_cents: 880, fees_printed: true });
    const s1 = (await t.asUser(owner, (tx) => tx`select item_id, gross_cents, marketplace_fee_cents, processing_fee_cents, fees_estimated, sales_tax_cents from sales where id = ${(r1 as { id: string }).id}`))[0];
    expect(s1).toMatchObject({ item_id: items.one.id, gross_cents: 8800, marketplace_fee_cents: 880, processing_fee_cents: 0, fees_estimated: false, sales_tax_cents: null });
    expect((await t.asUser(owner, (tx) => tx`select status from items where id = ${items.one.id}`))[0].status).toBe("sold");

    const b = await fileWithEntry("sale-many.jpg");
    const r2 = await save(owner, b.entryId, "sale", { item_title: "plain white tee", merchandise_cents: 1500, date: "2026-12-08" });
    const s2 = (await t.asUser(owner, (tx) => tx`select item_id, product_id, fees_estimated from sales where id = ${(r2 as { id: string }).id}`))[0];
    expect(s2).toMatchObject({ item_id: null, product_id: items.p2, fees_estimated: true }); // the unit is scanned at picking
    expect((r2 as { label: string }).label).toMatch(/scan it at packing/);

    const by = await fileWithEntry("sale-by-number.jpg");
    const r3 = await save(owner, by.entryId, "sale", { item_number: items.many[0].item_code, merchandise_cents: 1600, date: "2026-12-08" });
    expect((await t.asUser(owner, (tx) => tx`select item_id from sales where id = ${(r3 as { id: string }).id}`))[0].item_id).toBe(items.many[0].id);

    const c = await fileWithEntry("sale-none.jpg");
    const salesBefore = (await t.asUser(owner, (tx) => tx`select count(*)::int as n from sales`))[0].n;
    const r4 = await save(owner, c.entryId, "sale", { item_title: "Unicorn Jacket", merchandise_cents: 4000, date: "2026-12-08", order_number: "W-9" });
    expect(r4).toMatchObject({ status: "saved", entity: "finance_exceptions", href: "/money/exceptions?source=inbox" });
    const ex = (await t.asUser(owner, (tx) => tx`select source, kind, summary, amount_cents, status from finance_exceptions where id = ${(r4 as { id: string }).id}`))[0];
    expect(ex).toMatchObject({ source: "inbox", kind: "sale_needs_item", amount_cents: 4000, status: "open" });
    expect(ex.summary).toMatch(/^This sale needs its item: Unicorn Jacket/);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from sales`))[0].n).toBe(salesBefore); // no sale was invented
  });

  it("refund: found by order number is recorded with no restock; not found goes to Needs Review", async () => {
    const sale = await t.asUser(owner, async (tx) => {
      const it = (await core.createItems(tx, { count: 1, quickName: "Denim jacket" }))[0];
      return core.recordSale(tx, { itemId: it.id, grossCents: 3000, order: { externalOrderId: "R-100" }, userId: owner });
    });
    const a = await fileWithEntry("refund.jpg");
    const r = await save(owner, a.entryId, "refund", { order_number: "R-100", total_cents: 1000, date: "2026-12-09" });
    expect(r).toMatchObject({ status: "saved", entity: "refunds", href: `/sales/${sale.saleId}` });
    expect((await t.asUser(owner, (tx) => tx`select amount_cents, item_returned, restocked from refunds where id = ${(r as { id: string }).id}`))[0]).toEqual({ amount_cents: 1000, item_returned: false, restocked: false });
    const b = await fileWithEntry("refund-none.jpg");
    const r2 = await save(owner, b.entryId, "refund", { order_number: "NOPE-1", total_cents: 777, date: "2026-12-09" });
    expect(r2).toMatchObject({ entity: "finance_exceptions" });
    expect((await t.asUser(owner, (tx) => tx`select kind from finance_exceptions where id = ${(r2 as { id: string }).id}`))[0].kind).toBe("refund_needs_sale");
  });

  it("probable duplicate: warns first, then 'Save anyway' adds a second, 'It's the same one' links the file instead", async () => {
    const data = { counterparty: "Plato's Closet", date: "2026-12-10", total_cents: 2500, cost_basis: "verified" };
    const first = await fileWithEntry("dup-1.jpg");
    const made = await save(owner, first.entryId, "purchase", data) as { id: string };
    const count = async () => (await t.asUser(owner, (tx) => tx`select count(*)::int as n from purchase_lots`))[0].n as number;

    const second = await fileWithEntry("dup-2.jpg");
    const before = await count();
    const warn = await save(owner, second.entryId, "purchase", data);
    expect(warn).toMatchObject({ status: "probable_duplicate", matches: [{ id: made.id, href: `/purchases/${made.id}` }] });
    expect(await count()).toBe(before);
    const same = await save(owner, second.entryId, "purchase", data, { sameAs: made.id });
    expect(same).toMatchObject({ status: "saved", id: made.id });
    expect(await count()).toBe(before);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from documents where lot_id = ${made.id}`))[0].n).toBe(2); // both files now sit on the one purchase
    expect((await t.asUser(owner, (tx) => tx`select same_as_existing from inbox_entries where id = ${second.entryId}`))[0].same_as_existing).toBe(true);

    const third = await fileWithEntry("dup-3.jpg");
    expect(await save(owner, third.entryId, "purchase", data)).toMatchObject({ status: "probable_duplicate" });
    expect(await save(owner, third.entryId, "purchase", data, "new")).toMatchObject({ status: "saved" });
    expect(await count()).toBe(before + 1);

    // the same for expenses
    const e1 = await fileWithEntry("dupx-1.jpg"); const e2 = await fileWithEntry("dupx-2.jpg");
    const x = { counterparty: "Canva", date: "2026-12-10", total_cents: 1299, category: "software" };
    const kept = await save(owner, e1.entryId, "expense", x) as { id: string };
    expect(await save(owner, e2.entryId, "expense", x)).toMatchObject({ status: "probable_duplicate", matches: [{ id: kept.id }] });
    expect(await save(owner, e2.entryId, "expense", x, { sameAs: kept.id })).toMatchObject({ status: "saved", id: kept.id });
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from expenses where vendor = 'Canva'`))[0].n).toBe(1);
  });

  it("a double tap or a replayed request saves once", async () => {
    const e = await fileWithEntry("double.jpg");
    const data = { counterparty: "Double Tap Co", date: "2026-12-11", total_cents: 4242, category: "packaging" };
    const [a, b] = await Promise.all([save(owner, e.entryId, "expense", data), save(owner, e.entryId, "expense", data)]);
    expect(a).toMatchObject({ status: "saved" }); expect(b).toMatchObject({ status: "saved", id: (a as { id: string }).id });
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from expenses where vendor = 'Double Tap Co'`))[0].n).toBe(1);
    // through the form action with an idempotency key, as the screen and the waiting-work queue send it
    who.ctx = { userId: owner, profile: { role: "owner", display_name: "o" }, canFin: true, isAdmin: true, db: db(owner) };
    const A = await import("@/app/(app)/inbox/actions");
    const e2 = await fileWithEntry("double-2.jpg");
    const fd = () => { const f = new FormData(); for (const [k, v] of Object.entries({ kind: "expense", counterparty: "Replay Co", date: "2026-12-11", total: "10.00", category: "packaging", idem: "replay-key-123456" })) f.set(k, v); return f; };
    const r1 = await A.saveEntryAction(e2.fileId, e2.entryId, fd()); const r2 = await A.saveEntryAction(e2.fileId, e2.entryId, fd());
    expect(r1).toMatchObject({ ok: true, data: { status: "saved" } }); expect(r2).toEqual(r1);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from expenses where vendor = 'Replay Co'`))[0].n).toBe(1);
  });

  it("'Not this' and 'Set aside' write nothing to the books", async () => {
    const e = await fileWithEntry("not-this.jpg");
    await t.asUser(owner, (tx) => I.rejectEntry(tx, e.entryId, owner));
    await expect(save(owner, e.entryId, "expense", { date: "2026-12-11", total_cents: 1, category: "other" })).rejects.toThrow(/Not this/);
    const f = await fileWithEntry("aside.jpg");
    await t.asUser(owner, (tx) => I.setAsideFile(tx, f.fileId, owner));
    await expect(save(owner, f.entryId, "expense", { date: "2026-12-11", total_cents: 1, category: "other" })).rejects.toThrow(/set aside/);
    expect((await t.asUser(owner, (tx) => I.inboxCounts(tx))).set_aside).toBeGreaterThan(0);
    await t.asUser(owner, (tx) => I.bringBackFile(tx, f.fileId));
    expect((await entriesOf(f.fileId)).file.status).toBe("needs_review");
  });

  it("a spreadsheet handed to an importer is marked done with a link to the import", async () => {
    const f = await addFile("bank2.csv", "Date,Description,Amount\n2026-12-01,Coffee,-4.00\n");
    await I.processInboxFile(db(owner), f.id!, { userId: owner });
    const entry = (await entriesOf(f.id!)).entries[0];
    const A = await import("@/server/accounting");
    const text = new TextDecoder().decode(await storage.getFile(f.path));
    const imp = await t.asUser(owner, (tx) => A.importBankCsv(tx, { text, mapping: { date: "Date", description: "Description", amount: "Amount" }, account: "Checking", userId: owner }));
    const r = await t.asUser(owner, (tx) => I.completeHandoff(tx, entry.id, { route: "bank_lines", batchId: imp.batchId }, owner));
    expect(r).toMatchObject({ status: "saved", entity: "import_batches", href: "/money/bank", label: expect.stringMatching(/1 line brought in/) });
    expect((await entriesOf(f.id!)).file.status).toBe("done");
  });
});

describe("the same file twice", () => {
  it("an identical file creates nothing and says where the first one went", async () => {
    const one = await addFile("same.jpg", JPEG("identical bytes"));
    const two = await addFile("same-again.jpg", JPEG("identical bytes"));
    expect(two.r).toEqual({ status: "already", already: { href: `/inbox/${one.id}`, label: "Add from a file (same.jpg)" } });
    // a file that is already a receipt somewhere else
    const pur = await import("@/server/purchases");
    const sha = I.sha256Hex(JPEG("old receipt"));
    const doc = await t.asUser(owner, (tx) => pur.registerDocument(tx, { storagePath: "documents/2025/old.jpg", sha256: sha, aiConfigured: false, userId: owner }));
    expect((await addFile("old.jpg", JPEG("old receipt"))).r).toEqual({ status: "already", already: { href: `/purchases/receipts/${doc.id}`, label: "your receipts" } });
    // a CSV already imported on the bank page (the importer records the hash of the text)
    const csv = "Date,Description,Amount\n2026-10-01,Tea,-2.00\n";
    const A = await import("@/server/accounting");
    await t.asUser(owner, (tx) => A.importBankCsv(tx, { text: csv, mapping: { date: "Date", description: "Description", amount: "Amount" }, userId: owner }));
    expect(await t.asUser(owner, (tx) => I.findAlreadyAdded(tx, "not-this-sha", I.sha256Hex(csv)))).toEqual({ href: "/money/bank", label: "a bank import" });
  });

  it("the upload action refuses an identical second copy, and a replay with the same key returns the first answer", async () => {
    who.ctx = { userId: owner, profile: { role: "owner", display_name: "o" }, canFin: true, isAdmin: true, db: db(owner) };
    const A = await import("@/app/(app)/inbox/actions");
    const form = (name: string, bytes: Uint8Array, idem?: string) => { const fd = new FormData(); fd.set("file", new File([bytes as BlobPart], name, { type: name.endsWith(".zip") ? "application/zip" : "image/jpeg" })); if (idem) fd.set("idem", idem); return fd; };
    const first = await A.uploadInboxAction(form("u.jpg", JPEG("upload action"), "key-aaaaaaaa"));
    expect(first).toMatchObject({ ok: true, status: "created", reading: "needs_review" });
    expect(await A.uploadInboxAction(form("u.jpg", JPEG("upload action"), "key-aaaaaaaa"))).toMatchObject({ ok: true, status: "created", id: (first as { id: string }).id });
    expect(await A.uploadInboxAction(form("u2.jpg", JPEG("upload action"), "key-bbbbbbbb"))).toMatchObject({ ok: true, status: "already", href: `/inbox/${(first as { id: string }).id}` });
    expect(await A.uploadInboxAction(form("x.zip", new Uint8Array([1, 2]), "key-cccccccc"))).toMatchObject({ ok: false, retry: false, error: expect.stringMatching(/can't be added/) });
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from inbox_files where filename in ('u.jpg','u2.jpg')`))[0].n).toBe(1);
    // the screens render (on the server, not in a browser)
    const html = async (node: unknown) => renderToStaticMarkup((await node) as never);
    const list = await html((await import("@/app/(app)/inbox/page")).default({ searchParams: Promise.resolve({}) }));
    for (const s of ["Add from a file", "Needs a look", "Couldn&#x27;t read", "Choose files or take a photo"]) expect(list, s).toContain(s);
    const review = await html((await import("@/app/(app)/inbox/[id]/page")).default({ params: Promise.resolve({ id: (first as { id: string }).id }) }));
    for (const s of ["Check this file", "What is this?", "Looks right, save", "Not this", "Set aside the whole file", "AI help isn&#x27;t set up"]) expect(review, s).toContain(s);
    // helpers without money access can't add files at all
    who.ctx = { userId: helpers.inventory_assistant, profile: { role: "inventory_assistant", display_name: "h" }, canFin: false, isAdmin: false, db: db(helpers.inventory_assistant) };
    expect(await A.uploadInboxAction(form("h.jpg", JPEG("helper")))).toMatchObject({ ok: false, retry: false });
  });
});

describe("who can see it", () => {
  it("inventory assistants, photographers and fulfillment assistants can't read or write inbox tables", async () => {
    const f = await addFile("private.jpg", JPEG("private"));
    await I.processInboxFile(db(owner), f.id!, { userId: owner });
    for (const [role, u] of Object.entries(helpers)) {
      expect(await denied(t.asUser(u, (tx) => tx`select * from inbox_files`)), role).toBe(true);
      expect(await denied(t.asUser(u, (tx) => tx`select * from inbox_entries`)), role).toBe(true);
      expect(await t.asUser(u, (tx) => I.getInboxFile(tx, f.id!)), role).toBeNull();
      await expect(t.asUser(u, (tx) => tx`insert into inbox_files (storage_path, sha256, file_type) values ('documents/x.jpg', ${"x" + role}, 'photo')`), role).rejects.toThrow();
      expect((await t.asUser(u, (tx) => tx`update inbox_entries set status = 'rejected' returning id`)).length, role).toBe(0);
    }
    // an accountant can look but not change anything; a partner cleared for money can do both
    expect((await t.asUser(accountant, (tx) => tx`select id from inbox_files where id = ${f.id}`)).length).toBe(1);
    await expect(t.asUser(accountant, (tx) => tx`insert into inbox_files (storage_path, sha256, file_type) values ('documents/y.jpg', 'acct', 'photo')`)).rejects.toThrow();
    expect((await t.asUser(partner, (tx) => tx`select id from inbox_files where id = ${f.id}`)).length).toBe(1);
    // changes are in the audit trail like the rest of the ledger
    const audited = await t.asService((tx) => tx`select distinct entity from audit_log where entity in ('inbox_files','inbox_entries')`);
    expect(audited.map((r) => r.entity).sort()).toEqual(["inbox_entries", "inbox_files"]);
    // the file itself lives under documents/, which the file route serves only to people cleared for money
    expect(f.path.startsWith("documents/")).toBe(true);
    // and the storage cleanup job knows these files are in use
    const { cleanupOrphanUploads } = await import("@/lib/uploads");
    const rep = await cleanupOrphanUploads(t.asService, { dryRun: true, unreferencedMinAgeDays: 0 });
    expect(rep.unreferenced).not.toContain(f.path);
  });
});
