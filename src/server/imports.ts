// Spreadsheet imports: inventory, purchases and sales. Every function takes a transaction that is already running
// as the signed-in user, so row level security applies. No Next.js imports here: tests call these directly.
//
// The flow is always the same: parseCsv -> autoMap -> validateImport (read only) -> commitImport -> rollbackImport.
// validateImport and commitImport share one "prepare" step per kind, so what the preview promises is what commit does.
import Papa from "papaparse";
import { createHash } from "crypto";
import type { Tx } from "@/lib/db";
import { parseCents } from "@/lib/money";
import { fmtCode } from "@/lib/codes";
import { UserError, createItems, setItemCost, recordSale, startImport, importOnce, finishImport } from "@/server/core";

export type ImportKind = "inventory" | "purchases" | "sales";
export const IMPORT_KINDS: ImportKind[] = ["inventory", "purchases", "sales"];
export const MAX_ROWS = 5000;
/** Vercel refuses request bodies over 4.5 MB, so the file has to stay under that with room for the rest of the form. */
export const MAX_BYTES = 4 * 1024 * 1024;

export type FieldDef = { key: string; label: string; hint?: string; required?: boolean; money?: boolean; synonyms: string[] };

export const FIELDS: Record<ImportKind, FieldDef[]> = {
  inventory: [
    { key: "item_number", label: "Item number", hint: "Only if the item already has a label. Leave blank to get new numbers.", synonyms: ["item number", "item_number", "item no", "item #", "item id", "item code", "label", "label number", "sku", "id"] },
    { key: "name", label: "Product name", required: true, synonyms: ["product name", "product", "name", "title", "item name", "description", "item"] },
    { key: "brand", label: "Brand", synonyms: ["brand", "designer", "label brand", "maker"] },
    { key: "model", label: "Style or model", synonyms: ["model", "style", "style name", "style number", "style no"] },
    { key: "category", label: "Category", synonyms: ["category", "department", "type"] },
    { key: "subcategory", label: "Subcategory", synonyms: ["subcategory", "sub category", "sub-category"] },
    { key: "upc", label: "Barcode (UPC)", synonyms: ["upc", "barcode", "ean", "gtin"] },
    { key: "size", label: "Size", synonyms: ["size"] },
    { key: "color", label: "Color", synonyms: ["color", "colour"] },
    { key: "condition", label: "Condition", hint: "New with tags, new without tags, like new, good, fair, poor or for parts.", synonyms: ["condition", "cond"] },
    { key: "defects", label: "Flaws", synonyms: ["defects", "flaws", "damage", "issues"] },
    { key: "shelf", label: "Shelf or bin", hint: "A code like A-03-02.", synonyms: ["shelf", "bin", "location", "shelf or bin", "storage", "where"] },
    { key: "purchase_number", label: "Purchase number", hint: "Like LOT-000012, from the Purchases page.", synonyms: ["purchase number", "purchase", "purchase no", "haul", "lot", "lot number", "lot code"] },
    { key: "quantity", label: "Quantity", hint: "Makes that many separate items. Blank means 1.", synonyms: ["quantity", "qty", "count", "units", "how many"] },
    { key: "cost", label: "Cost (each)", money: true, hint: "What each one cost you. Blank means not known yet.", synonyms: ["cost", "cost each", "unit cost", "item cost", "cost per item", "paid", "price paid"] },
    { key: "notes", label: "Notes", synonyms: ["notes", "note", "comments", "comment"] },
    { key: "external_key", label: "Your own row ID", hint: "Optional. If your spreadsheet has its own unique ID for each row, it stops the same row importing twice.", synonyms: ["external key", "external_key", "row id", "reference", "ref", "unique id", "key"] },
  ],
  purchases: [
    { key: "supplier", label: "Bought from", synonyms: ["supplier", "vendor", "seller", "store", "bought from", "from", "source"] },
    { key: "date", label: "Date bought", synonyms: ["date", "purchase date", "date bought", "bought on", "order date", "purchased"] },
    { key: "merchandise", label: "Merchandise cost", money: true, hint: "What the goods themselves cost. Blank means not known yet.", synonyms: ["merchandise", "merchandise cost", "subtotal", "item total", "goods", "cost", "amount", "price"] },
    { key: "shipping", label: "Shipping", money: true, synonyms: ["shipping", "shipping cost", "freight", "delivery", "postage"] },
    { key: "tax", label: "Tax", money: true, synonyms: ["tax", "sales tax", "taxes"] },
    { key: "discounts", label: "Discounts", money: true, synonyms: ["discounts", "discount", "coupon", "savings", "promo"] },
    { key: "quantity", label: "How many pieces", synonyms: ["quantity", "qty", "pieces", "units", "count", "items"] },
    { key: "payment_method", label: "Paid with", synonyms: ["payment method", "payment", "paid with", "card", "method"] },
    { key: "notes", label: "Notes", synonyms: ["notes", "note", "comments", "description"] },
    { key: "order_number", label: "Order or receipt number", hint: "Stops the same purchase importing twice.", synonyms: ["order number", "order no", "order #", "order id", "receipt number", "receipt", "invoice", "invoice number", "confirmation", "reference"] },
  ],
  sales: [
    { key: "item_number", label: "Item number", required: true, synonyms: ["item number", "item_number", "item no", "item #", "item id", "item code", "sku", "label"] },
    { key: "sold_date", label: "Date sold", required: true, synonyms: ["sold date", "date sold", "sale date", "date", "sold on", "sold", "order date", "transaction date"] },
    { key: "price", label: "Sale price", required: true, money: true, synonyms: ["price", "sale price", "sold price", "item price", "amount", "gross", "sold for", "total"] },
    { key: "discount", label: "Discount you gave", money: true, synonyms: ["discount", "discounts", "coupon", "offer discount"] },
    { key: "shipping_charged", label: "Shipping the buyer paid", money: true, synonyms: ["shipping charged", "shipping paid by buyer", "buyer shipping", "shipping income", "shipping collected"] },
    { key: "marketplace_fee", label: "Marketplace fee", money: true, synonyms: ["marketplace fee", "fee", "fees", "commission", "selling fee", "platform fee", "seller fee"] },
    { key: "processing_fee", label: "Payment processing fee", money: true, synonyms: ["processing fee", "payment fee", "payment processing fee", "transaction fee", "processing"] },
    { key: "shipping_cost", label: "Shipping you paid", money: true, synonyms: ["shipping cost", "label cost", "postage", "shipping label", "shipping paid", "shipping"] },
    { key: "where_sold", label: "Where it sold", hint: "Whatnot, eBay, Poshmark and so on. Or choose one place for the whole file below.", synonyms: ["where sold", "where", "marketplace", "channel", "platform", "site", "sold on site", "sold at"] },
    { key: "order_number", label: "Order number", hint: "Stops the same sale importing twice.", synonyms: ["order number", "order no", "order #", "order id", "transaction id", "order", "sale id", "reference"] },
    { key: "buyer", label: "Buyer", synonyms: ["buyer", "buyer name", "customer", "username", "buyer username", "sold to"] },
  ],
};

