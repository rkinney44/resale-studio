// "Add from a file": one front door for any money file. She drops in a receipt photo, a PDF invoice, a bank statement,
// a Whatnot report or any spreadsheet; the app works out what it is and proposes bookkeeping entries; nothing reaches the
// books until she saves an entry, and every save goes through the app's existing write paths (createPurchase via
// verifyReceipt, createExpense, createPayout, createOwnerEntry, createTaxRemittance, core.recordSale, core.recordRefund,
// core.raiseException). Spreadsheets are handed to the existing importers' own preview screens.
// Plain functions taking a transaction that runs as the signed-in user (row level security applies). No Next.js imports.
import { createHash, randomUUID } from "crypto";
import { PDFDocument } from "pdf-lib";
import type { Tx } from "@/lib/db";
import { getFile, putFile } from "@/lib/storage";
import { fmtCents } from "@/lib/money";
import { fmtDate } from "@/lib/time";
import { UserError, raiseException, recordRefund, recordSale } from "@/server/core";
import * as P from "@/server/purchases";
import * as A from "@/server/accounting";
import { autoMap, parseCsv as parseImportCsv, type ImportKind } from "@/server/imports";
import { detectSalesMapping } from "@/server/whatnot";
import { aiConfigured, guessSpreadsheet, readDocument, type Confidence, type DocType, type DocumentExtract, type DocumentTxn } from "@/server/ai";
import { serverDisplayCopy } from "@/server/photos";
import { isOldExcel, xlsxToCsv } from "@/server/sheets";

// ---------- kinds ----------

export const RECORD_KINDS = ["purchase", "expense", "sale", "refund", "payout", "owner_money", "tax_payment"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];
export const ROUTE_KINDS = ["bank_lines", "whatnot_report", "csv_import"] as const;
export type RouteKind = (typeof ROUTE_KINDS)[number];
export type EntryKind = RecordKind | RouteKind | "unknown";
export const ENTRY_KINDS: readonly EntryKind[] = [...RECORD_KINDS, ...ROUTE_KINDS, "unknown"];

export const KIND_LABELS: Record<EntryKind, string> = {
  purchase: "A purchase of stock (a haul)", expense: "A business expense", sale: "A sale", refund: "A refund to a buyer",
  payout: "A payout from a marketplace", owner_money: "My own money in or out", tax_payment: "A sales tax payment",
  bank_lines: "A bank or card statement", whatnot_report: "A Whatnot sales report", csv_import: "A spreadsheet to import", unknown: "Not sure yet",
};
/** Where a spreadsheet goes. The three importer kinds are the existing CSV import kinds. */
export type SheetRoute = "whatnot_report" | "bank_lines" | ImportKind;
export const SHEET_ROUTE_LABELS: Record<SheetRoute, string> = {
  whatnot_report: "A Whatnot sales report", bank_lines: "A bank or card statement",
  inventory: "A list of my items (inventory)", purchases: "A list of purchases", sales: "A list of sales",
};
export const routeEntryKind = (r: SheetRoute): RouteKind => (r === "whatnot_report" ? "whatnot_report" : r === "bank_lines" ? "bank_lines" : "csv_import");