export type Mapping = Record<string, string | null | undefined>;
export type DateStyle = "mdy" | "dmy";
export type ImportOptions = {
  /** How to read 3/4/2026. Never guessed: US month-first unless the person picks day-first. */
  dateStyle?: DateStyle;
  /** A typed 0 in a cost column means "this was free". Without this, a 0 cost is a row error. */
  zeroMeansFree?: boolean;
  createShelves?: boolean;
  costsAre?: "verified" | "estimated";
  /** Only people who may change costs. When false the cost column is ignored even if it is mapped. */
  allowCost?: boolean;
  /** Sales: the place every row sold when the file has no "where it sold" column. */
  defaultChannelId?: string | null;
  /** Sales: these orders went out long ago, so do not put them in the packing queue. */
  alreadyShipped?: boolean;
};

export type ParsedCsv = { headers: string[]; rows: { row: number; cells: Record<string, string> }[]; problems: string[] };
export type RowIssue = { row: number; message: string };
export type RowPreview = { row: number; status: "ready" | "duplicate" | "error"; message: string };
export type ValidateResult = { total: number; ready: number; duplicates: number; failed: number; errors: RowIssue[]; preview: RowPreview[]; notes: string[]; willCreate: string };
export type CommitResult = { batchId: string; total: number; imported: number; duplicates: number; failed: number; errors: RowIssue[]; created: Record<string, number>; firstCode: string | null; lastCode: string | null };

// ---------- reading the file ----------

export function sha256(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }

/**
 * Read a CSV the way a spreadsheet program would write it: optional byte order mark, quoted fields (commas and line
 * breaks inside quotes), blank lines. Row numbers match the spreadsheet: the header is row 1, the first data row is row 2.
 */
export function parseCsv(text: string): ParsedCsv {
  const problems: string[] = [];
  const clean = text.replace(/^﻿/, "");
  if (Buffer.byteLength(clean, "utf8") > MAX_BYTES) throw new UserError("That file is larger than 4 MB. Split it into smaller files and import them one at a time.");
  const res = Papa.parse<string[]>(clean, { header: false, skipEmptyLines: false });
  for (const e of res.errors) {
    if (e.code === "UndetectableDelimiter") continue; // single column files
    problems.push(`${typeof e.row === "number" ? `Row ${e.row + 1}: ` : ""}${e.code === "MissingQuotes" ? "a quotation mark is opened but never closed, so the rows after it may be read wrong." : e.message}`);
  }
  const all = res.data.map((r) => r.map((c) => (c ?? "").toString().trim()));
  const headerIndex = all.findIndex((r) => r.some((c) => c !== ""));
  if (headerIndex < 0) throw new UserError("That file is empty.");
  const seen = new Map<string, number>();
  const headers = all[headerIndex].map((h, i) => {
    const base = h || `Column ${i + 1}`;
    const n = (seen.get(base.toLowerCase()) ?? 0) + 1; seen.set(base.toLowerCase(), n);
    return n > 1 ? `${base} (${n})` : base;
  });
  const rows: ParsedCsv["rows"] = [];
  for (let i = headerIndex + 1; i < all.length; i++) {
    const r = all[i];
    if (!r.some((c) => c !== "")) continue; // blank line
    const cells: Record<string, string> = {};
    headers.forEach((h, j) => { cells[h] = r[j] ?? ""; });
    if (r.length > headers.length && r.slice(headers.length).some((c) => c !== "")) problems.push(`Row ${i + 1} has more columns than the header row. The extra cells were ignored.`);
    rows.push({ row: i + 1, cells });
  }
  if (!rows.length) throw new UserError("That file has a header row but nothing under it.");
  if (rows.length > MAX_ROWS) throw new UserError(`That file has ${rows.length.toLocaleString()} rows. Import up to ${MAX_ROWS.toLocaleString()} at a time: split it into smaller files.`);
  return { headers, rows, problems };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Guess which column is which from the header names. The person can change any of them. */
export function autoMap(kind: ImportKind, headers: string[], allowCost = true): Mapping {
  const out: Mapping = {};
  const used = new Set<string>();
  const fields = FIELDS[kind].filter((f) => allowCost || f.key !== "cost");
  // exact matches on the field's own name first, then synonyms in order, so "shipping cost" is not taken by a looser match
  for (let pass = 0; pass < 2; pass++) for (const f of fields) {
    if (out[f.key]) continue;
    const wants = pass === 0 ? [norm(f.key), norm(f.label)] : f.synonyms.map(norm);
    const hit = headers.find((h) => !used.has(h) && wants.includes(norm(h)));
    if (hit) { out[f.key] = hit; used.add(hit); }
  }
  return out;
}

export type DateResult = { ok: true; ymd: string } | { ok: false; error: string };
const realDate = (y: number, m: number, d: number) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };
const ymd = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/**
 * Read a date. 2026-03-14 is always year-month-day. 3/14/2026 and 3/14/26 are read month first unless the person chose
 * day first. A value that only makes sense the other way round is an error, never quietly swapped.
 */
export function parseDate(raw: string, style: DateStyle = "mdy"): DateResult {
  const s = raw.trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/))) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return realDate(y, mo, d) ? { ok: true, ymd: ymd(y, mo, d) } : { ok: false, error: `"${s}" isn't a real date.` };
  }
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/))) {
    const a = Number(m[1]), b = Number(m[2]);
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const [mo, d] = style === "mdy" ? [a, b] : [b, a];
    if (mo > 12 && d <= 12) return { ok: false, error: style === "mdy"
      ? `"${s}" can't be month/day/year (there is no month ${mo}). If this file writes the day first, choose "Day first" under date style.`
      : `"${s}" can't be day/month/year (there is no month ${mo}). If this file writes the month first, choose "Month first" under date style.` };
    return realDate(y, mo, d) ? { ok: true, ymd: ymd(y, mo, d) } : { ok: false, error: `"${s}" isn't a real date.` };
  }
  return { ok: false, error: `Couldn't read the date "${s}". Use 2026-03-14 or 3/14/2026.` };
}

/** For the mapping screen: how many dates in a column could be read either way, and how many only work one way. */
export function dateColumnCheck(values: string[]): { total: number; ambiguous: number; onlyMonthFirst: number; onlyDayFirst: number; twoDigitYears: number } {
  const out = { total: 0, ambiguous: 0, onlyMonthFirst: 0, onlyDayFirst: 0, twoDigitYears: 0 };
  for (const v of values) {
    const m = v.trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/);
    if (!m) continue;
    out.total++;
    const a = Number(m[1]), b = Number(m[2]);
    if (m[3].length === 2) out.twoDigitYears++;
    if (a > 12 && b <= 12) out.onlyDayFirst++;
    else if (b > 12 && a <= 12) out.onlyMonthFirst++;
    else if (a !== b && a <= 12 && b <= 12) out.ambiguous++;
  }
  return out;
}