export type FileType = "photo" | "pdf" | "csv" | "xlsx" | "xls" | "txt";
export const ACCEPT = "image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif,application/pdf,.pdf,.csv,text/csv,.xlsx,.xls,.txt,text/plain";
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** The most PDF pages sent for reading in one request (the provider's documented per-request page limit). */
export const MAX_PDF_PAGES = 100;
/** Images over this are not sent to AI as they are (the provider takes up to 5 MB per image); a smaller copy is used if there is one. */
const MAX_AI_IMAGE_BYTES = 4_500_000;
/** PDFs over this are not sent to AI (base64 makes them a third bigger and a request is capped at 32 MB). */
const MAX_AI_PDF_BYTES = 22 * 1024 * 1024;

const TYPES: Record<string, { type: FileType; mime: string; ext: string }> = {
  jpg: { type: "photo", mime: "image/jpeg", ext: "jpg" }, jpeg: { type: "photo", mime: "image/jpeg", ext: "jpg" }, png: { type: "photo", mime: "image/png", ext: "png" },
  webp: { type: "photo", mime: "image/webp", ext: "webp" }, heic: { type: "photo", mime: "image/heic", ext: "heic" }, heif: { type: "photo", mime: "image/heic", ext: "heic" },
  pdf: { type: "pdf", mime: "application/pdf", ext: "pdf" }, csv: { type: "csv", mime: "text/csv", ext: "csv" }, txt: { type: "txt", mime: "text/plain", ext: "txt" },
  xlsx: { type: "xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx" }, xls: { type: "xls", mime: "application/vnd.ms-excel", ext: "xls" },
};
const BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heic", "application/pdf": "pdf",
  "text/csv": "csv", "application/csv": "csv", "text/plain": "txt", "text/tab-separated-values": "csv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx", "application/vnd.ms-excel": "xls",
};
/** What kind of file this is, from its name first (phones often send a generic type), then its type. null = not a file this inbox takes. */
export function fileTypeOf(mime: string | null | undefined, filename: string | null | undefined): { type: FileType; mime: string; ext: string } | null {
  const ext = (filename ?? "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (TYPES[ext]) return TYPES[ext];
  const byMime = BY_MIME[(mime ?? "").toLowerCase()];
  if (byMime === "xls" && ext === "csv") return TYPES.csv; // Windows labels CSV files as Excel
  return byMime ? TYPES[byMime] : null;
}
/** Private storage path for a new file: documents/<yyyy>/<uuid>.<ext> (documents/ is for people cleared for money only). */
export function inboxPath(ext: string, now = new Date()): string { return `documents/${now.getFullYear()}/${randomUUID()}.${ext}`; }
export function sha256Hex(bytes: Uint8Array | Buffer | string): string { return createHash("sha256").update(bytes).digest("hex"); }

const clean = (s: unknown) => { const v = typeof s === "string" ? s.trim().replace(/\s+/g, " ") : ""; return v === "" ? null : v; };
const isCents = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

// ---------- the data on an entry ----------

export type EntryLine = { description: string; quantity: number | null; unit_price_cents: number | null };
export type EntryData = {
  date?: string | null; counterparty?: string | null;
  total_cents?: number | null; merchandise_cents?: number | null; shipping_cents?: number | null; tax_cents?: number | null;
  fees_cents?: number | null; discount_cents?: number | null;
  /** the fee amount is printed on the document (so it is recorded as the actual fee, not an estimate) */
  fees_printed?: boolean;
  order_number?: string | null; item_number?: string | null; item_title?: string | null; payment_method?: string | null;
  direction?: "in" | "out" | null;
  lines?: EntryLine[];
  // chosen while reviewing
  category?: string | null; channel_id?: string | null; cost_basis?: P.CostBasis | null; restock?: boolean; already_sent?: boolean; note?: string | null; period_note?: string | null;
  // spreadsheets
  route?: SheetRoute | null; route_reason?: string | null;
};
export type EntryConfidence = Partial<Record<keyof EntryData, Confidence>>;

// ---------- "Already added" ----------

export type AlreadyAdded = { href: string; label: string };
/**
 * Where an identical file went before: this inbox, a receipt or document, or an import. textSha is the hash of the
 * file read as text, which is what the CSV importers record.
 */
export async function findAlreadyAdded(tx: Tx, sha: string, textSha?: string | null): Promise<AlreadyAdded | null> {
  const f = (await tx`select id, filename from inbox_files where sha256 = ${sha} limit 1`)[0];
  if (f) return { href: `/inbox/${f.id}`, label: `Add from a file${f.filename ? ` (${f.filename})` : ""}` };
  const doc = await P.findOriginal(tx, sha);
  if (doc) {
    if (doc.lot_id) return { href: `/purchases/${doc.lot_id}`, label: `purchase ${doc.lot_code}` };
    if ((await tx`select 1 from expenses where document_id = ${doc.id}`).length) return { href: "/money/expenses", label: "your expenses" };
    return { href: `/purchases/receipts/${doc.id}`, label: "your receipts" };
  }
  const shas = [sha, ...(textSha && textSha !== sha ? [textSha] : [])];
  const b = (await tx`select id, kind, filename from import_batches where sha256 in ${tx(shas)} and status = 'committed' order by created_at limit 1`)[0];
  if (b) return b.kind === "bank_csv" ? { href: "/money/bank", label: "a bank import" } : { href: `/data/imports/${b.id}`, label: `an import${b.filename ? ` (${b.filename})` : ""}` };
  return null;
}

export type RegisterResult = { status: "created"; id: string } | { status: "already"; already: AlreadyAdded };
/** Record a stored file. The same bytes are only ever added once: a second copy creates nothing and says where the first went. */
export async function registerInboxFile(tx: Tx, a: { storagePath: string; viewPath?: string | null; filename?: string | null; mime: string; bytes: number; sha256: string; textSha?: string | null; fileType: FileType; userId?: string | null }): Promise<RegisterResult> {
  const already = await findAlreadyAdded(tx, a.sha256, a.textSha);
  if (already) return { status: "already", already };
  const made = await tx`
    insert into inbox_files (storage_path, view_path, filename, mime, bytes, sha256, file_type, uploaded_by)
    values (${a.storagePath}, ${a.viewPath ?? null}, ${clean(a.filename)?.slice(0, 200) ?? null}, ${a.mime}, ${a.bytes}, ${a.sha256}, ${a.fileType}, ${a.userId ?? null})
    on conflict (sha256) do nothing returning id`;
  if (made.length) return { status: "created", id: made[0].id as string };
  return { status: "already", already: (await findAlreadyAdded(tx, a.sha256)) ?? { href: "/inbox", label: "Add from a file" } };
}

// ---------- working out what a spreadsheet is ----------

/** From the header row alone: which existing importer this spreadsheet belongs to, or null when it isn't clear. */
export function sniffSpreadsheet(headers: string[]): SheetRoute | null {
  const hs = headers.map((h) => h.trim()).filter(Boolean);
  if (hs.length < 2) return null;
  if (detectSalesMapping(hs).format !== "unknown") return "whatnot_report";
  const sales = autoMap("sales", hs);
  if (sales.item_number && sales.sold_date && sales.price) return "sales";
  const bank = A.detectMapping(hs);
  if (bank.date && bank.description && (bank.amount || (bank.debit && bank.credit))) return "bank_lines";
  const purchases = autoMap("purchases", hs);
  if (purchases.supplier && (purchases.merchandise || purchases.date) && Object.keys(purchases).length >= 3) return "purchases";
  const inv = autoMap("inventory", hs);
  if (inv.name && Object.keys(inv).length >= 3) return "inventory";
  return null;
}

// ---------- reading a file and proposing entries ----------

type Db = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
type FileRow = {
  id: string; storage_path: string; view_path: string | null; csv_path: string | null; filename: string | null; mime: string | null; bytes: number | null; sha256: string;
  file_type: FileType; status: string; detected: string | null; ai_state: string | null; note: string | null; error: string | null; extracted: unknown;
  document_id: string | null; uploaded_by: string | null; created_at: Date; updated_at: Date;
};
type NewEntry = { kind: EntryKind; data: EntryData; confidence: EntryConfidence; source: "ai" | "sniff" | "manual" };

const DOC_DEFAULT: Record<DocType, EntryKind> = {
  purchase_receipt: "purchase", expense_receipt: "expense", sales_report: "sale", payout_statement: "payout", refund: "refund", sales_tax_payment: "tax_payment", owner_money: "owner_money", other: "unknown",
};
const TXN_TO_ENTRY: Record<DocumentTxn["kind"], EntryKind | null> = { purchase: "purchase", expense: "expense", sale: "sale", refund: "refund", payout: "payout", owner_money: "owner_money", tax_payment: "tax_payment", other: null };

/** Turn what the AI read into proposed entries. A field it couldn't read stays null: nothing is worked out or filled in. */
export function entriesFromExtract(x: DocumentExtract): NewEntry[] {
  const fallback = x.doc_type.value ? DOC_DEFAULT[x.doc_type.value] : "unknown";
  return x.transactions.slice(0, 50).map((t) => {
    const data: EntryData = {}, confidence: EntryConfidence = {};
    const put = <K extends keyof EntryData>(k: K, f: { value: unknown; confidence: Confidence } | undefined, ok: (v: unknown) => boolean) => {
      if (f && f.value !== null && f.value !== undefined && ok(f.value)) { data[k] = f.value as EntryData[K]; confidence[k] = f.confidence; } else data[k] = null as EntryData[K];
    };
    put("date", t.date, (v) => typeof v === "string" && P.isIsoDate(v));
    for (const k of ["counterparty", "order_number", "item_number", "item_title", "payment_method"] as const) put(k, t[k], (v) => typeof v === "string" && v.trim() !== "");
    for (const k of ["total_cents", "merchandise_cents", "shipping_cents", "tax_cents", "fees_cents", "discount_cents"] as const) put(k, t[k], isCents);
    put("direction", t.direction, (v) => v === "in" || v === "out");
    data.fees_printed = t.fees_printed === true && data.fees_cents !== null;
    data.lines = t.lines.slice(0, 100).map((l) => ({ description: l.description, quantity: typeof l.quantity === "number" && Number.isInteger(l.quantity) ? l.quantity : null, unit_price_cents: l.unit_price_cents }));
    return { kind: TXN_TO_ENTRY[t.kind] ?? fallback, data, confidence, source: "ai" as const };
  });
}

async function pdfForAi(data: Buffer): Promise<{ bytes: Buffer; pages: number | null; skipped: number }> {
  try {
    const doc = await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false });
    const pages = doc.getPageCount();
    if (pages <= MAX_PDF_PAGES) return { bytes: data, pages, skipped: 0 };
    const out = await PDFDocument.create();
    for (const p of await out.copyPages(doc, Array.from({ length: MAX_PDF_PAGES }, (_, i) => i))) out.addPage(p);
    return { bytes: Buffer.from(await out.save()), pages, skipped: pages - MAX_PDF_PAGES };
  } catch { return { bytes: data, pages: null, skipped: 0 }; } // can't count pages: send it as it is and let the reader say what it could read
}