type MoneyResult = { ok: true; cents: number | null } | { ok: false; error: string };
/** Blank stays unknown (null). "$1,234.50" works. Anything else is an error rather than a guess. */
export function parseMoney(raw: string, label: string): MoneyResult {
  if (raw.trim() === "") return { ok: true, cents: null };
  const cents = parseCents(raw);
  if (cents === null) return { ok: false, error: `${label}: "${raw}" isn't an amount. Use a number like 12.50.` };
  if (cents < 0) return { ok: false, error: `${label}: "${raw}" is negative. Enter it as a positive amount.` };
  return { ok: true, cents };
}

const CONDITIONS: Record<string, string> = {
  newwithtags: "new_with_tags", nwt: "new_with_tags", new: "new_with_tags", brandnew: "new_with_tags", bnwt: "new_with_tags",
  newwithouttags: "new_without_tags", nwot: "new_without_tags", newnotags: "new_without_tags", bnwot: "new_without_tags",
  likenew: "like_new", excellent: "like_new", euc: "like_new", mint: "like_new",
  good: "good", guc: "good", verygood: "good", vguc: "good", preowned: "good", used: "good",
  fair: "fair", poor: "poor", forparts: "for_parts", parts: "for_parts", asis: "for_parts",
};

// ---------- shared plumbing ----------

type Prepared<T> = { row: number; key: string; keyKind: string; error?: string; data?: T; summary: string };

function reader(mapping: Mapping, cells: Record<string, string>) {
  return (field: string) => { const h = mapping[field]; return h ? (cells[h] ?? "").trim() : ""; };
}
function rowHash(fields: FieldDef[], get: (f: string) => string): string {
  return createHash("sha256").update(fields.map((f) => get(f.key).toLowerCase().replace(/\s+/g, " ")).join("\u001f")).digest("hex").slice(0, 32);
}
/** Same content on a second row of the same file is a second thing, so it gets its own key (…:2). Re-uploading gives the same keys again. */
function occurrence(counter: Map<string, number>, base: string): string {
  const n = (counter.get(base) ?? 0) + 1; counter.set(base, n);
  return `${base}:${n}`;
}
function parseItemNumber(raw: string): number | null {
  const m = raw.replace(/\s+/g, "").match(/^(?:ITM-?)?(\d{1,9})$/i);
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
}
function wholeNumber(raw: string): number | null { const s = raw.replace(/,/g, ""); return /^\d{1,7}$/.test(s) ? Number(s) : null; }

function checkRequired(kind: ImportKind, mapping: Mapping, parsed: ParsedCsv, opts: ImportOptions) {
  for (const f of FIELDS[kind]) {
    const h = mapping[f.key];
    if (h && !parsed.headers.includes(h)) throw new UserError(`The file has no column called "${h}".`);
    if (f.required && !h) throw new UserError(`Choose which column holds "${f.label}".`);
  }
  const used = Object.entries(mapping).filter(([k, h]) => h && FIELDS[kind].some((f) => f.key === k)).map(([, h]) => h as string);
  const twice = used.find((h, i) => used.indexOf(h) !== i);
  if (twice) throw new UserError(`The column "${twice}" is chosen for two different things. Each column can only be used once.`);
  if (kind === "sales" && !mapping.where_sold && !opts.defaultChannelId) throw new UserError("Choose where these sold, or pick the column that says so.");
}

async function existingKeys(tx: Tx, prepared: { key: string; keyKind: string }[]): Promise<Set<string>> {
  const out = new Set<string>();
  const byKind = new Map<string, string[]>();
  for (const p of prepared) byKind.set(p.keyKind, [...(byKind.get(p.keyKind) ?? []), p.key]);
  for (const [kind, keys] of byKind) {
    for (let i = 0; i < keys.length; i += 1000) {
      const rows = await tx<{ key: string }[]>`select key from import_keys where kind = ${kind} and key = any(${keys.slice(i, i + 1000)}::text[])`;
      for (const r of rows) out.add(`${kind}\u001f${r.key}`);
    }
  }
  return out;
}

function friendly(e: unknown): string {
  if (e instanceof UserError) return e.message;
  const code = (e as { code?: string })?.code;
  if (code === "42501") return "Your account isn't allowed to add this.";
  if (code === "23505") return "This would create a duplicate, so it was skipped.";
  if (code === "23514") return "One of the values isn't allowed here.";
  if (code === "P0001") return (e as Error).message;
  console.error(e);
  return "This row couldn't be saved. Nothing from it was kept.";
}

/** Earlier imports of the very same file (same bytes) that are still in place. Used to warn before importing it again. */
export async function findSameFile(tx: Tx, kind: ImportKind, sha: string) {
  return tx<{ id: string; filename: string | null; created_at: Date; rows_imported: number }[]>`
    select id, filename, created_at, rows_imported from import_batches where kind = ${kind} and sha256 = ${sha} and status = 'committed' order by created_at desc`;
}

// ---------- inventory ----------

type InvRow = {
  mode: "new" | "label" | "claim"; itemSeq: number | null; itemId: string | null;
  name: string; brand: string; model: string; category: string; subcategory: string; upc: string; size: string; color: string;
  condition: string | null; defects: string; notes: string; shelf: string; lotId: string | null; quantity: number; costCents: number | null;
};