type ReadOutcome = { status: "needs_review" | "failed"; detected: string | null; aiState: FileRow["ai_state"]; note: string | null; error: string | null; entries: NewEntry[]; extracted?: unknown; csvPath?: string | null; viewPath?: string | null };
const blank = (): NewEntry => ({ kind: "unknown", data: {}, confidence: {}, source: "manual" });

async function readSheet(text: string, opts: { userId?: string | null }): Promise<ReadOutcome> {
  let headers: string[], sample: string[][];
  try {
    // only the start of the file is needed to tell what it is; the importer reads the whole file later, in steps
    const head = text.length > 256 * 1024 ? text.slice(0, text.lastIndexOf("\n", 256 * 1024) + 1 || 256 * 1024) : text;
    const parsed = parseImportCsv(head);
    headers = parsed.headers; sample = parsed.rows.slice(0, 5).map((r) => headers.map((h) => r.cells[h] ?? ""));
  } catch (e) {
    return { status: "failed", detected: null, aiState: "skipped", note: null, error: e instanceof UserError ? e.message : "This file couldn't be read as a spreadsheet.", entries: [] };
  }
  const route = sniffSpreadsheet(headers);
  if (route) return { status: "needs_review", detected: route, aiState: "skipped", note: null, error: null, entries: [{ kind: routeEntryKind(route), data: { route }, confidence: {}, source: "sniff" }] };
  if (!aiConfigured()) return { status: "needs_review", detected: null, aiState: "not_configured", note: "The app couldn't tell what this spreadsheet is from its column names. Choose what it is below.", error: null, entries: [{ kind: "unknown", data: { route: null }, confidence: {}, source: "manual" }] };
  const g = await guessSpreadsheet(headers, sample, opts);
  if (!g.ok) return { status: "needs_review", detected: null, aiState: g.limited ? "limited" : "failed", note: `${g.message} Choose what this spreadsheet is below.`, error: null, entries: [{ kind: "unknown", data: { route: null }, confidence: {}, source: "manual" }] };
  const v = g.data.route.value;
  if (!v || v === "none") return { status: "needs_review", detected: null, aiState: "read", note: "The AI couldn't tell what this spreadsheet is either. Choose what it is below.", error: null, extracted: g.data, entries: [{ kind: "unknown", data: { route: null }, confidence: {}, source: "manual" }] };
  return { status: "needs_review", detected: v, aiState: "read", note: null, error: null, extracted: { ...g.data, model: g.model },
    entries: [{ kind: routeEntryKind(v), data: { route: v, route_reason: g.data.reason }, confidence: { route: g.data.route.confidence }, source: "ai" }] };
}

async function readWithAi(input: { data: Buffer; mime: string } | { text: string }, opts: { userId?: string | null }, note: string[]): Promise<ReadOutcome> {
  if (!aiConfigured()) return { status: "needs_review", detected: null, aiState: "not_configured", note: note.join(" ") || null, error: null, entries: [blank()] };
  const r = await readDocument(input, opts);
  if (!r.ok) return { status: "needs_review", detected: null, aiState: r.limited ? "limited" : "failed", note: [...note, `${r.message} You can fill it in by hand below.`].join(" "), error: null, entries: [blank()] };
  const entries = entriesFromExtract(r.data);
  if (r.data.unreadable) note.push(`The AI said: ${r.data.unreadable}`);
  if (!entries.length) note.push("The AI didn't find any amounts on it. Fill it in by hand below, or set it aside.");
  return { status: "needs_review", detected: r.data.doc_type.value ?? null, aiState: "read", note: note.join(" ") || null, error: null, extracted: { ai: r.data, model: r.model }, entries: entries.length ? entries : [blank()] };
}

/**
 * Read a stored file and propose entries. Runs outside a single transaction because it fetches the file and may wait
 * on the AI; each database step is its own short transaction through `db`. Safe to call again ("Read it again"):
 * entries she already saved or turned down are kept, only the open proposals are replaced.
 * `aiCopy` is an optional small JPEG the phone made (from a HEIC or a very large photo), used only for reading.
 */