async function prepareInventory(tx: Tx, parsed: ParsedCsv, mapping: Mapping, opts: ImportOptions): Promise<{ prepared: Prepared<InvRow>[]; notes: string[]; shelves: Map<string, string> }> {
  const fields = FIELDS.inventory.filter((f) => opts.allowCost || f.key !== "cost");
  const notes: string[] = [];
  if (mapping.cost && !opts.allowCost) notes.push("The cost column was left out: your account doesn't handle costs.");
  const shelves = new Map((await tx<{ id: string; code: string }[]>`select id, code from locations where not archived`).map((l) => [l.code.toUpperCase(), l.id]));
  const lots = new Map((await tx<{ id: string; lot_code: string }[]>`select id, lot_code from lot_labels`).map((l) => [l.lot_code, l.id]));
  const lastSeq = Number((await tx`select app.item_seq_last() as n`)[0].n);
  const seqs = parsed.rows.map((r) => parseItemNumber(reader(mapping, r.cells)("item_number"))).filter((n): n is number => n !== null);
  const existing = new Map<number, { id: string; status: string }>();
  for (let i = 0; i < seqs.length; i += 1000) {
    for (const r of await tx<{ id: string; item_seq: number; status: string }[]>`select id, item_seq, status from items where item_seq = any(${seqs.slice(i, i + 1000)}::bigint[])`) existing.set(Number(r.item_seq), { id: r.id, status: r.status });
  }
  const counter = new Map<string, number>(), seenSeq = new Set<number>(), seenKey = new Set<string>();
  const prepared: Prepared<InvRow>[] = [];
  for (const r of parsed.rows) {
    const get = reader({ ...mapping, cost: opts.allowCost ? mapping.cost : null }, r.cells);
    const errs: string[] = [];
    const name = get("name");
    if (!name) errs.push("Add a product name.");
    const rawNum = get("item_number");
    const seq = rawNum ? parseItemNumber(rawNum) : null;
    let mode: InvRow["mode"] = "new", itemId: string | null = null;
    const code = seq ? fmtCode("ITM", seq) : null;
    if (rawNum && !seq) errs.push(`"${rawNum}" isn't an item number. They look like ITM-000123.`);
    if (seq) {
      const hit = existing.get(seq);
      if (seenSeq.has(seq)) errs.push(`${code} appears more than once in this file. Each item number belongs to one item.`);
      else if (hit && hit.status === "reserved_label") { mode = "label"; itemId = hit.id; }
      else if (hit) errs.push(`${code} is already in use. Item numbers are never reused. Leave the item number blank to get a new one.`);
      else if (seq > lastSeq + 100000) errs.push(`${code} is far beyond your newest item number (${fmtCode("ITM", Math.max(lastSeq, 1))}). Check it for a typo.`);
      else mode = "claim";
      seenSeq.add(seq);
    }
    const rawQty = get("quantity");
    let quantity = 1;
    if (rawQty) {
      const q = wholeNumber(rawQty);
      if (q === null || q < 1) errs.push(`Quantity "${rawQty}" needs to be a whole number, 1 or more.`);
      else if (q > 500) errs.push("Quantity is over 500 on one row. Split it into smaller rows.");
      else quantity = q;
    }
    if (seq && quantity !== 1) errs.push("A row with its own item number is one item, so its quantity must be 1.");
    let condition: string | null = null;
    const rawCond = get("condition");
    if (rawCond) { condition = CONDITIONS[norm(rawCond)] ?? null; if (!condition) errs.push(`Condition "${rawCond}" isn't one we know. Use: new with tags, new without tags, like new, good, fair, poor or for parts.`); }
    const shelf = get("shelf").replace(/^LOC:/i, "").toUpperCase();
    if (shelf && !shelves.has(shelf) && !opts.createShelves) errs.push(`Shelf "${shelf}" doesn't exist yet. Add it under Shelves & Bins, or tick "Create missing shelves".`);
    if (shelf && shelf.length > 40) errs.push("That shelf code is too long.");
    let lotId: string | null = null;
    const rawLot = get("purchase_number");
    if (rawLot) {
      const m = rawLot.replace(/\s+/g, "").match(/^(?:LOT-?)?(\d{1,9})$/i);
      lotId = m ? lots.get(fmtCode("LOT", Number(m[1]))) ?? null : null;
      if (!lotId) errs.push(`Purchase "${rawLot}" wasn't found. Purchase numbers look like LOT-000012.`);
    }
    let costCents: number | null = null;
    const rawCost = get("cost");
    if (rawCost) {
      const c = parseMoney(rawCost, "Cost");
      if (!c.ok) errs.push(c.error);
      else if (c.cents === 0 && !opts.zeroMeansFree) errs.push('Cost is 0. If this item really was free, tick "Zero means free". If you don\'t know the cost, leave the cell blank.');
      else costCents = c.cents;
    }
    const ext = get("external_key");
    const key = ext ? `key:${ext}` : code ? `item:${code}` : occurrence(counter, `row:${rowHash(fields, get)}`);
    if (ext && seenKey.has(key)) errs.push(`Your row ID "${ext}" appears more than once in this file.`);
    seenKey.add(key);
    const what = [get("brand"), name].filter(Boolean).join(" ") || "Item";
    const detail = [get("size"), get("color")].filter(Boolean).join(" / ");
    prepared.push({
      row: r.row, key, keyKind: "inventory", error: errs.length ? errs.join(" ") : undefined,
      summary: `${quantity > 1 ? `${quantity} × ` : ""}${what}${detail ? `, ${detail}` : ""}${code ? ` as ${code}` : ""}${shelf ? ` on ${shelf}` : ""}`,
      data: errs.length ? undefined : { mode, itemSeq: seq, itemId, name, brand: get("brand"), model: get("model"), category: get("category"), subcategory: get("subcategory"), upc: get("upc"), size: get("size"), color: get("color"), condition, defects: get("defects"), notes: get("notes"), shelf, lotId, quantity, costCents },
    });
  }
  return { prepared, notes, shelves };
}

async function commitInventoryRow(tx: Tx, d: InvRow, c: { batchId: string; row: number; userId: string | null; opts: ImportOptions; shelves: Map<string, string>; products: Map<string, string>; variants: Map<string, string>; created: Record<string, number> }) {
  const made: { entity: string; id: string }[] = [];
  const cacheWrites: (() => void)[] = [];
  let locationId: string | null = null;
  if (d.shelf) {
    locationId = c.shelves.get(d.shelf) ?? null;
    if (!locationId) {
      if (!c.opts.createShelves) throw new UserError(`Shelf "${d.shelf}" doesn't exist yet.`);
      locationId = (await tx`insert into locations (code, kind) values (${d.shelf}, 'bin') returning id`)[0].id as string;
      made.push({ entity: "location", id: locationId });
      const id = locationId; cacheWrites.push(() => c.shelves.set(d.shelf, id));
    }
  }
  const pKey = [d.brand, d.name, d.model].map((s) => s.toLowerCase()).join("\u001f");
  let productId = c.products.get(pKey) ?? null;
  if (!productId) {
    productId = (await tx`select id from products where lower(name) = lower(${d.name}) and lower(coalesce(brand, '')) = lower(${d.brand}) and lower(coalesce(model, '')) = lower(${d.model}) and not archived order by created_at limit 1`)[0]?.id ?? null;
    if (!productId) {
      productId = (await tx`insert into products (name, brand, model, category, subcategory, upc) values (${d.name}, ${d.brand || null}, ${d.model || null}, ${d.category || null}, ${d.subcategory || null}, ${d.upc || null}) returning id`)[0].id as string;
      made.push({ entity: "product", id: productId });
    }
    const id = productId; cacheWrites.push(() => c.products.set(pKey, id));
  }
  let variantId: string | null = null;
  if (d.size || d.color) {
    const vKey = [productId, d.size.toLowerCase(), d.color.toLowerCase()].join("\u001f");
    variantId = c.variants.get(vKey) ?? null;
    if (!variantId) {
      variantId = (await tx`select id from variants where product_id = ${productId} and lower(size) = lower(${d.size}) and lower(color) = lower(${d.color}) and pattern = '' and material = '' and style = '' limit 1`)[0]?.id ?? null;
      if (!variantId) {
        variantId = (await tx`insert into variants (product_id, size, color) values (${productId}, ${d.size}, ${d.color}) returning id`)[0].id as string;
        made.push({ entity: "variant", id: variantId });
      }
      const id = variantId; cacheWrites.push(() => c.variants.set(vKey, id));
    }
  }
  let items: { id: string; item_code: string }[];
  if (d.mode === "label") {
    // a preprinted label becomes a real item; its number stays exactly what is printed on it
    items = await tx<{ id: string; item_code: string }[]>`
      update items set product_id = ${productId}, variant_id = ${variantId}, lot_id = ${d.lotId}, condition = ${d.condition}, defects = ${d.defects || null},
             notes = ${d.notes || null}, location_id = ${locationId}, status = 'in_stock', received_at = now()
      where id = ${d.itemId} and status = 'reserved_label' returning id, item_code`;
    if (!items.length) throw new UserError(`${fmtCode("ITM", d.itemSeq!)} was just used by someone else.`);
  } else if (d.mode === "claim") {
    await tx`select app.claim_item_seq(${d.itemSeq})`;
    items = await tx<{ id: string; item_code: string }[]>`
      insert into items (item_seq, product_id, variant_id, lot_id, condition, defects, notes, location_id, status, created_by, received_at)
      values (${d.itemSeq}, ${productId}, ${variantId}, ${d.lotId}, ${d.condition}, ${d.defects || null}, ${d.notes || null}, ${locationId}, 'in_stock', ${c.userId}, now())
      returning id, item_code`;
  } else {
    items = await createItems(tx, { count: d.quantity, productId, variantId, lotId: d.lotId, condition: d.condition, locationId, userId: c.userId });
    if (d.defects || d.notes) await tx`update items set defects = ${d.defects || null}, notes = ${d.notes || null} where id = any(${items.map((i) => i.id)}::uuid[])`;
  }
  if (d.costCents !== null) for (const it of items) await setItemCost(tx, it.id, d.costCents, c.opts.costsAre ?? "verified", c.userId);
  for (const it of items) made.push({ entity: d.mode === "label" ? "item_label" : "item", id: it.id });
  await tx`insert into import_batch_entities (batch_id, kind, row_number, entity, entity_id)
           select ${c.batchId}::uuid, 'inventory', ${c.row}::int, e, i from unnest(${made.map((m) => m.entity)}::text[], ${made.map((m) => m.id)}::uuid[]) as t(e, i)`;
  if (d.lotId) await tx`select app.sync_lot_received(${d.lotId})`;
  return { items, made, cacheWrites };
}

// ---------- purchases ----------

type PurRow = { supplier: string; date: string | null; merchandise: number | null; shipping: number; tax: number; discounts: number; quantity: number | null; payment: string; notes: string; order: string };

function preparePurchases(parsed: ParsedCsv, mapping: Mapping, opts: ImportOptions): Prepared<PurRow>[] {
  const counter = new Map<string, number>(), seen = new Set<string>();
  return parsed.rows.map((r) => {
    const get = reader(mapping, r.cells);
    const errs: string[] = [];
    let date: string | null = null;
    if (get("date")) { const d = parseDate(get("date"), opts.dateStyle); if (d.ok) date = d.ymd; else errs.push(d.error); }
    const amount = (field: string, label: string) => { const m = parseMoney(get(field), label); if (!m.ok) { errs.push(m.error); return null; } return m.cents; };
    const merchandise = amount("merchandise", "Merchandise cost");
    if (merchandise === 0 && !opts.zeroMeansFree) errs.push('Merchandise cost is 0. If this haul really was free, tick "Zero means free". If you don\'t know what it cost, leave the cell blank.');
    const shipping = amount("shipping", "Shipping") ?? 0, tax = amount("tax", "Tax") ?? 0, discounts = amount("discounts", "Discounts") ?? 0;
    if (merchandise !== null && discounts > merchandise + shipping + tax) errs.push("The discount is larger than everything else on this purchase added together.");
    let quantity: number | null = null;
    if (get("quantity")) { quantity = wholeNumber(get("quantity")); if (quantity === null) errs.push(`Quantity "${get("quantity")}" needs to be a whole number.`); }
    const supplier = get("supplier"), order = get("order_number");
    const key = order ? `order:${supplier.toLowerCase()}|${order.toLowerCase()}` : occurrence(counter, `row:${rowHash(FIELDS.purchases, get)}`);
    if (order && seen.has(key)) errs.push(`Order number "${order}" appears more than once in this file.`);
    seen.add(key);
    return {
      row: r.row, key, keyKind: "purchases", error: errs.length ? errs.join(" ") : undefined,
      summary: `${supplier || "Purchase"}${date ? ` on ${date}` : ""}${merchandise === null ? ", cost not known yet" : ""}${order ? ` (order ${order})` : ""}`,
      data: errs.length ? undefined : { supplier, date, merchandise, shipping, tax, discounts, quantity, payment: get("payment_method"), notes: get("notes"), order },
    };
  });
}

async function commitPurchaseRow(tx: Tx, d: PurRow, c: { batchId: string; row: number; userId: string | null; opts: ImportOptions; suppliers: Map<string, string> }) {
  const made: { entity: string; id: string }[] = [];
  const cacheWrites: (() => void)[] = [];
  let supplierId: string | null = null;
  if (d.supplier) {
    const k = d.supplier.toLowerCase();
    supplierId = c.suppliers.get(k) ?? (await tx`select id from suppliers where lower(name) = ${k} limit 1`)[0]?.id ?? null;
    if (!supplierId) {
      supplierId = (await tx`insert into suppliers (name) values (${d.supplier}) returning id`)[0].id as string;
      made.push({ entity: "supplier", id: supplierId });
    }
    const id = supplierId; cacheWrites.push(() => c.suppliers.set(k, id));
  }
  const notes = [d.notes, d.order ? `Order number: ${d.order}` : ""].filter(Boolean).join("\n") || null;
  const basis = d.merchandise === null ? "unknown" : c.opts.costsAre ?? "verified";
  const lot = (await tx`
    insert into purchase_lots (supplier_id, purchase_date, merchandise_cents, shipping_cents, tax_cents, discount_cents, qty_purchased, payment_method, cost_basis, notes, created_by)
    values (${supplierId}, ${d.date}, ${d.merchandise}, ${d.shipping}, ${d.tax}, ${d.discounts}, ${d.quantity}, ${d.payment || null}, ${basis}, ${notes}, ${c.userId})
    returning id, lot_code`)[0];
  made.push({ entity: "purchase_lot", id: lot.id });
  await tx`insert into import_batch_entities (batch_id, kind, row_number, entity, entity_id)
           select ${c.batchId}::uuid, 'purchases', ${c.row}::int, e, i from unnest(${made.map((m) => m.entity)}::text[], ${made.map((m) => m.id)}::uuid[]) as t(e, i)`;
  return { lot: lot as unknown as { id: string; lot_code: string }, made, cacheWrites };
}