export async function processInboxFile(db: Db, fileId: string, opts: { userId?: string | null; aiCopy?: Buffer | null } = {}): Promise<{ status: string }> {
  const f = await db(async (tx) => {
    const row = (await tx<FileRow[]>`select * from inbox_files where id = ${fileId} for update`)[0];
    if (!row) throw new UserError("That file wasn't found.");
    if (row.status === "done" || row.status === "set_aside") throw new UserError("This file is already taken care of.");
    await tx`update inbox_files set status = 'reading', error = null where id = ${fileId}`;
    return row;
  });
  let out: ReadOutcome;
  try {
    const data = await getFile(f.storage_path);
    const note: string[] = [];
    if (f.file_type === "xls" || isOldExcel(data)) {
      out = { status: "failed", detected: null, aiState: "skipped", note: null, entries: [], error: "This is the older Excel format (.xls), which this app can't read. Open it in Excel, Numbers or Google Sheets, save it as .xlsx or CSV, and add that file instead." };
    } else if (f.file_type === "xlsx") {
      let csv: string | null = null, err: string | null = null;
      try { const c = xlsxToCsv(data); csv = c.csv; if (c.sheets > 1) note.push(`This workbook has ${c.sheets} sheets. Only the first one ("${c.sheet}") was read.`); }
      catch (e) { err = e instanceof UserError ? e.message : "This workbook couldn't be opened."; }
      if (csv === null) out = { status: "failed", detected: null, aiState: "skipped", note: null, entries: [], error: err };
      else {
        const csvPath = f.csv_path ?? f.storage_path.replace(/\.[a-z0-9]+$/i, "") + ".sheet.csv";
        await putFile(csvPath, Buffer.from(csv, "utf8"), "text/csv", { upsert: true });
        out = { ...(await readSheet(csv, opts)), csvPath };
        if (note.length) out.note = [...note, out.note].filter(Boolean).join(" ");
      }
    } else if (f.file_type === "csv" || f.file_type === "txt") {
      const text = new TextDecoder("utf-8").decode(data);
      const firstLine = text.replace(/^﻿/, "").split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
      const tabular = /[,;\t|]/.test(firstLine);
      if (f.file_type === "csv" || tabular) out = await readSheet(text, opts);
      else out = await readWithAi({ text }, opts, note); // plain text, like a pasted email receipt
    } else if (f.file_type === "pdf") {
      if (data.byteLength > MAX_AI_PDF_BYTES) out = { status: "needs_review", detected: null, aiState: aiConfigured() ? "skipped" : "not_configured", note: aiConfigured() ? "This PDF is too large to be read automatically. Fill it in by hand below." : null, error: null, entries: [blank()] };
      else {
        const pdf = await pdfForAi(data);
        if (pdf.skipped) note.push(`This PDF has ${pdf.pages} pages. Only the first ${MAX_PDF_PAGES} were read; pages ${MAX_PDF_PAGES + 1} to ${pdf.pages} were skipped, so check them by hand.`);
        out = await readWithAi({ data: pdf.bytes, mime: "application/pdf" }, opts, note);
      }
    } else {
      // photos: HEIC can't be sent as it is, and a very large photo needs the smaller copy
      const heic = /hei[cf]/i.test(f.mime ?? "") || /\.heic$/i.test(f.storage_path);
      let img: { data: Buffer; mime: string } | null = null, viewPath: string | null = f.view_path;
      if (heic || data.byteLength > MAX_AI_IMAGE_BYTES) {
        let copy = opts.aiCopy && opts.aiCopy.byteLength > 0 ? opts.aiCopy : viewPath ? await getFile(viewPath).catch(() => null) : null;
        if (!copy && heic) copy = await serverDisplayCopy(data, "image/heic");
        if (copy && !viewPath) { viewPath = f.storage_path.replace(/\.[a-z0-9]+$/i, "") + ".view.jpg"; await putFile(viewPath, copy, "image/jpeg", { upsert: true }); }
        if (copy && copy.byteLength <= MAX_AI_IMAGE_BYTES) img = { data: copy, mime: "image/jpeg" };
      } else img = { data, mime: f.mime ?? "image/jpeg" };
      if (!img) out = { status: "needs_review", detected: null, aiState: aiConfigured() ? "skipped" : "not_configured", note: aiConfigured() ? "This photo couldn't be made small enough to read automatically. Fill it in by hand below." : null, error: null, entries: [blank()], viewPath };
      else out = { ...(await readWithAi(img, opts, note)), viewPath };
    }
  } catch (e) {
    out = { status: "failed", detected: null, aiState: null, note: null, error: e instanceof UserError ? e.message : "The file couldn't be opened. Try adding it again.", entries: [] };
  }
  await db(async (tx) => {
    await tx`delete from inbox_entries where file_id = ${fileId} and status = 'proposed'`;
    const start = Number((await tx`select coalesce(max(seq), 0)::int as n from inbox_entries where file_id = ${fileId}`)[0].n);
    let i = start;
    for (const e of out.entries) {
      i++;
      await tx`insert into inbox_entries (file_id, seq, kind, data, confidence, source) values (${fileId}, ${i}, ${e.kind}, ${tx.json(e.data as never)}, ${tx.json(e.confidence as never)}, ${e.source})`;
    }
    const kept = Number((await tx`select count(*)::int as n from inbox_entries where file_id = ${fileId} and status = 'confirmed'`)[0].n);
    const status = out.status === "failed" && kept ? "needs_review" : out.status;
    await tx`update inbox_files set status = ${status}, detected = ${out.detected}, ai_state = ${out.aiState}, note = ${out.note}, error = ${out.error},
             extracted = ${out.extracted === undefined ? null : tx.json(out.extracted as never)}, csv_path = coalesce(${out.csvPath ?? null}, csv_path), view_path = coalesce(${out.viewPath ?? null}, view_path)
             where id = ${fileId}`;
  });
  return { status: out.status };
}

// ---------- reading for the screens ----------

export type InboxTab = "review" | "saved" | "set_aside" | "failed";
const TAB_STATUS: Record<InboxTab, string[]> = { review: ["new", "reading", "needs_review"], saved: ["done"], set_aside: ["set_aside"], failed: ["failed"] };
export const TAB_LABELS: Record<InboxTab, string> = { review: "Needs a look", saved: "Saved", set_aside: "Set aside", failed: "Couldn't read" };

export async function inboxCounts(tx: Tx): Promise<Record<InboxTab, number>> {
  const rows = await tx<{ status: string; n: number }[]>`select status, count(*)::int as n from inbox_files group by status`;
  const of = (t: InboxTab) => rows.filter((r) => TAB_STATUS[t].includes(r.status)).reduce((s, r) => s + r.n, 0);
  return { review: of("review"), saved: of("saved"), set_aside: of("set_aside"), failed: of("failed") };
}

export type InboxListRow = {
  id: string; filename: string | null; file_type: FileType; status: string; detected: string | null; created_at: Date; storage_path: string; view_path: string | null; mime: string | null;
  proposed: number; confirmed: number; first_kind: string | null; links: { href: string; label: string }[];
};
export async function listInbox(tx: Tx, tab: InboxTab, o: { page?: number | string | null; pageSize?: number } = {}) {
  const pageSize = Math.min(Math.max(o.pageSize ?? 25, 1), 100);
  const total = (await tx`select count(*)::int as n from inbox_files where status in ${tx(TAB_STATUS[tab])}`)[0].n as number;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Math.trunc(Number(o.page ?? 1)) || 1, 1), pages);
  const rows = await tx<InboxListRow[]>`
    select f.id, f.filename, f.file_type, f.status, f.detected, f.created_at, f.storage_path, f.view_path, f.mime,
      (select count(*)::int from inbox_entries e where e.file_id = f.id and e.status = 'proposed') as proposed,
      (select count(*)::int from inbox_entries e where e.file_id = f.id and e.status = 'confirmed') as confirmed,
      (select e.kind from inbox_entries e where e.file_id = f.id and e.status <> 'rejected' order by e.seq limit 1) as first_kind,
      coalesce((select jsonb_agg(jsonb_build_object('href', e.linked_href, 'label', e.linked_label) order by e.seq) from inbox_entries e
                where e.file_id = f.id and e.status = 'confirmed' and e.linked_href is not null), '[]'::jsonb) as links
    from inbox_files f where f.status in ${tx(TAB_STATUS[tab])}
    order by f.created_at desc, f.id limit ${pageSize} offset ${(page - 1) * pageSize}`;
  return { rows: [...rows], total, page, pages, pageSize };
}

export type InboxEntry = {
  id: string; seq: number; kind: EntryKind; data: EntryData; confidence: EntryConfidence; source: "ai" | "sniff" | "manual"; status: "proposed" | "confirmed" | "rejected";
  linked_entity: string | null; linked_id: string | null; linked_href: string | null; linked_label: string | null; same_as_existing: boolean; decided_at: Date | null;
};
export async function getInboxFile(tx: Tx, id: string): Promise<{ file: FileRow; entries: InboxEntry[] } | null> {
  const file = (await tx<FileRow[]>`select * from inbox_files where id = ${id}`)[0];
  if (!file) return null;
  const entries = await tx<InboxEntry[]>`select id, seq, kind, data, confidence, source, status, linked_entity, linked_id, linked_href, linked_label, same_as_existing, decided_at
    from inbox_entries where file_id = ${id} order by seq`;
  return { file, entries: [...entries] };
}

// ---------- decisions on a file ----------

async function lockFile(tx: Tx, fileId: string) {
  const f = (await tx<FileRow[]>`select * from inbox_files where id = ${fileId} for update`)[0];
  if (!f) throw new UserError("That file wasn't found.");
  return f;
}
/** After an entry is decided: the file is done when nothing is left to decide and something was saved. */
async function refreshFileStatus(tx: Tx, fileId: string, userId?: string | null) {
  const c = (await tx`select count(*) filter (where status = 'proposed')::int as open, count(*) filter (where status = 'confirmed')::int as saved from inbox_entries where file_id = ${fileId}`)[0];
  if (c.open === 0 && c.saved > 0) await tx`update inbox_files set status = 'done', decided_by = ${userId ?? null}, decided_at = now() where id = ${fileId} and status <> 'done'`;
  else await tx`update inbox_files set status = 'needs_review', decided_by = null, decided_at = null where id = ${fileId} and status in ('done','new')`;
}

/** "Set aside": nothing from this file goes into the books for now. It can be brought back. */
export async function setAsideFile(tx: Tx, fileId: string, userId?: string | null) {
  const f = await lockFile(tx, fileId);
  if (f.status === "done") throw new UserError("Everything from this file is already saved.");
  await tx`update inbox_files set status = 'set_aside', decided_by = ${userId ?? null}, decided_at = now() where id = ${fileId}`;
}
export async function bringBackFile(tx: Tx, fileId: string) {
  const f = await lockFile(tx, fileId);
  if (f.status !== "set_aside") return;
  await tx`update inbox_files set status = 'needs_review', decided_by = null, decided_at = null where id = ${fileId}`;
  await refreshFileStatus(tx, fileId);
}
/** "Not this": the proposal is turned down. Nothing is written to the books. */
export async function rejectEntry(tx: Tx, entryId: string, userId?: string | null) {
  const e = (await tx`select id, file_id, status from inbox_entries where id = ${entryId} for update`)[0];
  if (!e) throw new UserError("That entry wasn't found.");
  if (e.status === "confirmed") throw new UserError("This one is already saved.");
  await tx`update inbox_entries set status = 'rejected', decided_by = ${userId ?? null}, decided_at = now() where id = ${entryId}`;
  await refreshFileStatus(tx, e.file_id, userId);
}
/** Another entry on the same file, filled in by hand (a statement with several lines, say). */
export async function addBlankEntry(tx: Tx, fileId: string): Promise<string> {
  const f = await lockFile(tx, fileId);
  if (f.status === "set_aside") throw new UserError("This file is set aside. Bring it back first.");
  const seq = Number((await tx`select coalesce(max(seq), 0)::int + 1 as n from inbox_entries where file_id = ${fileId}`)[0].n);
  const id = (await tx`insert into inbox_entries (file_id, seq, kind, source) values (${fileId}, ${seq}, 'unknown', 'manual') returning id`)[0].id as string;
  await refreshFileStatus(tx, fileId);
  return id;
}

// ---------- saving an entry into the books ----------

export type Match = { id: string; label: string; href: string };
export type SaveDecision = "new" | { sameAs: string } | null;
export type SaveResult =
  | { status: "saved"; entity: string; id: string; href: string; label: string; note?: string }
  | { status: "probable_duplicate"; matches: Match[] };

type Locked = { id: string; file_id: string; status: string; kind: EntryKind; linked_entity: string | null; linked_id: string | null; linked_href: string | null; linked_label: string | null };

const money = (c: number | null | undefined) => (c == null ? "an unknown amount" : fmtCents(c));
const day = (d: string | null | undefined) => (d && P.isIsoDate(d) ? fmtDate(d) : "an unknown date");
const atNoon = (d: string | null | undefined) => (d && P.isIsoDate(d) ? new Date(`${d}T12:00:00Z`) : null);
const needDate = (d: string | null | undefined, what: string) => { if (!d || !P.isIsoDate(d)) throw new UserError(`Choose the date ${what}.`); return d; };
const needAmount = (c: number | null | undefined, what: string) => { if (!isCents(c) || c === 0) throw new UserError(`Enter ${what}.`); return c; };

/** The receipt record for this file, ready to attach. One file can back several expenses; each purchase gets its own record. */
async function documentFor(tx: Tx, f: FileRow, forPurchase: boolean, userId?: string | null): Promise<string> {
  if (f.document_id) {
    const d = (await tx`select id, lot_id from documents where id = ${f.document_id}`)[0];
    if (d && (!forPurchase || (!d.lot_id && !(await tx`select 1 from expenses where document_id = ${d.id}`).length))) return d.id as string;
  }
  const kind = f.file_type === "pdf" || f.file_type === "photo" ? "receipt" : "other";
  const id = (await tx`insert into documents (kind, storage_path, filename, mime, sha256, extract_status, uploaded_by)
    values (${kind}, ${f.storage_path}, ${f.filename}, ${f.mime}, ${f.sha256}, 'not_configured', ${userId ?? null}) returning id`)[0].id as string;
  if (!f.document_id) { await tx`update inbox_files set document_id = ${id} where id = ${f.id}`; f.document_id = id; }
  return id;
}