// ---------- sales ----------

type SaleRow = { itemId: string; itemCode: string; prevStatus: string; channelId: string; ymd: string; price: number; discount: number; shipCharged: number; mFee: number | null; pFee: number | null; shipCost: number; order: string; buyer: string };

async function prepareSales(tx: Tx, parsed: ParsedCsv, mapping: Mapping, opts: ImportOptions): Promise<Prepared<SaleRow>[]> {
  const channels = await tx<{ id: string; key: string; name: string }[]>`select id, key, name from channels`;
  const byName = new Map<string, { id: string; key: string }>();
  for (const ch of channels) for (const n of [ch.key, ch.name, ch.name.replace(/\s*\(.*\)\s*$/, "")]) byName.set(norm(n), ch);
  const fallback = opts.defaultChannelId ? channels.find((ch) => ch.id === opts.defaultChannelId) ?? null : null;
  if (opts.defaultChannelId && !fallback) throw new UserError("That selling place wasn't found.");
  const seqs = parsed.rows.map((r) => parseItemNumber(reader(mapping, r.cells)("item_number"))).filter((n): n is number => n !== null);
  const items = new Map<number, { id: string; status: string; open: boolean }>();
  for (let i = 0; i < seqs.length; i += 1000) {
    const rows = await tx<{ id: string; item_seq: number; status: string; open: boolean }[]>`
      select i.id, i.item_seq, i.status, exists (select 1 from sales s where s.item_id = i.id and s.status in ('completed','partially_refunded')) as open
      from items i where i.item_seq = any(${seqs.slice(i, i + 1000)}::bigint[])`;
    for (const r of rows) items.set(Number(r.item_seq), r);
  }
  const seenItem = new Set<number>();
  return parsed.rows.map((r) => {
    const get = reader(mapping, r.cells);
    const errs: string[] = [];
    const rawNum = get("item_number");
    const seq = parseItemNumber(rawNum);
    const code = seq ? fmtCode("ITM", seq) : rawNum;
    const item = seq ? items.get(seq) : undefined;
    if (!rawNum) errs.push("Add the item number.");
    else if (!seq) errs.push(`"${rawNum}" isn't an item number. They look like ITM-000123.`);
    else if (!item) errs.push(`${code} isn't in the system. Add the item first, then import its sale.`);
    else if (seenItem.has(seq)) errs.push(`${code} appears more than once in this file. One item can only be sold once.`);
    else if (item.open || item.status === "sold" || item.status === "shipped") errs.push(`${code} is already sold. It can't be sold twice.`);
    else if (["reserved_label", "donated", "disposed", "removed"].includes(item.status)) errs.push(`${code} isn't available to sell (${item.status.replace("_", " ")}).`);
    if (seq) seenItem.add(seq);
    const where = get("where_sold");
    const channel = where ? byName.get(norm(where)) ?? null : fallback;
    if (where && !channel) errs.push(`"${where}" isn't one of the places you sell. Check the spelling against Where I Sell.`);
    if (!where && !channel) errs.push("This row doesn't say where it sold.");
    let day = "";
    if (!get("sold_date")) errs.push("Add the date it sold.");
    else { const d = parseDate(get("sold_date"), opts.dateStyle); if (d.ok) day = d.ymd; else errs.push(d.error); }
    const amount = (field: string, label: string) => { const m = parseMoney(get(field), label); if (!m.ok) { errs.push(m.error); return null; } return m.cents; };
    const price = amount("price", "Sale price");
    if (price === null && get("price") === "") errs.push("Add the sale price.");
    const discount = amount("discount", "Discount") ?? 0;
    if (price !== null && discount > price) errs.push("The discount is larger than the price.");
    const shipCharged = amount("shipping_charged", "Shipping the buyer paid") ?? 0;
    const mFee = amount("marketplace_fee", "Marketplace fee"), pFee = amount("processing_fee", "Processing fee");
    const shipCost = amount("shipping_cost", "Shipping you paid") ?? 0;
    const order = get("order_number");
    return {
      row: r.row, key: order ? `${order.toLowerCase()}|${code}` : `|${code}|${day}`, keyKind: `sales:${channel?.key ?? "unknown"}`,
      error: errs.length ? errs.join(" ") : undefined,
      summary: `${code} sold${day ? ` ${day}` : ""}${order ? `, order ${order}` : ""}`,
      data: errs.length || !item || !channel || price === null ? undefined : { itemId: item.id, itemCode: code, prevStatus: item.status, channelId: channel.id, ymd: day, price, discount, shipCharged, mFee, pFee, shipCost, order, buyer: get("buyer") },
    };
  });
}

async function commitSaleRow(tx: Tx, d: SaleRow, c: { batchId: string; row: number; userId: string | null; opts: ImportOptions }) {
  // noon UTC keeps the calendar day the same wherever in the US the business is
  const soldAt = new Date(`${d.ymd}T12:00:00Z`);
  const r = await recordSale(tx, {
    itemId: d.itemId, channelId: d.channelId, soldAt, grossCents: d.price, discountCents: d.discount, shippingChargedCents: d.shipCharged,
    marketplaceFeeCents: d.mFee, processingFeeCents: d.pFee, shippingCostCents: d.shipCost, externalRef: d.order || null, userId: c.userId,
    order: { externalOrderId: d.order || null, buyer: d.buyer || null },
  });
  const made: { entity: string; id: string; meta: Record<string, unknown> }[] = [{ entity: "sale", id: r.saleId, meta: { item_id: d.itemId, prev_status: d.prevStatus } }];
  // an order made in this same transaction carries this transaction's timestamp
  if (r.orderId && (await tx`select 1 from orders where id = ${r.orderId} and created_at = now()`).length
      && !(await tx`select 1 from import_batch_entities where batch_id = ${c.batchId} and entity = 'order' and entity_id = ${r.orderId}`).length)
    made.push({ entity: "order", id: r.orderId, meta: {} });
  if (c.opts.alreadyShipped) {
    if (r.orderId) await tx`update orders set status = 'shipped', shipped_at = ${soldAt} where id = ${r.orderId} and status = 'awaiting_fulfillment'`;
    await tx`update items set status = 'shipped' where id = ${d.itemId} and status = 'sold'`;
  }
  for (const m of made) await tx`insert into import_batch_entities (batch_id, kind, row_number, entity, entity_id, meta) values (${c.batchId}, 'sales', ${c.row}, ${m.entity}, ${m.id}, ${tx.json(m.meta as never)})`;
  return r;
}

// ---------- validate and commit ----------

async function prepare(tx: Tx, kind: ImportKind, parsed: ParsedCsv, mapping: Mapping, opts: ImportOptions) {
  checkRequired(kind, mapping, parsed, opts);
  if (kind === "inventory") { const p = await prepareInventory(tx, parsed, mapping, opts); return { prepared: p.prepared as Prepared<unknown>[], notes: p.notes, shelves: p.shelves }; }
  if (kind === "purchases") return { prepared: preparePurchases(parsed, mapping, opts) as Prepared<unknown>[], notes: [] as string[], shelves: new Map<string, string>() };
  return { prepared: (await prepareSales(tx, parsed, mapping, opts)) as Prepared<unknown>[], notes: [] as string[], shelves: new Map<string, string>() };
}

/** Check every row without changing anything. */
export async function validateImport(tx: Tx, kind: ImportKind, parsed: ParsedCsv, mapping: Mapping, opts: ImportOptions = {}): Promise<ValidateResult> {
  const { prepared, notes } = await prepare(tx, kind, parsed, mapping, opts);
  const have = await existingKeys(tx, prepared);
  const errors: RowIssue[] = [], preview: RowPreview[] = [];
  let ready = 0, duplicates = 0, items = 0;
  for (const p of prepared) {
    const dup = have.has(`${p.keyKind}\u001f${p.key}`);
    if (dup) duplicates++;
    else if (p.error) errors.push({ row: p.row, message: p.error });
    else { ready++; items += kind === "inventory" ? (p.data as InvRow).quantity : 1; }
    if (preview.length < 100) preview.push({ row: p.row, status: dup ? "duplicate" : p.error ? "error" : "ready", message: dup ? "Already imported earlier, so it will be skipped." : p.error ?? p.summary });
  }
  const noun = kind === "inventory" ? "item" : kind === "purchases" ? "purchase" : "sale";
  return { total: prepared.length, ready, duplicates, failed: errors.length, errors, preview, notes: [...parsed.problems, ...notes], willCreate: `${items.toLocaleString()} ${noun}${items === 1 ? "" : "s"}` };
}

/**
 * Import the good rows. Each row is saved on its own: a bad row is reported with its row number and the rest still go in.
 * A row that was imported before (same idempotency key) is skipped and counted as a duplicate.
 */
export async function commitImport(tx: Tx, kind: ImportKind, a: { parsed: ParsedCsv; mapping: Mapping; opts?: ImportOptions; filename?: string | null; sha256?: string | null; userId?: string | null }): Promise<CommitResult> {
  const opts = a.opts ?? {};
  const { prepared, shelves } = await prepare(tx, kind, a.parsed, a.mapping, opts);
  const mapping = Object.fromEntries(Object.entries(a.mapping).filter(([k, v]) => v && (opts.allowCost || k !== "cost")));
  const batchId = await startImport(tx, { kind, filename: a.filename, sha256: a.sha256, mapping: { columns: mapping, options: { ...opts, allowCost: undefined } }, userId: a.userId });
  await tx`select set_config('app.move_reason', 'import', true)`;
  const errors: RowIssue[] = [];
  const created: Record<string, number> = {};
  const bump = (k: string, n = 1) => { created[k] = (created[k] ?? 0) + n; };
  let imported = 0, duplicates = 0, firstCode: string | null = null, lastCode: string | null = null;
  const caches = { products: new Map<string, string>(), variants: new Map<string, string>(), suppliers: new Map<string, string>() };
  const userId = a.userId ?? null;
  const already = await existingKeys(tx, prepared); // keys from earlier imports; repeats inside this file are caught row by row
  for (const p of prepared) {
    // a row imported earlier is a duplicate even if it would now fail a check (for example "that item number is in use": by this very row)
    if (already.has(`${p.keyKind}\u001f${p.key}`)) { duplicates++; continue; }
    if (p.error || !p.data) { errors.push({ row: p.row, message: p.error ?? "This row couldn't be read." }); continue; }
    try {
      const after = (await tx.savepoint(async (sp) => {
        const todo: (() => void)[] = [];
        const outcome = await importOnce(sp as unknown as Tx, p.keyKind, p.key, batchId, async () => {
          if (kind === "inventory") {
            const r = await commitInventoryRow(sp as unknown as Tx, p.data as InvRow, { batchId, row: p.row, userId, opts, shelves, ...caches, created });
            todo.push(...r.cacheWrites, () => {
              for (const m of r.made) bump(m.entity === "item_label" ? "item" : m.entity);
              firstCode ??= r.items[0].item_code; lastCode = r.items[r.items.length - 1].item_code;
            });
            return { entity: "item", id: r.items[0].id };
          }
          if (kind === "purchases") {
            const r = await commitPurchaseRow(sp as unknown as Tx, p.data as PurRow, { batchId, row: p.row, userId, opts, suppliers: caches.suppliers });
            todo.push(...r.cacheWrites, () => { for (const m of r.made) bump(m.entity); firstCode ??= r.lot.lot_code; lastCode = r.lot.lot_code; });
            return { entity: "purchase_lot", id: r.lot.id };
          }
          const r = await commitSaleRow(sp as unknown as Tx, p.data as SaleRow, { batchId, row: p.row, userId, opts });
          todo.push(() => bump("sale"));
          return { entity: "sale", id: r.saleId };
        });
        return { outcome, todo };
      })) as unknown as { outcome: "imported" | "duplicate"; todo: (() => void)[] };
      if (after.outcome === "duplicate") duplicates++;
      else { imported++; for (const f of after.todo) f(); }
    } catch (e) {
      errors.push({ row: p.row, message: friendly(e) });
    }
  }
  await finishImport(tx, batchId, { total: prepared.length, imported, duplicates, failed: errors.length, errors });
  return { batchId, total: prepared.length, imported, duplicates, failed: errors.length, errors, created, firstCode, lastCode };
}

// ---------- history and rollback ----------

export type BatchRow = { id: string; kind: string; filename: string | null; rows_total: number; rows_imported: number; rows_skipped_duplicate: number; rows_failed: number; status: string; created_at: Date; created_by_name: string | null; errors: RowIssue[] };

export async function importHistory(tx: Tx, limit = 30): Promise<BatchRow[]> {
  return tx<BatchRow[]>`
    select b.id, b.kind, b.filename, b.rows_total, b.rows_imported, b.rows_skipped_duplicate, b.rows_failed, b.status, b.created_at, b.errors,
           (select coalesce(nullif(p.display_name, ''), p.email) from profiles p where p.user_id = b.created_by) as created_by_name
    from import_batches b order by b.created_at desc limit ${limit}`;
}
export async function getBatch(tx: Tx, id: string): Promise<BatchRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return (await tx<BatchRow[]>`
    select b.id, b.kind, b.filename, b.rows_total, b.rows_imported, b.rows_skipped_duplicate, b.rows_failed, b.status, b.created_at, b.errors,
           (select coalesce(nullif(p.display_name, ''), p.email) from profiles p where p.user_id = b.created_by) as created_by_name
    from import_batches b where b.id = ${id}`)[0] ?? null;
}