async function expenseDuplicates(tx: Tx, d: EntryData): Promise<Match[]> {
  if (!d.date || !P.isIsoDate(d.date) || !isCents(d.total_cents)) return [];
  const rows = await tx`select id, vendor, spent_on::text as spent_on, amount_cents from expenses where spent_on = ${d.date}::date and amount_cents = ${d.total_cents}
    and lower(coalesce(vendor, '')) = lower(${clean(d.counterparty) ?? ""}) order by created_at`;
  return rows.map((r) => ({ id: r.id, label: `${r.vendor ?? "Expense"} on ${fmtDate(r.spent_on)}, ${fmtCents(Number(r.amount_cents))}`, href: "/money/expenses" }));
}
async function payoutDuplicates(tx: Tx, d: EntryData): Promise<Match[]> {
  if (!d.date || !P.isIsoDate(d.date) || !isCents(d.total_cents)) return [];
  const rows = await tx`select p.id, p.paid_on::text as paid_on, p.amount_cents, c.name from payouts p left join channels c on c.id = p.channel_id
    where p.paid_on = ${d.date}::date and p.amount_cents = ${d.total_cents} and p.channel_id is not distinct from ${d.channel_id || null}::uuid order by p.created_at`;
  return rows.map((r) => ({ id: r.id, label: `Payout${r.name ? ` from ${r.name}` : ""} on ${fmtDate(r.paid_on)}, ${fmtCents(Number(r.amount_cents))}`, href: "/money/payouts" }));
}
async function ownerDuplicates(tx: Tx, d: EntryData, kind: string): Promise<Match[]> {
  if (!d.date || !P.isIsoDate(d.date) || !isCents(d.total_cents)) return [];
  const rows = await tx`select id, happened_on::text as d, amount_cents from owner_equity where happened_on = ${d.date}::date and amount_cents = ${d.total_cents} and kind = ${kind}`;
  return rows.map((r) => ({ id: r.id, label: `${kind === "contribution" ? "Money you put in" : "Money you took out"} on ${fmtDate(r.d)}, ${fmtCents(Number(r.amount_cents))}`, href: "/money/owner" }));
}
async function taxDuplicates(tx: Tx, d: EntryData): Promise<Match[]> {
  if (!d.date || !P.isIsoDate(d.date) || !isCents(d.total_cents)) return [];
  const rows = await tx`select id, paid_on::text as d, amount_cents from sales_tax_remittances where paid_on = ${d.date}::date and amount_cents = ${d.total_cents}`;
  return rows.map((r) => ({ id: r.id, label: `Sales tax payment on ${fmtDate(r.d)}, ${fmtCents(Number(r.amount_cents))}`, href: "/money/tax" }));
}
async function saleDuplicates(tx: Tx, d: EntryData): Promise<Match[]> {
  const ref = clean(d.order_number);
  if (!ref) return [];
  const rows = await tx`select s.id, s.sold_at, s.gross_cents, o.external_order_id from sales s join orders o on o.id = s.order_id
    where o.external_order_id = ${ref} ${d.channel_id ? tx`and o.channel_id = ${d.channel_id}` : tx``} and s.status <> 'canceled' order by s.sold_at`;
  return rows.map((r) => ({ id: r.id, label: `Sale on order ${r.external_order_id}, ${fmtCents(Number(r.gross_cents))}`, href: `/sales/${r.id}` }));
}
async function refundDuplicates(tx: Tx, d: EntryData): Promise<Match[]> {
  const ref = clean(d.order_number);
  if (!ref || !isCents(d.total_cents)) return [];
  const rows = await tx`select f.id, f.sale_id, f.amount_cents, f.refunded_at from refunds f where f.external_ref = ${ref} and f.amount_cents = ${d.total_cents}`;
  return rows.map((r) => ({ id: r.id, label: `Refund of ${fmtCents(Number(r.amount_cents))} on order ${ref}`, href: `/sales/${r.sale_id}` }));
}

function purchaseInput(d: EntryData): P.PurchaseInput {
  const basis: P.CostBasis = d.cost_basis === "estimated" || d.cost_basis === "unknown" ? d.cost_basis : "verified";
  const unknown = basis === "unknown";
  const qty = (d.lines ?? []).reduce((s, l) => s + (l.quantity ?? 0), 0);
  return {
    supplierName: d.counterparty, purchaseDate: d.date || null, costBasis: basis,
    merchandiseCents: unknown ? null : d.merchandise_cents ?? null, totalCents: unknown ? null : d.total_cents ?? null,
    shippingCents: d.shipping_cents ?? null, taxCents: d.tax_cents ?? null, discountCents: d.discount_cents ?? null,
    qtyPurchased: qty > 0 ? qty : null, paymentMethod: d.payment_method, notes: d.note,
  };
}

/** The unit or product a sale on a document is for. Never invents an item. */
export async function findSaleTarget(tx: Tx, d: EntryData): Promise<{ itemId: string; code: string } | { productId: string; variantId: string | null; label: string; count: number } | null> {
  type U = { id: string; item_code: string; product_id: string | null; variant_id: string | null };
  const num = clean(d.item_number);
  if (num) {
    const { seqs } = P.parseItemCodes(num);
    if (seqs.length === 1) {
      const it = (await tx<U[]>`select id, item_code, product_id, variant_id from items where item_seq = ${seqs[0]} and status in ('in_stock','processing','listed')`)[0];
      if (it) return { itemId: it.id, code: it.item_code };
    }
  }
  const title = clean(d.item_title);
  if (!title) return null;
  const units = await tx<U[]>`
    select i.id, i.item_code, i.product_id, i.variant_id from items i left join products p on p.id = i.product_id
    where i.status in ('in_stock','processing','listed')
      and (lower(p.name) = lower(${title}) or lower(i.quick_name) = lower(${title}) or lower(concat_ws(' ', p.brand, p.name)) = lower(${title}))
    order by i.item_seq limit 200`;
  if (units.length === 1) return { itemId: units[0].id, code: units[0].item_code };
  if (units.length > 1) {
    const p = units[0].product_id, v = units[0].variant_id;
    if (p && units.every((u) => u.product_id === p)) {
      const sameVariant = units.every((u) => u.variant_id === v);
      return { productId: p, variantId: sameVariant ? v : null, label: title, count: units.length };
    }
  }
  return null;
}

/** The sale a refund on a document belongs to: by order number, then by amount and date. Never guessed when unclear. */
export async function findRefundSale(tx: Tx, d: EntryData): Promise<string | null> {
  const ref = clean(d.order_number);
  const paid = tx`(s.gross_cents - s.discount_cents + s.shipping_charged_cents)`;
  if (ref) {
    const rows = await tx`select s.id, ${paid} as paid from sales s join orders o on o.id = s.order_id where (o.external_order_id = ${ref} or s.external_ref = ${ref}) and s.status in ('completed','partially_refunded')`;
    if (rows.length === 1) return rows[0].id as string;
    if (rows.length > 1 && isCents(d.total_cents)) { const hit = rows.filter((r) => Number(r.paid) === d.total_cents); if (hit.length === 1) return hit[0].id as string; }
    if (rows.length > 1) return null;
  }
  if (!isCents(d.total_cents) || !d.date || !P.isIsoDate(d.date)) return null;
  const rows = await tx`select s.id from sales s where ${paid} = ${d.total_cents} and s.status in ('completed','partially_refunded')
    and (s.sold_at at time zone app.tz())::date between ${d.date}::date - 120 and ${d.date}::date`;
  return rows.length === 1 ? (rows[0].id as string) : null;
}

async function link(tx: Tx, e: Locked, kind: EntryKind, d: EntryData, r: { entity: string; id: string; href: string; label: string }, userId: string | null, same = false): Promise<SaveResult> {
  await tx`update inbox_entries set status = 'confirmed', kind = ${kind}, data = ${tx.json(d as never)}, linked_entity = ${r.entity}, linked_id = ${r.id}, linked_href = ${r.href}, linked_label = ${r.label},
           same_as_existing = ${same}, decided_by = ${userId}, decided_at = now() where id = ${e.id}`;
  await refreshFileStatus(tx, e.file_id, userId);
  return { status: "saved", ...r };
}

/**
 * "Looks right, save": write one entry into the books through the app's own functions, with the values she checked.
 * Safe to repeat: an entry that is already saved returns what it became and writes nothing.
 * Probable duplicates (same counterparty, date and total already in the books) come back as a warning first; she then
 * chooses "Save anyway" (decision "new") or "It's the same one" (decision { sameAs }), which links the file to the
 * record that is already there instead of adding another.
 */
export async function saveEntry(tx: Tx, entryId: string, a: { kind: EntryKind; data: EntryData }, userId: string, decision: SaveDecision = null): Promise<SaveResult> {
  if (!userId) throw new UserError("Sign in to save this.");
  const e = (await tx<Locked[]>`select id, file_id, status, kind, linked_entity, linked_id, linked_href, linked_label from inbox_entries where id = ${entryId} for update`)[0];
  if (!e) throw new UserError("That entry wasn't found.");
  if (e.status === "confirmed") return { status: "saved", entity: e.linked_entity ?? "", id: e.linked_id ?? "", href: e.linked_href ?? "/inbox", label: e.linked_label ?? "Saved" };
  if (e.status === "rejected") throw new UserError("You marked this one \"Not this\". Add a new entry if you want to save it after all.");
  const f = await lockFile(tx, e.file_id);
  if (f.status === "set_aside") throw new UserError("This file is set aside. Bring it back first.");
  const kind = a.kind, d: EntryData = { ...a.data, counterparty: clean(a.data.counterparty), note: clean(a.data.note) };
  if (kind === "unknown") throw new UserError("Choose what this is first.");
  if ((ROUTE_KINDS as readonly string[]).includes(kind)) throw new UserError("Open the import screen to bring these lines in.");
  const sameAs = decision && typeof decision === "object" ? decision.sameAs : null;
  const ask = decision === null;
  const from = `From ${f.filename ?? "a file"} (Add from a file).`;

  if (kind === "purchase") {
    const input = purchaseInput(d);
    if (!sameAs && !input.supplierName) throw new UserError("Who did you buy this from? Add the store or seller.");
    if (sameAs) {
      if (!(await tx`select 1 from purchase_lots where id = ${sameAs}`).length) throw new UserError("That purchase wasn't found.");
      const docId = await documentFor(tx, f, true, userId);
      await P.verifyReceipt(tx, docId, { purchase: { costBasis: "unknown" }, decision: { attachTo: sameAs } }, userId);
      const lot = (await tx`select lot_code from purchase_lots where id = ${sameAs}`)[0];
      return link(tx, e, kind, d, { entity: "purchase_lots", id: sameAs, href: `/purchases/${sameAs}`, label: `Purchase ${lot.lot_code}` }, userId, true);
    }
    const amt = P.resolveAmounts(input); // checks the amounts add up before anything is written
    if (ask) {
      const m = await P.probableDuplicates(tx, { supplierName: input.supplierName, purchaseDate: input.purchaseDate, totalCents: amt.totalCents });
      if (m.length) return { status: "probable_duplicate", matches: m.map((x) => ({ id: x.id, label: `${x.supplier_name} on ${fmtDate(x.purchase_date)}, ${fmtCents(Number(x.total_landed_cents))} (${x.lot_code})`, href: `/purchases/${x.id}` })) };
    }
    const docId = await documentFor(tx, f, true, userId);
    const lines = (d.lines ?? []).map((l) => ({ description: l.description, quantity: l.quantity, unitPriceCents: l.unit_price_cents }));
    const r = await P.verifyReceipt(tx, docId, { purchase: input, lines, decision: "new" }, userId);
    if (r.status !== "created") throw new UserError("The purchase couldn't be saved. Please try again.");
    return link(tx, e, kind, d, { entity: "purchase_lots", id: r.lotId, href: `/purchases/${r.lotId}`, label: `Purchase ${r.lotCode}` }, userId);
  }

  if (kind === "expense") {
    if (sameAs) {
      const x = (await tx`select id, document_id from expenses where id = ${sameAs} for update`)[0];
      if (!x) throw new UserError("That expense wasn't found.");
      if (!x.document_id) await tx`update expenses set document_id = ${await documentFor(tx, f, false, userId)} where id = ${sameAs}`;
      return link(tx, e, kind, d, { entity: "expenses", id: sameAs, href: "/money/expenses", label: "An expense you already had" }, userId, true);
    }
    const input = { spentOn: needDate(d.date, "you paid this"), category: d.category ?? "", amountCents: needAmount(d.total_cents, "the amount you paid"), vendor: d.counterparty, note: d.note ?? from };
    if (ask) { const m = await expenseDuplicates(tx, d); if (m.length) return { status: "probable_duplicate", matches: m }; }
    const id = await A.createExpense(tx, input, userId);
    await tx`update expenses set document_id = ${await documentFor(tx, f, false, userId)} where id = ${id}`;
    return link(tx, e, kind, d, { entity: "expenses", id, href: "/money/expenses", label: `Expense, ${A.categoryLabel(input.category)}, ${fmtCents(input.amountCents)}` }, userId);
  }

  if (kind === "payout") {
    if (sameAs) return link(tx, e, kind, d, { entity: "payouts", id: sameAs, href: "/money/payouts", label: "A payout you already had" }, userId, true);
    const input = { paidOn: needDate(d.date, "the money arrived"), amountCents: needAmount(d.total_cents, "the amount that arrived"), channelId: d.channel_id || null, externalRef: clean(d.order_number), note: d.note ?? from };
    if (ask) { const m = await payoutDuplicates(tx, d); if (m.length) return { status: "probable_duplicate", matches: m }; }
    const id = await A.createPayout(tx, input);
    return link(tx, e, kind, d, { entity: "payouts", id, href: "/money/payouts", label: `Payout, ${fmtCents(input.amountCents)}` }, userId);
  }

  if (kind === "owner_money") {
    if (d.direction !== "in" && d.direction !== "out") throw new UserError("Choose whether you put money in or took money out.");
    const ok = d.direction === "in" ? "contribution" : "withdrawal";
    if (sameAs) return link(tx, e, kind, d, { entity: "owner_equity", id: sameAs, href: "/money/owner", label: "An entry you already had" }, userId, true);
    const input = { happenedOn: needDate(d.date, ""), kind: ok, amountCents: needAmount(d.total_cents, "the amount"), note: d.note ?? from };
    if (ask) { const m = await ownerDuplicates(tx, d, ok); if (m.length) return { status: "probable_duplicate", matches: m }; }
    const id = await A.createOwnerEntry(tx, input);
    return link(tx, e, kind, d, { entity: "owner_equity", id, href: "/money/owner", label: `${ok === "contribution" ? "Money you put in" : "Money you took out"}, ${fmtCents(input.amountCents)}` }, userId);
  }

  if (kind === "tax_payment") {
    if (sameAs) return link(tx, e, kind, d, { entity: "sales_tax_remittances", id: sameAs, href: "/money/tax", label: "A payment you already had" }, userId, true);
    const input = { paidOn: needDate(d.date, "you sent the tax in"), amountCents: needAmount(d.total_cents, "the amount you sent in"), periodNote: clean(d.period_note), note: d.note ?? from };
    if (ask) { const m = await taxDuplicates(tx, d); if (m.length) return { status: "probable_duplicate", matches: m }; }
    const id = await A.createTaxRemittance(tx, input, userId);
    return link(tx, e, kind, d, { entity: "sales_tax_remittances", id, href: "/money/tax", label: `Sales tax payment, ${fmtCents(input.amountCents)}` }, userId);
  }

  if (kind === "sale") {
    if (sameAs) return link(tx, e, kind, d, { entity: "sales", id: sameAs, href: `/sales/${sameAs}`, label: "A sale you already had" }, userId, true);
    const price = d.merchandise_cents;
    if (!isCents(price)) throw new UserError("Enter the sale price (what the item sold for, before shipping and tax).");
    if (ask) { const m = await saleDuplicates(tx, d); if (m.length) return { status: "probable_duplicate", matches: m }; }
    const target = await findSaleTarget(tx, d);
    const what = clean(d.item_title) ?? clean(d.item_number) ?? "an item";
    if (!target) {
      const exId = await raiseException(tx, { source: "inbox", kind: "sale_needs_item", amountCents: price, externalRef: clean(d.order_number),
        summary: `This sale needs its item: ${what} sold for ${money(price)} on ${day(d.date)}${d.order_number ? `, order ${d.order_number}` : ""}. No item in stock matched, so the sale was not recorded. Find the item, then record the sale.`,
        raw: { inbox_file_id: f.id, inbox_entry_id: e.id, filename: f.filename, ...d }, dedupeKey: `inbox_sale:${e.id}` });
      return link(tx, e, kind, d, { entity: "finance_exceptions", id: exId, href: "/money/exceptions?source=inbox", label: "Needs Review: this sale needs its item" }, userId);
    }
    const fees = isCents(d.fees_cents) && d.fees_printed ? { marketplaceFeeCents: d.fees_cents, processingFeeCents: 0 } : {};
    const ref = clean(d.order_number);
    const r = await recordSale(tx, {
      ...("itemId" in target ? { itemId: target.itemId } : { productId: target.productId, variantId: target.variantId }),
      channelId: d.channel_id || null, soldAt: atNoon(d.date), grossCents: price, discountCents: d.discount_cents ?? 0, shippingChargedCents: d.shipping_cents ?? 0,
      ...fees, salesTaxCents: isCents(d.tax_cents) ? d.tax_cents : null, externalRef: ref, userId,
      noOrder: !!d.already_sent, order: d.already_sent ? null : { externalOrderId: ref },
    });
    const label = "itemId" in target ? `Sale of ${target.code}, ${fmtCents(price)}` : `Sale of ${target.label}, ${fmtCents(price)} (the item is matched when you scan it at packing)`;
    return link(tx, e, kind, d, { entity: "sales", id: r.saleId, href: `/sales/${r.saleId}`, label }, userId);
  }

  if (kind === "refund") {
    if (sameAs) return link(tx, e, kind, d, { entity: "refunds", id: sameAs, href: "/sales", label: "A refund you already had" }, userId, true);
    const amount = needAmount(d.total_cents, "the amount refunded");
    if (ask) { const m = await refundDuplicates(tx, d); if (m.length) return { status: "probable_duplicate", matches: m }; }
    const saleId = await findRefundSale(tx, d);
    if (!saleId) {
      const exId = await raiseException(tx, { source: "inbox", kind: "refund_needs_sale", amountCents: amount, externalRef: clean(d.order_number),
        summary: `A refund of ${money(amount)} on ${day(d.date)}${d.order_number ? ` for order ${d.order_number}` : ""} couldn't be matched to one sale, so it was not recorded. Find the sale, then record the refund on it.`,
        raw: { inbox_file_id: f.id, inbox_entry_id: e.id, filename: f.filename, ...d }, dedupeKey: `inbox_refund:${e.id}` });
      return link(tx, e, kind, d, { entity: "finance_exceptions", id: exId, href: "/money/exceptions?source=inbox", label: "Needs Review: this refund needs its sale" }, userId);
    }
    const r = await recordRefund(tx, { saleId, amountCents: amount, itemReturned: !!d.restock, restock: !!d.restock, reason: d.note ?? from, refundedAt: atNoon(d.date), externalRef: clean(d.order_number), userId });
    return link(tx, e, kind, d, { entity: "refunds", id: r.refundId, href: `/sales/${saleId}`, label: `Refund of ${fmtCents(amount)}` }, userId);
  }
  throw new UserError("Choose what this is first.");
}