export type RollbackResult = { done: true; summary: string } | { done: false; blockers: { what: string; why: string }[] };

/**
 * Undo an import. Nothing is undone unless everything can be: if any row has been built on since (sold, photographed,
 * moved, refunded), the result lists what is in the way and nothing changes.
 * Items are never deleted. Rolled-back items are marked "removed" and their numbers are never used again.
 */
export async function rollbackImport(tx: Tx, batchId: string): Promise<RollbackResult> {
  const batch = (await tx`select id, kind, status, created_at from import_batches where id = ${batchId} for update`)[0];
  if (!batch) throw new UserError("That import wasn't found.");
  if (batch.status === "rolled_back") throw new UserError("That import was already rolled back.");
  if (!(await tx`select app.is_admin() as ok`)[0].ok) throw new UserError("Only the owner or a partner can roll back an import.");
  const ents = await tx<{ entity: string; entity_id: string; meta: Record<string, string | null> }[]>`select entity, entity_id, meta from import_batch_entities where batch_id = ${batchId} order by id`;
  const ids = (e: string) => ents.filter((x) => x.entity === e).map((x) => x.entity_id);
  const blockers: { what: string; why: string }[] = [];
  let summary: string;

  if (batch.kind === "inventory") {
    const itemIds = [...ids("item"), ...ids("item_label")];
    const rows = itemIds.length ? await tx<{ id: string; item_code: string; status: string; lot_id: string | null; sales: number; photos: number; moves: number; listings: number }[]>`
      select i.id, i.item_code, i.status, i.lot_id,
             (select count(*)::int from order_lines s where s.item_id = i.id) as sales,
             (select count(*)::int from photos p where p.item_id = i.id) as photos,
             (select count(*)::int from item_movements m where m.item_id = i.id and m.moved_at > (select b.created_at from import_batches b where b.id = ${batchId})) as moves,
             (select count(*)::int from listings l where l.item_id = i.id) as listings
      from items i where i.id = any(${itemIds}::uuid[]) order by i.item_seq` : [];
    for (const r of rows) {
      if (r.status === "removed") continue;
      const why = r.sales ? "it has a sale" : r.photos ? `it has ${r.photos} photo${r.photos === 1 ? "" : "s"}` : r.listings ? "it has a listing" : r.moves ? "it was moved after the import" : r.status !== "in_stock" ? `it is now marked ${r.status.replace(/_/g, " ")}` : null;
      if (why) blockers.push({ what: r.item_code, why });
    }
    if (blockers.length) return { done: false, blockers };
    const live = rows.filter((r) => r.status !== "removed");
    if (live.length) {
      await tx`select set_config('app.move_reason', 'import_rollback', true)`;
      await tx`update items set status = 'removed', location_id = null where id = any(${live.map((r) => r.id)}::uuid[])`;
      for (const lot of new Set(live.map((r) => r.lot_id).filter((l): l is string => !!l))) await tx`select app.sync_lot_received(${lot})`;
    }
    summary = `${live.length.toLocaleString()} item${live.length === 1 ? "" : "s"} marked removed. Their numbers are retired and won't be used again.`;
  } else if (batch.kind === "purchases") {
    const lotIds = ids("purchase_lot");
    const rows = lotIds.length ? await tx<{ id: string; lot_code: string; items: number; docs: number }[]>`
      select l.id, l.lot_code, (select count(*)::int from items i where i.lot_id = l.id) as items, (select count(*)::int from documents d where d.lot_id = l.id) as docs
      from purchase_lots l where l.id = any(${lotIds}::uuid[]) order by l.lot_seq` : [];
    for (const r of rows) {
      if (r.items) blockers.push({ what: r.lot_code, why: `${r.items} item${r.items === 1 ? " is" : "s are"} attached to it` });
      else if (r.docs) blockers.push({ what: r.lot_code, why: "a receipt is attached to it" });
    }
    if (blockers.length) return { done: false, blockers };
    if (rows.length) await tx`delete from purchase_lots where id = any(${rows.map((r) => r.id)}::uuid[])`;
    summary = `${rows.length.toLocaleString()} purchase${rows.length === 1 ? "" : "s"} removed.`;
  } else if (batch.kind === "sales") {
    const sales = ents.filter((e) => e.entity === "sale");
    const rows = sales.length ? await tx<{ id: string; status: string; item_id: string; item_code: string; item_status: string; refunds: number }[]>`
      select s.id, s.status, s.item_id, i.item_code, i.status as item_status, (select count(*)::int from refunds r where r.sale_id = s.id) as refunds
      from sales s join items i on i.id = s.item_id where s.id = any(${sales.map((s) => s.entity_id)}::uuid[])` : [];
    for (const r of rows) {
      if (r.status === "canceled") continue;
      if (r.refunds || r.status !== "completed") blockers.push({ what: r.item_code, why: "its sale has a refund recorded" });
    }
    if (blockers.length) return { done: false, blockers };
    let n = 0;
    for (const r of rows) {
      if (r.status === "canceled") continue;
      const prev = sales.find((s) => s.entity_id === r.id)?.meta?.prev_status ?? "in_stock";
      await tx`update sales set status = 'canceled' where id = ${r.id}`;
      if (r.item_status === "sold" || r.item_status === "shipped") await tx`update items set status = ${prev}, sold_at = null where id = ${r.item_id}`;
      n++;
    }
    let orders = 0;
    for (const orderId of ids("order")) {
      if ((await tx`select 1 from sales where order_id = ${orderId} and status <> 'canceled'`).length) continue;
      orders += (await tx`delete from orders where id = ${orderId}`).count;
    }
    summary = `${n.toLocaleString()} sale${n === 1 ? "" : "s"} canceled and the item${n === 1 ? "" : "s"} put back as ${n === 1 ? "it was" : "they were"}.${orders ? ` ${orders} empty order${orders === 1 ? "" : "s"} removed.` : ""}`;
  } else {
    throw new UserError("This kind of import can't be rolled back from here.");
  }
  await tx`update import_batches set status = 'rolled_back' where id = ${batchId}`;
  await tx`delete from import_keys where batch_id = ${batchId}`; // frees the keys so the file can be imported again
  return { done: true, summary };
}

/** A CSV of what went wrong, to fix in the spreadsheet and import again. */
export function errorsCsv(errors: RowIssue[], parsed?: ParsedCsv): string {
  if (!parsed) return Papa.unparse({ fields: ["row", "problem"], data: errors.map((e) => [e.row, e.message]) });
  const byRow = new Map(parsed.rows.map((r) => [r.row, r.cells]));
  return Papa.unparse({ fields: ["row", "problem", ...parsed.headers], data: errors.map((e) => [e.row, e.message, ...parsed.headers.map((h) => byRow.get(e.row)?.[h] ?? "")]) });
}