/** A spreadsheet that went through an existing importer's own preview: record where it went and close the file. */
export async function completeHandoff(tx: Tx, entryId: string, a: { route: SheetRoute; batchId: string }, userId: string): Promise<SaveResult> {
  const e = (await tx<Locked[]>`select id, file_id, status, kind, linked_entity, linked_id, linked_href, linked_label from inbox_entries where id = ${entryId} for update`)[0];
  if (!e) throw new UserError("That entry wasn't found.");
  if (e.status === "confirmed") return { status: "saved", entity: e.linked_entity ?? "", id: e.linked_id ?? "", href: e.linked_href ?? "/inbox", label: e.linked_label ?? "Imported" };
  const b = (await tx`select id, kind, rows_imported from import_batches where id = ${a.batchId}`)[0];
  if (!b) throw new UserError("That import wasn't found.");
  const href = a.route === "bank_lines" ? "/money/bank" : a.route === "whatnot_report" ? "/whatnot" : `/data/imports/${b.id}`;
  const label = `${SHEET_ROUTE_LABELS[a.route]}: ${Number(b.rows_imported).toLocaleString("en-US")} ${Number(b.rows_imported) === 1 ? "line" : "lines"} brought in`;
  return link(tx, e, routeEntryKind(a.route), { route: a.route }, { entity: "import_batches", id: b.id, href, label }, userId);
}

/** The file to hand to an importer: the CSV copy of a workbook, or the file itself. */
export function handoffPath(f: { storage_path: string; csv_path: string | null; file_type: FileType }): string { return f.file_type === "xlsx" && f.csv_path ? f.csv_path : f.storage_path; }
