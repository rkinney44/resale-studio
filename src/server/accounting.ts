// Money that isn't a purchase: expenses, payouts, owner money, bank reconciliation, sales screens, reports, exports, audit trail.
// Profit is defined once, in src/server/reports.ts. The breakdowns here group the same v_sale_profit columns with the same
// arithmetic, and tests check that every breakdown adds back up to reports.summary.
import { createHash } from "crypto";
import Papa from "papaparse";
import { strToU8, zipSync } from "fflate";
import type { Tx } from "@/lib/db";
import { fmtCents, parseCents } from "@/lib/money";
import { classifyScan } from "@/lib/codes";
import { UserError, finishImport, importOnce, startImport, raiseException, resolveException, recordAdjustment, type AdjustmentKind } from "@/server/core";
import { cashSummary, completenessOf, inventorySnapshot, marketplaceReconciliation, periodFor, receivables, salesTaxSummary, summary, tzDayStart, tzToday, writeOffsByKind, type Completeness, type Period, type Summary } from "@/server/reports";
import { fmtDate, todayISO, tz as tzName } from "@/lib/time";
import { isIsoDate } from "@/server/purchases";

const clean = (s: string | null | undefined) => { const v = (s ?? "").trim().replace(/\s+/g, " "); return v === "" ? null : v; };
const n = (v: unknown) => Number(v ?? 0);
const zone = () => tzName();

// ---------- periods ----------

export type PeriodKind = "today" | "week" | "month" | "year" | "all" | "custom";
export const PERIOD_LABELS: Record<PeriodKind, string> = { today: "Today", week: "Last 7 days", month: "This month", year: "This year", all: "All time", custom: "Custom" };
/** A moment as its calendar date (YYYY-MM-DD) in the business time zone. */
const ymd = (d: Date) => todayISO(d);
/** The instant a typed calendar date begins in the business time zone; plus = days to add. */
const localDate = (s: string, plus = 0) => { const [y, m, d] = s.split("-").map(Number); return tzDayStart(y, m - 1, d + plus); };

// ---------- paging ----------

export type Page<T> = { rows: T[]; total: number; page: number; pageSize: number; pages: number };
export type PageOpts = { page?: number | string | null; pageSize?: number | null };
/** Page numbers start at 1. Totals are counted in the database, so nothing is silently cut off. */
export function pageArgs(o: PageOpts | undefined, def = 50): { page: number; pageSize: number; offset: number } {
  const pageSize = Math.min(Math.max(Math.trunc(Number(o?.pageSize ?? def)) || def, 1), 200);
  const page = Math.max(Math.trunc(Number(o?.page ?? 1)) || 1, 1);
  return { page, pageSize, offset: (page - 1) * pageSize };
}
/** Once the total is known, a page number past the end becomes the last page (so an old link never shows an empty list). */
export function fit(a: { page: number; pageSize: number; offset: number }, total: number) {
  const last = Math.max(1, Math.ceil(total / a.pageSize));
  if (a.page > last) { a.page = last; a.offset = (last - 1) * a.pageSize; }
  return a;
}
export function pageOf<T>(rows: T[], total: number, a: { page: number; pageSize: number }): Page<T> {
  return { rows, total, page: a.page, pageSize: a.pageSize, pages: Math.max(1, Math.ceil(total / a.pageSize)) };
}

/** Work out the reporting period from page parameters. Custom dates are inclusive on both ends as she types them. */
export function resolvePeriod(sp: { period?: string; from?: string; to?: string }, now = new Date()): { kind: PeriodKind; period: Period; label: string; from: string; to: string } {
  const kind = (["today", "week", "month", "year", "all", "custom"].includes(sp.period ?? "") ? sp.period : "month") as PeriodKind;
  if (kind === "custom" && isIsoDate(sp.from) && isIsoDate(sp.to) && sp.from <= sp.to) {
    const from = localDate(sp.from), end = localDate(sp.to, 1);
    return { kind, period: { from, to: end }, label: `${fmtDate(sp.from)} to ${fmtDate(sp.to)}`, from: sp.from, to: sp.to };
  }
  const k = kind === "custom" ? "month" : kind;
  const p = periodFor(k, now);
  const last = new Date((p.to as Date).getTime() - 1);
  return { kind: k, period: p, label: PERIOD_LABELS[k], from: k === "all" ? "" : ymd(p.from as Date), to: ymd(last) };
}

// ---------- expenses ----------

export const EXPENSE_CATEGORIES = [
  { key: "packaging", label: "Packaging" }, { key: "shipping_supplies", label: "Shipping supplies" }, { key: "advertising", label: "Advertising" },
  { key: "equipment", label: "Equipment" }, { key: "software", label: "Software and subscriptions" }, { key: "storage", label: "Storage" },
  { key: "labor", label: "Help and labor" }, { key: "other", label: "Other" },
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number]["key"];
export const categoryLabel = (k: string) => EXPENSE_CATEGORIES.find((c) => c.key === k)?.label ?? k;

export type ExpenseInput = { spentOn: string; category: string; amountCents: number | null; vendor?: string | null; note?: string | null };
function checkExpense(a: ExpenseInput) {
  if (!isIsoDate(a.spentOn)) throw new UserError("Choose the date you paid this.");
  if (!EXPENSE_CATEGORIES.some((c) => c.key === a.category)) throw new UserError("Choose what kind of expense this is.");
  if (a.amountCents === null || !Number.isSafeInteger(a.amountCents) || a.amountCents < 0) throw new UserError("Enter the amount.");
}
export async function createExpense(tx: Tx, a: ExpenseInput, userId?: string | null): Promise<string> {
  checkExpense(a);
  return (await tx`insert into expenses (spent_on, category, amount_cents, vendor, note, created_by) values (${a.spentOn}::date, ${a.category}, ${a.amountCents}, ${clean(a.vendor)}, ${clean(a.note)}, ${userId ?? null}) returning id`)[0].id;
}
export async function updateExpense(tx: Tx, id: string, a: ExpenseInput) {
  checkExpense(a);
  if (!(await tx`update expenses set spent_on = ${a.spentOn}::date, category = ${a.category}, amount_cents = ${a.amountCents}, vendor = ${clean(a.vendor)}, note = ${clean(a.note)} where id = ${id} returning id`).length) throw new UserError("Expense not found.");
}
async function unmatchBank(tx: Tx, kind: string, id: string) {
  await tx`update bank_transactions set matched_kind = null, matched_id = null, match_split = false, match_reason = null where matched_kind = ${kind} and matched_id = ${id}`;
}
export async function deleteExpense(tx: Tx, id: string) {
  await unmatchBank(tx, "expense", id);
  if (!(await tx`delete from expenses where id = ${id} returning id`).length) throw new UserError("Expense not found.");
}
export type ExpenseRow = { id: string; spent_on: string; category: string; amount_cents: number; vendor: string | null; note: string | null };
/** One page of expenses, newest first, with the full count and total. Filters run in the database. */
export async function listExpensesPage(tx: Tx, o: PageOpts & { q?: string | null; category?: string | null; from?: string | null; to?: string | null } = {}): Promise<Page<ExpenseRow> & { totalCents: number }> {
  const a = pageArgs(o); const q = clean(o.q);
  const where = tx`where true
    ${q ? tx`and (vendor ilike ${"%" + q + "%"} or note ilike ${"%" + q + "%"})` : tx``}
    ${o.category && EXPENSE_CATEGORIES.some((c) => c.key === o.category) ? tx`and category = ${o.category}` : tx``}
    ${isIsoDate(o.from) ? tx`and spent_on >= ${o.from}::date` : tx``} ${isIsoDate(o.to) ? tx`and spent_on <= ${o.to}::date` : tx``}`;
  const c = (await tx`select count(*)::int as n, coalesce(sum(amount_cents),0)::bigint as cents from expenses ${where}`)[0];
  fit(a, c.n as number);
  const rows = await tx<ExpenseRow[]>`select id, spent_on::text as spent_on, category, amount_cents, vendor, note from expenses ${where}
    order by spent_on desc, created_at desc, id limit ${a.pageSize} offset ${a.offset}`;
  return { ...pageOf([...rows], c.n as number, a), totalCents: n(c.cents) };
}
/** Every expense (optionally for a period). Kept for callers that need them all; screens use listExpensesPage. */
export async function listExpenses(tx: Tx, p?: Period | null) {
  const where = p ? tx`where spent_on >= (${new Date(p.from)} at time zone ${zone()})::date and spent_on < (${new Date(p.to)} at time zone ${zone()})::date` : tx``;
  return tx<ExpenseRow[]>`
    select id, spent_on::text as spent_on, category, amount_cents, vendor, note from expenses ${where} order by spent_on desc, created_at desc`;
}
export async function expensesByCategory(tx: Tx, p: Period) {
  const rows = await tx`select category, coalesce(sum(amount_cents),0)::bigint as cents, count(*)::int as n from expenses
    where spent_on >= (${new Date(p.from)} at time zone ${zone()})::date and spent_on < (${new Date(p.to)} at time zone ${zone()})::date group by category`;
  return EXPENSE_CATEGORIES.map((c) => { const r = rows.find((x) => x.category === c.key); return { key: c.key, label: c.label, cents: n(r?.cents), count: (r?.n as number) ?? 0 }; });
}

// ---------- payouts ----------

export type PayoutInput = { paidOn: string; amountCents: number | null; channelId?: string | null; externalRef?: string | null; note?: string | null };
function checkPayout(a: PayoutInput) {
  if (!isIsoDate(a.paidOn)) throw new UserError("Choose the date the money arrived.");
  if (a.amountCents === null || !Number.isSafeInteger(a.amountCents) || a.amountCents === 0) throw new UserError("Enter the amount that arrived.");
}
export async function createPayout(tx: Tx, a: PayoutInput): Promise<string> {
  checkPayout(a);
  const ref = clean(a.externalRef);
  if (ref && a.channelId && (await tx`select 1 from payouts where channel_id = ${a.channelId} and external_ref = ${ref}`).length) throw new UserError("A payout with that reference is already recorded for this marketplace.");
  return (await tx`insert into payouts (channel_id, paid_on, amount_cents, external_ref, note) values (${a.channelId || null}, ${a.paidOn}::date, ${a.amountCents}, ${ref}, ${clean(a.note)}) returning id`)[0].id;
}
export async function updatePayout(tx: Tx, id: string, a: PayoutInput) {
  checkPayout(a);
  const ref = clean(a.externalRef);
  if (ref && a.channelId && (await tx`select 1 from payouts where channel_id = ${a.channelId} and external_ref = ${ref} and id <> ${id}`).length) throw new UserError("A payout with that reference is already recorded for this marketplace.");
  if (!(await tx`update payouts set channel_id = ${a.channelId || null}, paid_on = ${a.paidOn}::date, amount_cents = ${a.amountCents}, external_ref = ${ref}, note = ${clean(a.note)} where id = ${id} returning id`).length) throw new UserError("Payout not found.");
}
export async function deletePayout(tx: Tx, id: string) {
  await unmatchBank(tx, "payout", id);
  if (!(await tx`delete from payouts where id = ${id} returning id`).length) throw new UserError("Payout not found.");
}
export type PayoutRow = { id: string; paid_on: string; amount_cents: number; channel_id: string | null; channel_name: string | null; external_ref: string | null; note: string | null };
export async function listPayoutsPage(tx: Tx, o: PageOpts & { channelId?: string | null; q?: string | null } = {}): Promise<Page<PayoutRow> & { totalCents: number }> {
  const a = pageArgs(o); const q = clean(o.q);
  const where = tx`where true ${o.channelId === "none" ? tx`and p.channel_id is null` : o.channelId ? tx`and p.channel_id = ${o.channelId}` : tx``}
    ${q ? tx`and (p.note ilike ${"%" + q + "%"} or p.external_ref ilike ${"%" + q + "%"})` : tx``}`;
  const c = (await tx`select count(*)::int as n, coalesce(sum(p.amount_cents),0)::bigint as cents from payouts p ${where}`)[0];
  fit(a, c.n as number);
  const rows = await tx<PayoutRow[]>`select p.id, p.paid_on::text as paid_on, p.amount_cents, p.channel_id, c.name as channel_name, p.external_ref, p.note
    from payouts p left join channels c on c.id = p.channel_id ${where} order by p.paid_on desc, p.created_at desc, p.id limit ${a.pageSize} offset ${a.offset}`;
  return { ...pageOf([...rows], c.n as number, a), totalCents: n(c.cents) };
}
/** Every payout. Screens use listPayoutsPage. */
export async function listPayouts(tx: Tx) {
  return tx<PayoutRow[]>`
    select p.id, p.paid_on::text as paid_on, p.amount_cents, p.channel_id, c.name as channel_name, p.external_ref, p.note
    from payouts p left join channels c on c.id = p.channel_id order by p.paid_on desc, p.created_at desc`;
}

// ---------- owner money ----------

export type OwnerInput = { happenedOn: string; kind: string; amountCents: number | null; note?: string | null };
function checkOwner(a: OwnerInput) {
  if (!isIsoDate(a.happenedOn)) throw new UserError("Choose the date.");
  if (a.kind !== "contribution" && a.kind !== "withdrawal") throw new UserError("Choose whether you put money in or took money out.");
  if (a.amountCents === null || !Number.isSafeInteger(a.amountCents) || a.amountCents <= 0) throw new UserError("Enter an amount greater than zero.");
}
export async function createOwnerEntry(tx: Tx, a: OwnerInput): Promise<string> {
  checkOwner(a);
  return (await tx`insert into owner_equity (happened_on, kind, amount_cents, note) values (${a.happenedOn}::date, ${a.kind}, ${a.amountCents}, ${clean(a.note)}) returning id`)[0].id;
}
export async function updateOwnerEntry(tx: Tx, id: string, a: OwnerInput) {
  checkOwner(a);
  if (!(await tx`update owner_equity set happened_on = ${a.happenedOn}::date, kind = ${a.kind}, amount_cents = ${a.amountCents}, note = ${clean(a.note)} where id = ${id} returning id`).length) throw new UserError("Entry not found.");
}
export async function deleteOwnerEntry(tx: Tx, id: string) {
  await unmatchBank(tx, "owner_equity", id);
  if (!(await tx`delete from owner_equity where id = ${id} returning id`).length) throw new UserError("Entry not found.");
}
export type OwnerRow = { id: string; happened_on: string; kind: "contribution" | "withdrawal"; amount_cents: number; note: string | null };
export async function listOwnerEntriesPage(tx: Tx, o: PageOpts & { kind?: string | null } = {}): Promise<Page<OwnerRow>> {
  const a = pageArgs(o);
  const where = o.kind === "contribution" || o.kind === "withdrawal" ? tx`where kind = ${o.kind}` : tx``;
  const total = (await tx`select count(*)::int as n from owner_equity ${where}`)[0].n as number;
  fit(a, total);
  const rows = await tx<OwnerRow[]>`select id, happened_on::text as happened_on, kind, amount_cents, note from owner_equity ${where}
    order by happened_on desc, created_at desc, id limit ${a.pageSize} offset ${a.offset}`;
  return pageOf([...rows], total, a);
}
/** Every entry. Screens use listOwnerEntriesPage. */
export async function listOwnerEntries(tx: Tx) {
  return tx<OwnerRow[]>`
    select id, happened_on::text as happened_on, kind, amount_cents, note from owner_equity order by happened_on desc, created_at desc`;
}
export async function ownerTotals(tx: Tx) {
  const r = (await tx`select coalesce(sum(amount_cents) filter (where kind = 'contribution'),0)::bigint as put_in, coalesce(sum(amount_cents) filter (where kind = 'withdrawal'),0)::bigint as taken_out from owner_equity`)[0];
  return { putInCents: n(r.put_in), takenOutCents: n(r.taken_out), netCents: n(r.put_in) - n(r.taken_out) };
}

// ---------- bank and card CSV import ----------

export type BankMapping = { date: string; description: string; amount?: string | null; debit?: string | null; credit?: string | null; id?: string | null; /** the file shows money spent as a positive number (common on card statements) */ flip?: boolean };

export function parseCsv(text: string): { headers: string[]; rows: Record<string, string>[] } {
  const body = text.replace(/^﻿/, "");
  const r = Papa.parse<Record<string, string>>(body, { header: true, skipEmptyLines: "greedy", transformHeader: (h) => h.trim() });
  const headers = (r.meta.fields ?? []).filter((h) => h !== "");
  return { headers, rows: r.data };
}

/** Guess which column is which from the header names. She can change any of them before importing. */
export function detectMapping(headers: string[]): Partial<BankMapping> {
  const find = (...tests: RegExp[]) => { for (const t of tests) { const h = headers.find((x) => t.test(x.trim().toLowerCase())); if (h) return h; } return null; };
  const m: Partial<BankMapping> = {};
  const date = find(/^(posted|posting|post|transaction|trans\.?|effective)?[\s_]*date$/, /date/);
  const description = find(/^(description|memo|payee|details|merchant|name)$/, /description|memo|payee|details|merchant|narrative/);
  const amount = find(/^amount$/, /^(transaction[\s_]*)?amount/, /amount/);
  const debit = find(/^(debit|withdrawals?|money out|paid out|charges?)([\s_]*amount)?$/, /debit|withdrawal/);
  const credit = find(/^(credit|deposits?|money in|paid in|payments?)([\s_]*amount)?$/, /credit|deposit/);
  const id = find(/^(transaction|trans|reference|ref)[\s_.#]*(id|number|no\.?|#)$/, /^(id|fitid|reference|transaction id)$/);
  if (date) m.date = date;
  if (description) m.description = description;
  if (debit && credit && debit !== credit) { m.debit = debit; m.credit = credit; } else if (amount) m.amount = amount;
  if (id) m.id = id;
  return m;
}

function looksDayFirst(values: string[]): boolean {
  let firstBig = false, secondBig = false;
  for (const v of values) { const m = v.trim().match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}|\d{4})$/); if (m) { if (Number(m[1]) > 12) firstBig = true; if (Number(m[2]) > 12) secondBig = true; } }
  return firstBig && !secondBig;
}
/** Read a bank date into YYYY-MM-DD. Understands 2026-03-05, 3/5/2026, 3/5/26, 2026/03/05 and "Mar 5, 2026". */
export function parseBankDate(raw: string, dayFirst = false): string | null {
  const s = (raw ?? "").trim();
  let y: number, mo: number, d: number, m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?:[T\s].*)?$/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}|\d{4})(?:\s.*)?$/))) {
    const a = +m[1], b = +m[2]; y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    if (dayFirst) { d = a; mo = b; } else { mo = a; d = b; }
  } else if (/[a-z]{3}/i.test(s) && !Number.isNaN(Date.parse(s))) { const t = new Date(Date.parse(s)); y = t.getFullYear(); mo = t.getMonth() + 1; d = t.getDate(); }
  else return null;
  const iso = `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return isIsoDate(iso) && y >= 1990 && y <= 2100 ? iso : null;
}

export type BankRow = { line: number; ok: true; postedOn: string; description: string; amountCents: number; externalKey: string } | { line: number; ok: false; error: string };

/**
 * Turn CSV rows into bank lines with a stable identity. If the file has its own transaction id that is the key; otherwise the key is
 * a hash of account + date + amount + description + "which one of these in this file" (so two identical coffees on one day stay two lines,
 * and importing the same file again produces the same keys and adds nothing).
 */
export function normalizeBankRows(rows: Record<string, string>[], mapping: BankMapping, account: string): BankRow[] {
  if (!mapping.date || !mapping.description) throw new UserError("Choose which columns hold the date and the description.");
  const useSplit = !!(mapping.debit || mapping.credit);
  if (!useSplit && !mapping.amount) throw new UserError("Choose the amount column, or the money out and money in columns.");
  const dayFirst = looksDayFirst(rows.map((r) => r[mapping.date] ?? ""));
  const seen = new Map<string, number>(); const ids = new Set<string>();
  return rows.map((r, i): BankRow => {
    const line = i + 2; // header is line 1
    const postedOn = parseBankDate(r[mapping.date] ?? "", dayFirst);
    if (!postedOn) return { line, ok: false, error: `Couldn't read the date "${(r[mapping.date] ?? "").trim()}".` };
    let amount: number | null;
    if (useSplit) {
      const dRaw = mapping.debit ? (r[mapping.debit] ?? "").trim() : "", cRaw = mapping.credit ? (r[mapping.credit] ?? "").trim() : "";
      const dv = dRaw === "" ? 0 : parseCents(dRaw), cv = cRaw === "" ? 0 : parseCents(cRaw);
      if (dv === null || cv === null) return { line, ok: false, error: `Couldn't read the amount "${dRaw || cRaw}".` };
      if (dRaw === "" && cRaw === "") return { line, ok: false, error: "No amount on this line." };
      amount = Math.abs(cv) - Math.abs(dv);
    } else {
      const raw = (r[mapping.amount as string] ?? "").trim();
      amount = parseCents(raw);
      if (amount === null) return { line, ok: false, error: raw === "" ? "No amount on this line." : `Couldn't read the amount "${raw}".` };
      if (mapping.flip) amount = -amount;
    }
    const description = clean(r[mapping.description]) ?? "(no description)";
    const given = mapping.id ? clean(r[mapping.id]) : null;
    let externalKey: string;
    if (given && !ids.has(given)) { ids.add(given); externalKey = `id:${given}`; }
    else {
      const base = `${account}|${postedOn}|${amount}|${description.toLowerCase()}`;
      const k = seen.get(base) ?? 0; seen.set(base, k + 1);
      externalKey = "h:" + createHash("sha256").update(`${base}|${k}`).digest("hex").slice(0, 40);
    }
    return { line, ok: true, postedOn, description: description.slice(0, 500), amountCents: amount, externalKey };
  });
}

export type BankImportResult = { batchId: string; total: number; imported: number; duplicates: number; failed: number; errors: { line: number; error: string }[];
  /** lines that look like ones already imported under a different bank id: not added, waiting in the review list */ probableDuplicates: number };

/**
 * Import a bank or card CSV. Safe to run twice: the second time everything is recognized and nothing is added.
 * A line the bank has given a new id but that matches an existing line on account, date, amount and description
 * (a re-export) is neither added nor silently skipped: it goes to the review list as a "probable duplicate".
 */
export async function importBankCsv(tx: Tx, a: { account?: string | null; filename?: string | null; text: string; mapping: BankMapping; userId?: string | null }): Promise<BankImportResult> {
  const account = (clean(a.account) ?? "business").slice(0, 80);
  const { headers, rows } = parseCsv(a.text);
  if (!rows.length) throw new UserError("That file has no rows to import.");
  for (const col of [a.mapping.date, a.mapping.description, a.mapping.amount, a.mapping.debit, a.mapping.credit, a.mapping.id]) {
    if (col && !headers.includes(col)) throw new UserError(`The file has no column called "${col}".`);
  }
  const norm = normalizeBankRows(rows, a.mapping, account);
  const sha = createHash("sha256").update(a.text).digest("hex");
  const batchId = await startImport(tx, { kind: "bank_csv", filename: a.filename ?? null, sha256: sha, mapping: { account, ...a.mapping }, userId: a.userId });

  // what is already in this account on the same days: by key (a true repeat) and by date + amount + description (a probable repeat)
  const good = norm.filter((r): r is Extract<BankRow, { ok: true }> => r.ok);
  const tupleOf = (d: string, cents: number, desc: string) => `${d}|${cents}|${desc.trim().toLowerCase()}`;
  const haveKey = new Set<string>(); const freeLike = new Map<string, number>();
  if (good.length) {
    const dates = [...new Set(good.map((r) => r.postedOn))];
    for (const e of await tx`select posted_on::text as d, amount_cents, description, external_key from bank_transactions where account = ${account} and posted_on = any(${dates}::date[])`) {
      haveKey.add(e.external_key as string);
      const k = tupleOf(e.d as string, Number(e.amount_cents), e.description as string); freeLike.set(k, (freeLike.get(k) ?? 0) + 1);
    }
    for (const k of (await tx`select key from import_keys where kind = ${"bank:" + account} and key = any(${good.map((r) => r.externalKey)}::text[])`)) haveKey.add(k.key as string);
    // existing lines that this file accounts for by key are not available to explain a new-key line
    for (const r of good) if (haveKey.has(r.externalKey)) { const k = tupleOf(r.postedOn, r.amountCents, r.description); if ((freeLike.get(k) ?? 0) > 0) freeLike.set(k, (freeLike.get(k) as number) - 1); }
  }

  let imported = 0, duplicates = 0, probable = 0; const errors: { line: number; error: string }[] = [];
  for (const r of norm) {
    if (!r.ok) { errors.push({ line: r.line, error: r.error }); continue; }
    const like = tupleOf(r.postedOn, r.amountCents, r.description);
    if (!haveKey.has(r.externalKey) && (freeLike.get(like) ?? 0) > 0) {
      freeLike.set(like, (freeLike.get(like) as number) - 1);
      const exId = await raiseException(tx, { source: "bank_import", kind: "probable_duplicate", amountCents: r.amountCents, externalRef: r.externalKey, dedupeKey: `bankdup:${account}:${r.externalKey}`,
        summary: `"${r.description}" for ${fmtCents(r.amountCents)} on ${fmtDate(r.postedOn)} looks like a bank line that is already here (same account, date, amount and description), but the bank gave it a different id this time. It was not added.`,
        raw: { account, posted_on: r.postedOn, description: r.description, amount_cents: r.amountCents, external_key: r.externalKey, filename: a.filename ?? null, line: r.line, batch_id: batchId } });
      const st = (await tx`select status from finance_exceptions where id = ${exId}`)[0].status as string;
      if (st === "open") probable++; else duplicates++; // she already decided about this exact line
      continue;
    }
    const res = await importOnce(tx, `bank:${account}`, r.externalKey, batchId, async () => {
      const made = await tx`
        insert into bank_transactions (account, posted_on, description, amount_cents, external_key, import_batch_id)
        values (${account}, ${r.postedOn}::date, ${r.description}, ${r.amountCents}, ${r.externalKey}, ${batchId})
        on conflict (account, external_key) do nothing returning id`;
      return made.length ? { entity: "bank_transactions", id: made[0].id as string } : undefined;
    });
    if (res === "imported") imported++; else duplicates++;
  }
  // a line already present in the table but unknown to the import ledger counts as a duplicate too
  const really = (await tx`select count(*)::int as n from bank_transactions where import_batch_id = ${batchId}`)[0].n as number;
  duplicates += imported - really; imported = really;
  await finishImport(tx, batchId, { total: norm.length, imported, duplicates, failed: errors.length, errors: errors.slice(0, 200) });
  return { batchId, total: norm.length, imported, duplicates, failed: errors.length, errors: errors.slice(0, 50), probableDuplicates: probable };
}

/** She looked at a "probable duplicate" and it is a real, separate transaction: add the bank line after all. */
export async function importBankLineFromException(tx: Tx, exceptionId: string, userId?: string | null): Promise<string> {
  const ex = (await tx`select id, status, kind, raw from finance_exceptions where id = ${exceptionId} for update`)[0];
  if (!ex) throw new UserError("That review item wasn't found.");
  if (ex.status !== "open") throw new UserError("That one was already taken care of.");
  const raw = ex.raw as { account?: string; posted_on?: string; description?: string; amount_cents?: number; external_key?: string; batch_id?: string } | null;
  if (ex.kind !== "probable_duplicate" || !raw?.account || !isIsoDate(raw.posted_on) || !raw.external_key || !Number.isSafeInteger(raw.amount_cents)) throw new UserError("This review item isn't a bank line that can be added.");
  const batch = raw.batch_id && (await tx`select 1 from import_batches where id = ${raw.batch_id}`).length ? raw.batch_id : await startImport(tx, { kind: "bank_csv", filename: "added from the review list", userId });
  const made = await tx`insert into bank_transactions (account, posted_on, description, amount_cents, external_key, import_batch_id)
    values (${raw.account}, ${raw.posted_on}::date, ${raw.description ?? "(no description)"}, ${raw.amount_cents as number}, ${raw.external_key}, ${batch})
    on conflict (account, external_key) do nothing returning id`;
  if (!made.length) throw new UserError("That bank line is already in the list.");
  await tx`insert into import_keys (kind, key, batch_id, entity, entity_id) values (${"bank:" + raw.account}, ${raw.external_key}, ${batch}, 'bank_transactions', ${made[0].id}) on conflict do nothing`;
  await resolveException(tx, exceptionId, { resolution: "Not a duplicate. Added as its own bank line.", userId, linkedEntity: "bank_transactions", linkedId: made[0].id as string });
  return made[0].id as string;
}

// ---------- bank matching ----------

export type MatchKind = "purchase_lot" | "expense" | "payout" | "owner_equity" | "refund" | "sales_tax_remittance" | "ignored";
export type Suggestion = { kind: Exclude<MatchKind, "ignored">; id: string; label: string; daysApart: number };
export type BankTxn = { id: string; account: string; posted_on: string; description: string; amount_cents: number; matched_kind: string | null; matched_id: string | null; suggestions: Suggestion[] };

export async function unreconciledCount(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from bank_transactions where matched_kind is null`)[0].n as number;
}
export async function bankAccounts(tx: Tx): Promise<string[]> {
  return (await tx`select distinct account from bank_transactions order by 1`).map((r) => r.account as string);
}

const dayDiff = (a: string, b: string) => Math.round(Math.abs(Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000);

async function withSuggestions(tx: Tx, txns: BankTxn[]): Promise<BankTxn[]> {
  if (!txns.length) return [];
  const taken = (k: string, col: ReturnType<Tx>) => tx`not exists (select 1 from bank_transactions b where b.matched_kind = ${k} and b.matched_id = ${col})`;
  const lo = txns.reduce((m, t) => (t.posted_on < m ? t.posted_on : m), txns[0].posted_on), hi = txns.reduce((m, t) => (t.posted_on > m ? t.posted_on : m), txns[0].posted_on);
  const win = tx`between (${lo}::date - 10) and (${hi}::date + 10)`;
  const purchases = await tx`select l.id, l.purchase_date::text as d, l.total_landed_cents as cents, concat_ws(' ', 'Purchase', l.lot_code, coalesce('from ' || s.name, '')) as label
    from purchase_lots l left join suppliers s on s.id = l.supplier_id where l.total_landed_cents is not null and l.purchase_date ${win} and ${taken("purchase_lot", tx`l.id`)}`;
  const expenses = await tx`select e.id, e.spent_on::text as d, e.amount_cents as cents, concat_ws(' ', 'Expense', coalesce(e.vendor, e.category)) as label
    from expenses e where e.spent_on ${win} and ${taken("expense", tx`e.id`)}`;
  const payouts = await tx`select p.id, p.paid_on::text as d, p.amount_cents as cents, concat_ws(' ', 'Payout', coalesce('from ' || c.name, '')) as label
    from payouts p left join channels c on c.id = p.channel_id where p.paid_on ${win} and ${taken("payout", tx`p.id`)}`;
  const owner = await tx`select o.id, o.happened_on::text as d, (case o.kind when 'contribution' then o.amount_cents else -o.amount_cents end) as cents,
      (case o.kind when 'contribution' then 'Money you put in' else 'Money you took out' end) as label
    from owner_equity o where o.happened_on ${win} and ${taken("owner_equity", tx`o.id`)}`;
  const refunds = await tx`select f.id, (f.refunded_at at time zone ${zone()})::date::text as d, (f.amount_cents + f.sales_tax_refund_cents) as cents,
      concat_ws(' ', 'Refund to a buyer', coalesce('for ' || i.item_code, '')) as label
    from refunds f join sales s on s.id = f.sale_id left join items i on i.id = s.item_id
    where (f.refunded_at at time zone ${zone()})::date ${win} and ${taken("refund", tx`f.id`)}`;
  const taxes = await tx`select r.id, r.paid_on::text as d, r.amount_cents as cents, 'Sales tax you sent in' as label
    from sales_tax_remittances r where r.paid_on ${win} and ${taken("sales_tax_remittance", tx`r.id`)}`;
  for (const t of txns) {
    const amt = Number(t.amount_cents); const s: Suggestion[] = [];
    const add = (kind: Suggestion["kind"], pool: { id: string; d: string; cents: unknown; label: string }[], want: number) => {
      for (const c of pool) { if (Number(c.cents) === want) { const days = dayDiff(t.posted_on, c.d); if (days <= 7) s.push({ kind, id: c.id, label: `${c.label} on ${fmtDate(c.d)}`.replace(/\s+/g, " "), daysApart: days }); } }
    };
    if (amt < 0) { add("purchase_lot", purchases as never, -amt); add("expense", expenses as never, -amt); add("refund", refunds as never, -amt); add("sales_tax_remittance", taxes as never, -amt); }
    if (amt > 0) add("payout", payouts as never, amt);
    add("owner_equity", owner as never, amt);
    t.suggestions = s.sort((a, b) => a.daysApart - b.daysApart).slice(0, 3);
  }
  return txns;
}

/** Bank lines that still need a decision, each with likely matches (same amount, within a week). Suggestions only. */
export async function unmatchedTransactions(tx: Tx, limit = 50): Promise<BankTxn[]> {
  const txns = await tx<BankTxn[]>`
    select id, account, posted_on::text as posted_on, description, amount_cents, matched_kind, matched_id
    from bank_transactions where matched_kind is null order by posted_on desc, created_at desc limit ${limit}`;
  return withSuggestions(tx, [...txns]);
}
/** One page of bank lines waiting for a decision, with the full count. Search and account filter run in the database. */
export async function unmatchedTransactionsPage(tx: Tx, o: PageOpts & { q?: string | null; account?: string | null } = {}): Promise<Page<BankTxn>> {
  const a = pageArgs(o, 25); const q = clean(o.q);
  const where = tx`where matched_kind is null ${q ? tx`and description ilike ${"%" + q + "%"}` : tx``} ${clean(o.account) ? tx`and account = ${clean(o.account)}` : tx``}`;
  const total = (await tx`select count(*)::int as n from bank_transactions ${where}`)[0].n as number;
  fit(a, total);
  const txns = await tx<BankTxn[]>`
    select id, account, posted_on::text as posted_on, description, amount_cents, matched_kind, matched_id
    from bank_transactions ${where} order by posted_on desc, created_at desc, id limit ${a.pageSize} offset ${a.offset}`;
  return pageOf(await withSuggestions(tx, [...txns]), total, a);
}

export type MatchedTxn = { id: string; account: string; posted_on: string; description: string; amount_cents: number; matched_kind: string; matched_id: string | null; match_split: boolean; match_reason: string | null };
export async function matchedTransactions(tx: Tx, limit = 100) {
  return tx<MatchedTxn[]>`
    select id, account, posted_on::text as posted_on, description, amount_cents, matched_kind, matched_id, match_split, match_reason
    from bank_transactions where matched_kind is not null order by posted_on desc, created_at desc limit ${limit}`;
}
export async function matchedTransactionsPage(tx: Tx, o: PageOpts = {}): Promise<Page<MatchedTxn>> {
  const a = pageArgs(o, 25);
  const total = (await tx`select count(*)::int as n from bank_transactions where matched_kind is not null`)[0].n as number;
  fit(a, total);
  const rows = await tx<MatchedTxn[]>`
    select id, account, posted_on::text as posted_on, description, amount_cents, matched_kind, matched_id, match_split, match_reason
    from bank_transactions where matched_kind is not null order by posted_on desc, created_at desc, id limit ${a.pageSize} offset ${a.offset}`;
  return pageOf([...rows], total, a);
}

async function lockTxn(tx: Tx, id: string, mustBeOpen = true) {
  const t = (await tx`select id, account, posted_on::text as posted_on, description, amount_cents, matched_kind, matched_id, match_split from bank_transactions where id = ${id} for update`)[0];
  if (!t) throw new UserError("Bank line not found.");
  if (mustBeOpen && t.matched_kind) throw new UserError("That bank line is already matched. Undo the match first to change it.");
  return { ...t, amount_cents: Number(t.amount_cents) } as { id: string; account: string; posted_on: string; description: string; amount_cents: number; matched_kind: string | null; matched_id: string | null; match_split: boolean };
}

const TARGET: Record<string, string> = { purchase_lot: "purchase_lots", expense: "expenses", payout: "payouts", owner_equity: "owner_equity", refund: "refunds", sales_tax_remittance: "sales_tax_remittances" };
const KIND_WORDS: Record<string, { a: string; dir: "out" | "in" | "either" }> = {
  purchase_lot: { a: "a purchase", dir: "out" }, expense: { a: "an expense", dir: "out" }, payout: { a: "a payout", dir: "either" }, owner_equity: { a: "your own money in or out", dir: "either" },
  refund: { a: "a refund to a buyer", dir: "out" }, sales_tax_remittance: { a: "sales tax you sent in", dir: "out" },
};

/**
 * What a record should look like on a bank statement, in signed cents (negative = money out). Null when the record's
 * amount isn't known (a purchase with an unknown cost), in which case no amount check is possible.
 */
export async function expectedBankAmount(tx: Tx, kind: MatchKind, targetId: string): Promise<number | null> {
  if (kind === "purchase_lot") { const r = (await tx`select total_landed_cents as c from purchase_lots where id = ${targetId}`)[0]; return r?.c == null ? null : -Number(r.c); }
  if (kind === "expense") { const r = (await tx`select amount_cents as c from expenses where id = ${targetId}`)[0]; return r ? -Number(r.c) : null; }
  if (kind === "payout") { const r = (await tx`select amount_cents as c from payouts where id = ${targetId}`)[0]; return r ? Number(r.c) : null; }
  if (kind === "owner_equity") { const r = (await tx`select kind, amount_cents as c from owner_equity where id = ${targetId}`)[0]; return r ? (r.kind === "contribution" ? Number(r.c) : -Number(r.c)) : null; }
  if (kind === "refund") { const r = (await tx`select amount_cents + sales_tax_refund_cents as c from refunds where id = ${targetId}`)[0]; return r ? -Number(r.c) : null; }
  if (kind === "sales_tax_remittance") { const r = (await tx`select amount_cents as c from sales_tax_remittances where id = ${targetId}`)[0]; return r ? -Number(r.c) : null; }
  return null;
}

async function mustExist(tx: Tx, kind: MatchKind, targetId?: string | null): Promise<string> {
  const table = TARGET[kind];
  if (!table || !targetId) throw new UserError("Choose what this bank line belongs to.");
  if (!(await tx`select 1 from ${tx(table)} where id = ${targetId}`).length) throw new UserError("That record no longer exists.");
  return targetId;
}
function checkDirection(kind: MatchKind, expected: number | null, bankCents: number) {
  if (expected === null) return;
  if ((expected < 0 && bankCents > 0) || (expected > 0 && bankCents < 0)) {
    const w = KIND_WORDS[kind];
    throw new UserError(`This bank line is money ${bankCents > 0 ? "coming in" : "going out"}, but ${w.a} here is money ${expected > 0 ? "coming in" : "going out"}. They can't be the same thing.`);
  }
}

/**
 * Say what a bank line is by pointing it at a record that already exists.
 * A record can be matched by one bank line only (use matchSplit when it really was paid in several pieces).
 * The amounts are compared: the wrong direction is refused, and a different amount needs a typed reason, which is kept.
 */
export async function matchTransaction(tx: Tx, txnId: string, kind: MatchKind, targetId?: string | null, opts: { reason?: string | null } = {}) {
  const t = await lockTxn(tx, txnId);
  if (kind === "ignored") { await tx`update bank_transactions set matched_kind = 'ignored', matched_id = null, match_split = false, match_reason = ${clean(opts.reason)} where id = ${txnId}`; return; }
  const id = await mustExist(tx, kind, targetId);
  const other = (await tx`select posted_on::text as d, description, amount_cents from bank_transactions where matched_kind = ${kind} and matched_id = ${id} and id <> ${txnId} limit 1`)[0];
  if (other) throw new UserError(`That record is already matched to another bank line (${other.description}, ${fmtCents(Number(other.amount_cents))} on ${fmtDate(other.d)}). Undo that match first, or use "split across several lines" if it really was paid in pieces.`);
  const expected = await expectedBankAmount(tx, kind, id);
  checkDirection(kind, expected, t.amount_cents);
  const reason = clean(opts.reason);
  if (expected !== null && expected !== t.amount_cents && !reason)
    throw new UserError(`The bank line is ${fmtCents(Math.abs(t.amount_cents))} but the record is ${fmtCents(Math.abs(expected))}. If they really are the same thing, type a short reason for the difference (a tip, a partial payment, a bank fee).`);
  await tx`update bank_transactions set matched_kind = ${kind}, matched_id = ${id}, match_split = false, match_reason = ${expected !== null && expected !== t.amount_cents ? reason : null} where id = ${txnId}`;
}

/**
 * One record that was paid in several pieces: match two or more bank lines to it. The lines must add up to the
 * record exactly (when the record's amount is known), and every line must go the same direction as the record.
 */
export async function matchSplit(tx: Tx, kind: MatchKind, targetId: string, txnIds: string[]): Promise<{ lines: number; totalCents: number }> {
  if (kind === "ignored") throw new UserError("Choose what these bank lines belong to.");
  const ids = [...new Set(txnIds)];
  if (ids.length < 2) throw new UserError("Choose at least two bank lines to split across. For one line, match it directly.");
  const id = await mustExist(tx, kind, targetId);
  if ((await tx`select 1 from bank_transactions where matched_kind = ${kind} and matched_id = ${id} limit 1`).length) throw new UserError("That record is already matched to a bank line. Undo that match first, then choose all of its lines together.");
  const lines = [] as Awaited<ReturnType<typeof lockTxn>>[];
  for (const x of [...ids].sort()) lines.push(await lockTxn(tx, x));
  const expected = await expectedBankAmount(tx, kind, id);
  for (const l of lines) checkDirection(kind, expected, l.amount_cents);
  const total = lines.reduce((s, l) => s + l.amount_cents, 0);
  if (expected !== null && total !== expected)
    throw new UserError(`These ${lines.length} lines add up to ${fmtCents(Math.abs(total))}, but the record is ${fmtCents(Math.abs(expected))}. A split has to add up exactly (off by ${fmtCents(Math.abs(total - expected))}).`);
  await tx`update bank_transactions set matched_kind = ${kind}, matched_id = ${id}, match_split = true, match_reason = ${`Split across ${lines.length} lines`} where id in ${tx(ids)}`;
  return { lines: lines.length, totalCents: total };
}

/** Undo a match. Undoing one line of a split undoes the whole split, because the remaining lines would no longer add up. */
export async function unmatchTransaction(tx: Tx, txnId: string): Promise<{ unmatched: number }> {
  const t = await lockTxn(tx, txnId, false);
  if (t.match_split && t.matched_kind && t.matched_id) {
    const r = await tx`update bank_transactions set matched_kind = null, matched_id = null, match_split = false, match_reason = null where matched_kind = ${t.matched_kind} and matched_id = ${t.matched_id} returning id`;
    return { unmatched: r.length };
  }
  await tx`update bank_transactions set matched_kind = null, matched_id = null, match_split = false, match_reason = null where id = ${txnId}`;
  return { unmatched: 1 };
}

/** One tap: this bank line was a business expense. Creates the expense from the line and matches them. */
export async function createExpenseFromTransaction(tx: Tx, txnId: string, category: string, userId?: string | null): Promise<string> {
  const t = await lockTxn(tx, txnId);
  if (t.amount_cents >= 0) throw new UserError("An expense is money going out. This line is money coming in.");
  const id = await createExpense(tx, { spentOn: t.posted_on, category, amountCents: -t.amount_cents, vendor: t.description.slice(0, 120), note: "From bank import" }, userId);
  await tx`update bank_transactions set matched_kind = 'expense', matched_id = ${id} where id = ${txnId}`;
  return id;
}
/** This bank line is a marketplace sending money it owed. Creates the payout and matches them. Not counted as sales again. */
export async function createPayoutFromTransaction(tx: Tx, txnId: string, channelId?: string | null): Promise<string> {
  const t = await lockTxn(tx, txnId);
  if (t.amount_cents <= 0) throw new UserError("A payout is money coming in. This line is money going out.");
  const id = await createPayout(tx, { paidOn: t.posted_on, amountCents: t.amount_cents, channelId: channelId || null, note: `From bank import: ${t.description}`.slice(0, 300) });
  await tx`update bank_transactions set matched_kind = 'payout', matched_id = ${id} where id = ${txnId}`;
  return id;
}
/** This bank line is her own money going in (contribution) or coming out (withdrawal), decided by the direction of the line. */
export async function createOwnerEntryFromTransaction(tx: Tx, txnId: string): Promise<string> {
  const t = await lockTxn(tx, txnId);
  if (t.amount_cents === 0) throw new UserError("This line has no amount.");
  const id = await createOwnerEntry(tx, { happenedOn: t.posted_on, kind: t.amount_cents > 0 ? "contribution" : "withdrawal", amountCents: Math.abs(t.amount_cents), note: `From bank import: ${t.description}`.slice(0, 300) });
  await tx`update bank_transactions set matched_kind = 'owner_equity', matched_id = ${id} where id = ${txnId}`;
  return id;
}
/** This bank line is sales tax she sent to the state. Creates the remittance and matches them. */
export async function createTaxRemittanceFromTransaction(tx: Tx, txnId: string, userId?: string | null): Promise<string> {
  const t = await lockTxn(tx, txnId);
  if (t.amount_cents >= 0) throw new UserError("Sending in sales tax is money going out. This line is money coming in.");
  const id = await createTaxRemittance(tx, { paidOn: t.posted_on, amountCents: -t.amount_cents, note: `From bank import: ${t.description}`.slice(0, 300) }, userId);
  await tx`update bank_transactions set matched_kind = 'sales_tax_remittance', matched_id = ${id} where id = ${txnId}`;
  return id;
}

/** Records she can pick by hand for one bank line: recent ones of the right direction that no other line has used. */
export async function matchChoices(tx: Tx, txn: { posted_on: string; amount_cents: number }) {
  const free = (k: string, col: ReturnType<Tx>) => tx`not exists (select 1 from bank_transactions b where b.matched_kind = ${k} and b.matched_id = ${col})`;
  const out: { kind: MatchKind; id: string; label: string; cents: number | null }[] = [];
  const near = tx`between (${txn.posted_on}::date - 45) and (${txn.posted_on}::date + 45)`;
  if (txn.amount_cents < 0) {
    for (const r of await tx`select l.id, l.lot_code, l.purchase_date::text as d, l.total_landed_cents as c, s.name from purchase_lots l left join suppliers s on s.id = l.supplier_id
        where (l.purchase_date is null or l.purchase_date ${near}) and ${free("purchase_lot", tx`l.id`)} order by abs(coalesce(l.total_landed_cents, 0) + ${txn.amount_cents}), l.purchase_date desc nulls last limit 30`)
      out.push({ kind: "purchase_lot", id: r.id, label: `Purchase ${r.lot_code}${r.name ? " from " + r.name : ""}${r.d ? ", " + fmtDate(r.d) : ""}`, cents: r.c === null ? null : Number(r.c) });
    for (const r of await tx`select e.id, e.spent_on::text as d, e.amount_cents as c, coalesce(e.vendor, e.category) as name from expenses e
        where e.spent_on ${near} and ${free("expense", tx`e.id`)} order by abs(e.amount_cents + ${txn.amount_cents}), e.spent_on desc limit 20`)
      out.push({ kind: "expense", id: r.id, label: `Expense ${r.name}, ${fmtDate(r.d)}`, cents: Number(r.c) });
    for (const r of await tx`select f.id, (f.refunded_at at time zone ${zone()})::date::text as d, (f.amount_cents + f.sales_tax_refund_cents) as c, i.item_code from refunds f join sales s on s.id = f.sale_id left join items i on i.id = s.item_id
        where (f.refunded_at at time zone ${zone()})::date ${near} and ${free("refund", tx`f.id`)} order by abs(f.amount_cents + f.sales_tax_refund_cents + ${txn.amount_cents}), f.refunded_at desc limit 20`)
      out.push({ kind: "refund", id: r.id, label: `Refund to a buyer${r.item_code ? " for " + r.item_code : ""}, ${fmtDate(r.d)}`, cents: Number(r.c) });
    for (const r of await tx`select r.id, r.paid_on::text as d, r.amount_cents as c from sales_tax_remittances r where r.paid_on ${near} and ${free("sales_tax_remittance", tx`r.id`)} order by r.paid_on desc limit 10`)
      out.push({ kind: "sales_tax_remittance", id: r.id, label: `Sales tax sent in, ${fmtDate(r.d)}`, cents: Number(r.c) });
  } else if (txn.amount_cents > 0) {
    for (const r of await tx`select p.id, p.paid_on::text as d, p.amount_cents as c, c.name from payouts p left join channels c on c.id = p.channel_id
        where p.paid_on ${near} and ${free("payout", tx`p.id`)} order by abs(p.amount_cents - ${txn.amount_cents}), p.paid_on desc limit 20`)
      out.push({ kind: "payout", id: r.id, label: `Payout${r.name ? " from " + r.name : ""}, ${fmtDate(r.d)}`, cents: Number(r.c) });
  }
  return out;
}

// ---------- sales screens ----------

export type SaleRow = {
  sale_id: string; sold_at: Date; status: string; item_id: string | null; item_code: string | null; display_name: string; photo_path: string | null;
  channel_name: string | null; buyer: string | null; external_order_id: string | null;
  gross_cents: number; discount_cents: number; net_revenue_cents: number; refunded_cents: number; profit_cents: number | null; cogs_known: boolean; cogs_status: string; fees_estimated: boolean;
  /** the sale is waiting for its physical unit to be scanned */ needs_unit: boolean;
};
export type SaleFilter = { q?: string | null; channelId?: string | null; from?: string | null; to?: string | null; /** "waiting" = not yet matched to a unit, "refunded", "unknown_cost" */ show?: string | null };

function saleWhere(tx: Tx, o: SaleFilter) {
  const q = clean(o.q);
  const like = q ? `%${q}%` : null;
  const code = q ? classifyScan(q) : null;
  return tx`where true
      ${o.channelId === "none" ? tx`and v.channel_id is null` : o.channelId ? tx`and v.channel_id = ${o.channelId}` : tx``}
      ${isIsoDate(o.from) ? tx`and v.sold_at >= ${localDate(o.from)}` : tx``}
      ${isIsoDate(o.to) ? tx`and v.sold_at < ${localDate(o.to as string, 1)}` : tx``}
      ${o.show === "waiting" ? tx`and v.needs_unit` : o.show === "refunded" ? tx`and v.status in ('refunded','partially_refunded')` : o.show === "unknown_cost" ? tx`and not v.cogs_known` : tx``}
      ${like ? tx`and (i.display_name ilike ${like} or i.brand ilike ${like} or p.name ilike ${like} or p.brand ilike ${like} or o.buyer ilike ${like} or o.external_order_id ilike ${like} or i.item_code = ${code?.kind === "item" ? code.value : ""})` : tx``}`;
}
const SALE_FROM = (tx: Tx) => tx`
    from v_sale_profit v left join v_items i on i.id = v.item_id left join products p on p.id = v.product_id left join variants pv on pv.id = v.variant_id
    left join channels c on c.id = v.channel_id left join orders o on o.id = v.order_id`;
const SALE_COLS = (tx: Tx) => tx`
    v.sale_id, v.sold_at, v.status, v.item_id, i.item_code,
    coalesce(i.display_name, nullif(concat_ws(' ', nullif(concat_ws(' / ', nullif(pv.color, ''), nullif(pv.size, '')), ''), p.name), ''), 'Unidentified item') as display_name,
    i.photo_path, c.name as channel_name, o.buyer, o.external_order_id,
    v.gross_cents, v.discount_cents, v.net_revenue_cents, v.refunded_cents, v.profit_cents, v.cogs_known, v.cogs_status, v.fees_estimated, v.needs_unit`;
// amounts worked out inside the view come back as text; make them plain whole-cent numbers
const saleNumbers = (r: SaleRow): SaleRow => ({ ...r, gross_cents: Number(r.gross_cents), discount_cents: Number(r.discount_cents), net_revenue_cents: Number(r.net_revenue_cents), refunded_cents: Number(r.refunded_cents),
  profit_cents: r.profit_cents === null ? null : Number(r.profit_cents) });

/** Sales, newest first. Kept for callers that pass a limit; screens use listSalesPage, which pages and counts in the database. */
export async function listSales(tx: Tx, o: SaleFilter & { limit?: number } = {}): Promise<SaleRow[]> {
  const rows = await tx<SaleRow[]>`select ${SALE_COLS(tx)} ${SALE_FROM(tx)} ${saleWhere(tx, o)} order by v.sold_at desc, v.sale_id limit ${Math.min(o.limit ?? 200, 1000)}`;
  return rows.map(saleNumbers);
}
/** One page of sales with the full count and the revenue total for everything that matches (not just this page). */
export async function listSalesPage(tx: Tx, o: SaleFilter & PageOpts = {}): Promise<Page<SaleRow> & { revenueCents: number; waiting: number }> {
  const a = pageArgs(o);
  const c = (await tx`select count(*)::int as n, coalesce(sum(v.net_revenue_cents),0)::bigint as revenue, count(*) filter (where v.needs_unit)::int as waiting ${SALE_FROM(tx)} ${saleWhere(tx, o)}`)[0];
  fit(a, c.n as number);
  const rows = await tx<SaleRow[]>`select ${SALE_COLS(tx)} ${SALE_FROM(tx)} ${saleWhere(tx, o)} order by v.sold_at desc, v.sale_id limit ${a.pageSize} offset ${a.offset}`;
  return { ...pageOf(rows.map(saleNumbers), c.n as number, a), revenueCents: n(c.revenue), waiting: c.waiting as number };
}

export async function getSale(tx: Tx, saleId: string) {
  const sale = (await tx`
    select v.*, s.marketplace_fee_cents, s.processing_fee_cents, s.shipping_cost_cents as seller_shipping_cents, s.cogs_cents as cost_snapshot_cents, s.external_ref,
           i.item_code, i.photo_path, i.status as item_status, coalesce(i.size, pv.size) as size, coalesce(i.color, pv.color) as color,
           coalesce(i.display_name, nullif(concat_ws(' ', nullif(concat_ws(' / ', nullif(pv.color, ''), nullif(pv.size, '')), ''), p.name), ''), 'Unidentified item') as display_name,
           c.name as channel_name, coalesce(c.marketplace_remits_tax, false) as marketplace_remits_tax, o.buyer, o.external_order_id, o.status as order_status, sh.title as show_title,
           ic.cost_cents as item_cost_cents, ic.cost_status as item_cost_status, i.lot_id
    from v_sale_profit v join sales s on s.id = v.sale_id left join v_items i on i.id = v.item_id left join item_costs ic on ic.item_id = v.item_id
    left join products p on p.id = v.product_id left join variants pv on pv.id = v.variant_id
    left join channels c on c.id = v.channel_id left join orders o on o.id = v.order_id left join shows sh on sh.id = v.show_id
    where v.sale_id = ${saleId}`)[0];
  if (!sale) return null;
  for (const k of Object.keys(sale)) if (k.endsWith("_cents") && sale[k] !== null) sale[k] = Number(sale[k]);
  const refunds = await tx`select id, refunded_at, amount_cents, fee_refund_cents, return_shipping_cents, sales_tax_refund_cents, item_returned, restocked, reason from refunds where sale_id = ${saleId} order by refunded_at, created_at`;
  const adjustments = await tx`select id, kind, amount_cents, happened_at, note, external_ref from sale_adjustments where sale_id = ${saleId} order by happened_at, created_at`;
  return { sale, refunds, adjustments };
}

/** A canceled sale is in no report, but she can still open it to see what happened. */
export async function getCanceledSale(tx: Tx, saleId: string) {
  return (await tx`select s.id, s.sold_at, s.gross_cents, i.item_code, coalesce(vi.display_name, p.name, 'Unidentified item') as display_name
    from sales s left join items i on i.id = s.item_id left join v_items vi on vi.id = s.item_id left join products p on p.id = s.product_id
    where s.id = ${saleId} and s.status = 'canceled'`)[0] ?? null;
}

/** Corrections made to one sale and its refunds: who, when, why, and what changed. */
export async function saleHistory(tx: Tx, saleId: string) {
  const rows = await tx`
    select a.id, a.at, a.user_id, a.action, a.entity, a.entity_id, a.before, a.after, a.reason, p.display_name, p.email
    from audit_log a left join profiles p on p.user_id = a.user_id
    where (a.entity = 'sales' and a.entity_id = ${saleId})
       or (a.entity = 'refunds' and coalesce(a.after ->> 'sale_id', a.before ->> 'sale_id') = ${saleId})
       or (a.entity = 'sale_adjustments' and coalesce(a.after ->> 'sale_id', a.before ->> 'sale_id') = ${saleId})
    order by a.id desc limit 200`;
  return rows.map(auditRow);
}

/** Look up an item for the "record a sale" screen from a scanned or typed item number. */
export async function saleItemLookup(tx: Tx, raw: string) {
  const { kind, value } = classifyScan(/^\d{1,7}$/.test(raw.trim()) ? `ITM-${raw.trim()}` : raw);
  if (kind !== "item") throw new UserError("That doesn't look like an item number. Item numbers look like ITM-000123.");
  const it = (await tx`
    select i.id, i.item_code, i.display_name, i.status, i.photo_path, i.size, i.color, c.cost_cents, c.cost_status,
           (select max(l.price_cents) from listings l where l.item_id = i.id and l.status in ('active','ready','draft')) as listed_cents
    from v_items i join item_costs c on c.item_id = i.id where i.item_code = ${value}`)[0];
  if (!it) throw new UserError(`${value} isn't in the system yet.`);
  const blocked = ["sold", "shipped"].includes(it.status) ? "This item is already sold." :
    ["reserved_label", "donated", "disposed", "damaged", "removed"].includes(it.status) ? `This item isn't available to sell (${String(it.status).replace("_", " ")}).` : null;
  return { id: it.id as string, item_code: it.item_code as string, display_name: it.display_name as string, status: it.status as string, photo_path: it.photo_path as string | null,
    size: it.size as string | null, color: it.color as string | null, cost_cents: it.cost_cents === null ? null : Number(it.cost_cents), cost_status: it.cost_status as string,
    listed_cents: it.listed_cents === null ? null : Number(it.listed_cents), blocked,
    /** on hold: can only be sold by choosing to override the hold */ onHold: it.status === "reserved" };
}

export async function channelOptions(tx: Tx) {
  return tx<{ id: string; key: string; name: string; fee_percent_bp: number; processing_percent_bp: number; processing_fixed_cents: number; fees_verified: boolean; marketplace_remits_tax: boolean }[]>`
    select id, key, name, fee_percent_bp, processing_percent_bp, processing_fixed_cents, fees_verified, marketplace_remits_tax from channels where account_status <> 'closed' order by enabled desc, sort`;
}

// ---------- reports ----------

export type ProfitDimension = "channel" | "supplier" | "brand" | "category" | "show";
export type ProfitRow = {
  key: string | null; label: string; salesCount: number; revenueCents: number; cogsKnownCents: number; unknownCostSales: number;
  feesCents: number; shippingCostCents: number; grossProfitCents: number; contributionCents: number;
  // added: nothing above was removed or renamed
  estimatedCostSales: number; estimatedFeeSales: number; unboundSales: number; tipsCents: number; otherAdjustmentsCents: number;
  /** how far this row's profit can be trusted (unknown or estimated costs, estimated fees, units not yet matched) */
  completeness: Completeness;
};

/**
 * Profitability split one way. Same columns and arithmetic as reports.summary, only grouped, so the rows always add up to the summary.
 * Sales with unknown cost are counted in revenue and shown in unknownCostSales; their cost is not guessed.
 * Tips and adjustments are placed with their sale's group (or their own marketplace); ones tied to no sale fall in the "not recorded" row.
 */
export async function profitBy(tx: Tx, dim: ProfitDimension, p: Period): Promise<ProfitRow[]> {
  const d = {
    channel: { key: tx`c.id::text`, label: tx`coalesce(c.name, 'Not recorded')` },
    supplier: { key: tx`sup.id::text`, label: tx`coalesce(sup.name, 'No supplier recorded')` },
    brand: { key: tx`nullif(trim(p.brand), '')`, label: tx`coalesce(nullif(trim(p.brand), ''), 'No brand recorded')` },
    category: { key: tx`nullif(trim(p.category), '')`, label: tx`coalesce(nullif(trim(p.category), ''), 'No category recorded')` },
    show: { key: tx`sh.id::text`, label: tx`coalesce(sh.title, 'Not sold in a live show')` },
  }[dim];
  if (!d) throw new UserError("Unknown report.");
  const f = new Date(p.from), t = new Date(p.to);
  const rows = await tx`
    with src as (
      select v.item_id, v.product_id, v.channel_id, v.show_id, 1 as n, v.net_revenue_cents as revenue, v.cogs_cents as cogs, v.fees_cents as fees, v.shipping_cost_cents as ship,
             (not v.cogs_known)::int as unknown_cost, (v.needs_unit and not v.cogs_known)::int as unbound,
             (v.cogs_known and v.cogs_status = 'estimated')::int as est_cost, (v.fees_estimated)::int as est_fees, 0::numeric as tips, 0::numeric as other
      from v_sale_profit v where v.sold_at >= ${f} and v.sold_at < ${t}
      union all
      select s.item_id, s.product_id, coalesce(j.channel_id, s.channel_id), s.show_id, 0,
             case when j.kind = 'tip' then j.amount_cents else 0 end, 0,
             case when j.kind = 'fee_adjustment' then -j.amount_cents else 0 end,
             case when j.kind in ('shipping_adjustment','carrier_adjustment') then -j.amount_cents else 0 end,
             0, 0, 0, 0, case when j.kind = 'tip' then j.amount_cents else 0 end, case when j.kind = 'other' then j.amount_cents else 0 end
      from sale_adjustments j left join sales s on s.id = j.sale_id where j.happened_at >= ${f} and j.happened_at < ${t}
    )
    select ${d.key} as key, ${d.label} as label, sum(v.n)::int as n,
      coalesce(sum(v.revenue),0)::bigint as revenue, coalesce(sum(v.cogs),0)::bigint as cogs,
      coalesce(sum(v.fees),0)::bigint as fees, coalesce(sum(v.ship),0)::bigint as ship,
      sum(v.unknown_cost)::int as unknown_cost, sum(v.unbound)::int as unbound, sum(v.est_cost)::int as est_cost, sum(v.est_fees)::int as est_fees,
      coalesce(sum(v.tips),0)::bigint as tips, coalesce(sum(v.other),0)::bigint as other
    from src v
    left join items i on i.id = v.item_id
    left join channels c on c.id = v.channel_id
    left join purchase_lots l on l.id = i.lot_id left join suppliers sup on sup.id = l.supplier_id
    left join products p on p.id = coalesce(i.product_id, v.product_id)
    left join shows sh on sh.id = v.show_id
    group by 1, 2 order by 4 desc, 2`;
  return rows.map((r) => {
    const revenue = n(r.revenue), cogs = n(r.cogs), fees = n(r.fees), ship = n(r.ship), other = n(r.other);
    return { key: r.key as string | null, label: r.label as string, salesCount: r.n as number, revenueCents: revenue, cogsKnownCents: cogs, unknownCostSales: r.unknown_cost as number,
      feesCents: fees, shippingCostCents: ship, grossProfitCents: revenue - cogs, contributionCents: revenue - cogs - fees - ship + other,
      estimatedCostSales: r.est_cost as number, estimatedFeeSales: r.est_fees as number, unboundSales: r.unbound as number, tipsCents: n(r.tips), otherAdjustmentsCents: other,
      completeness: completenessOf({ unknownCostSales: r.unknown_cost as number, unboundSales: r.unbound as number, estimatedCostSales: r.est_cost as number, estimatedFeeSales: r.est_fees as number }) };
  });
}

export type ManagementReport = { summary: Summary; expenses: { key: string; label: string; cents: number; count: number }[]; writeOffs: Awaited<ReturnType<typeof writeOffsByKind>> };
/** Profit-and-loss style management report for a period. All sales figures come from reports.summary. */
export async function managementReport(tx: Tx, p: Period): Promise<ManagementReport> {
  return { summary: await summary(tx, p), expenses: await expensesByCategory(tx, p), writeOffs: await writeOffsByKind(tx, p) };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Week or month buckets whose edges are midnights in the business time zone. */
function buckets(from: Date, end: Date, unit: "week" | "month"): { f: Date; t: Date; label: string }[] {
  const out: { f: Date; t: Date; label: string }[] = [];
  const a = tzToday(from);
  if (unit === "week") {
    for (let k = 0; ; k++) {
      const f = tzDayStart(a.y, a.m, a.d + 7 * k); if (f >= end) break;
      const t = tzDayStart(a.y, a.m, a.d + 7 * (k + 1)); const day = tzToday(new Date(f.getTime() + 43200000));
      out.push({ f: f < from ? from : f, t: t < end ? t : end, label: `${day.m + 1}/${day.d}` });
    }
  } else {
    for (let k = 0; ; k++) {
      const f = tzDayStart(a.y, a.m + k, 1); if (f >= end) break;
      const t = tzDayStart(a.y, a.m + k + 1, 1); const mm = tzToday(new Date(f.getTime() + 43200000));
      out.push({ f: f < from ? from : f, t: t < end ? t : end, label: `${MONTHS[mm.m]} ${mm.y}` });
    }
  }
  return out;
}
const clampEnd = (to: Date, now: Date) => { const d = tzToday(now); const tomorrow = tzDayStart(d.y, d.m, d.d + 1); return to > tomorrow ? tomorrow : to; };

export type TrendPoint = { label: string; from: string; revenueCents: number; profitCents: number; unknownCostSales: number };
/**
 * Revenue and contribution profit by week or month for a simple chart. Same arithmetic as reports.summary per bucket
 * (tips, fee, shipping and other adjustments included on their own dates). Goes back at most 60 buckets; `truncated` says when it had to stop.
 */
export async function trend(tx: Tx, p: Period, now = new Date()): Promise<{ unit: "week" | "month"; points: TrendPoint[]; truncated: boolean }> {
  let from = new Date(p.from); const to = new Date(p.to);
  const first = (await tx`select least((select min(sold_at) from v_sale_profit), (select min(happened_at) from sale_adjustments)) as m`)[0].m as Date | null;
  if (!first) return { unit: "week", points: [], truncated: false };
  const fd = tzToday(first); const floor = tzDayStart(fd.y, fd.m, fd.d);
  if (from < floor) from = floor;
  const end = clampEnd(to, now);
  if (from >= end) return { unit: "week", points: [], truncated: false };
  const days = Math.round((end.getTime() - from.getTime()) / 86400000);
  const unit: "week" | "month" = days <= 120 ? "week" : "month";
  const all = buckets(from, end, unit);
  const use = all.slice(-60);
  const rows = await tx`
    select b.i::int as i,
      (select coalesce(sum(v.net_revenue_cents),0) from v_sale_profit v where v.sold_at >= b.f and v.sold_at < b.t)::bigint as revenue,
      (select coalesce(sum(v.cogs_cents),0) from v_sale_profit v where v.sold_at >= b.f and v.sold_at < b.t)::bigint as cogs,
      (select coalesce(sum(v.fees_cents),0) from v_sale_profit v where v.sold_at >= b.f and v.sold_at < b.t)::bigint as fees,
      (select coalesce(sum(v.shipping_cost_cents),0) from v_sale_profit v where v.sold_at >= b.f and v.sold_at < b.t)::bigint as ship,
      (select count(*) from v_sale_profit v where v.sold_at >= b.f and v.sold_at < b.t and not v.cogs_known)::int as unknown_cost,
      (select coalesce(sum(case when j.kind = 'tip' then j.amount_cents else 0 end),0) from sale_adjustments j where j.happened_at >= b.f and j.happened_at < b.t)::bigint as tips,
      (select coalesce(sum(case when j.kind <> 'tip' then j.amount_cents else 0 end),0) from sale_adjustments j where j.happened_at >= b.f and j.happened_at < b.t)::bigint as adj
    from unnest(${use.map((b) => b.f.toISOString())}::timestamptz[], ${use.map((b) => b.t.toISOString())}::timestamptz[]) with ordinality as b(f, t, i)
    order by b.i`;
  return { unit, truncated: all.length > use.length,
    points: rows.map((r, k) => ({ label: unit === "month" ? use[k].label.replace(/ \d\d(\d\d)$/, " $1") : use[k].label, from: ymd(use[k].f), revenueCents: n(r.revenue) + n(r.tips),
      profitCents: n(r.revenue) + n(r.tips) - n(r.cogs) - n(r.fees) - n(r.ship) + n(r.adj), unknownCostSales: r.unknown_cost as number })) };
}

export type ValuationRow = { item_code: string; display_name: string; brand: string | null; status: string; location_code: string | null; age_days: number; cost_cents: number | null; cost_status: string; lot_code: string | null; supplier_name: string | null };
const ON_HAND = ["in_stock", "processing", "listed", "reserved", "returned"];
/**
 * Items on hand with their own cost. Items with no known cost are listed and counted, never valued at zero.
 * Written-off and damaged items are not inventory and are not here. Returns one page (offset) plus totals for everything.
 */
export async function inventoryValuation(tx: Tx, limit = 200, offset = 0) {
  const rows = await tx<ValuationRow[]>`
    select i.item_code, i.display_name, i.brand, i.status, i.location_code, i.age_days, c.cost_cents, c.cost_status, l.lot_code, s.name as supplier_name
    from v_items i join item_costs c on c.item_id = i.id left join purchase_lots l on l.id = i.lot_id left join suppliers s on s.id = l.supplier_id
    where i.status in ${tx(ON_HAND)} order by i.item_seq limit ${limit} offset ${offset}`;
  const snap = await inventorySnapshot(tx, true);
  return { rows, knownCents: snap.costKnownCents, unitsKnown: snap.unitsCostKnown, unitsEstimated: snap.unitsCostEstimated, unitsUnknown: snap.unitsCostUnknown, units: snap.units };
}

/** Money spent on inventory next to money earned from sales, month by month (the latest 36 months of the period). Buying inventory is not an expense until the item sells. */
export async function purchasesVsSales(tx: Tx, p: Period, now = new Date()) {
  let from = new Date(p.from); const to = new Date(p.to);
  const e = (await tx`select (select min(purchase_date)::text from purchase_lots) as p, (select min(sold_at) from v_sale_profit) as s`)[0] as { p: string | null; s: Date | null };
  const starts = [e.p ? localDate(e.p) : null, e.s].filter((x): x is Date => !!x);
  if (!starts.length) return [];
  const first = starts.reduce((a, b) => (a < b ? a : b));
  const fd = tzToday(first); const floor = tzDayStart(fd.y, fd.m, 1);
  if (from < floor) from = floor;
  const end = clampEnd(to, now);
  const out: { label: string; purchasesCents: number; purchasesUnknown: number; revenueCents: number; cogsKnownCents: number; unknownCostSales: number }[] = [];
  for (const b of buckets(from, end, "month").slice(-36)) {
    const s = await summary(tx, { from: b.f, to: b.t }); const c = await cashSummary(tx, { from: b.f, to: b.t });
    out.push({ label: b.label, purchasesCents: c.purchasesCents, purchasesUnknown: c.purchasesUnknown, revenueCents: s.revenueCents, cogsKnownCents: s.cogsKnownCents, unknownCostSales: s.unknownCostSales });
  }
  return out;
}

/** Everything the Money home screen shows, from the shared report functions. */
export async function dashboard(tx: Tx, p: Period) {
  const s = await summary(tx, p), cash = await cashSummary(tx, p), inv = await inventorySnapshot(tx, true), owed = await receivables(tx);
  const recon = await marketplaceReconciliation(tx, p);
  return { summary: s, cash, inventory: inv, receivables: owed, receivablesCents: owed.reduce((a, r) => a + Number(r.outstanding), 0), unreconciled: await unreconciledCount(tx), settings: await accountingSettings(tx),
    /** added: per-marketplace earned / paid out / still owed for this period and all time */ reconciliation: recon,
    receivablesAtPeriodEndCents: recon.reduce((a, r) => a + r.period.owedAtEndCents, 0),
    salesTax: await salesTaxSummary(tx, p), openExceptions: await openExceptionCount(tx), writeOffsToConfirm: await writeOffCandidateCount(tx) };
}

// ---------- sales tax (collected from buyers; never income) ----------

/** Turn sales tax tracking on or off and keep her own note (for example what her accountant told her). States no tax law. */
export async function setSalesTaxSettings(tx: Tx, a: { track: boolean; note?: string | null }) {
  const value = { track: !!a.track, note: clean(a.note)?.slice(0, 500) ?? null };
  await tx`insert into settings (key, value) values ('sales_tax', ${tx.json(value)}) on conflict (key) do update set value = excluded.value, updated_at = now()`;
  return value;
}
/** Per marketplace: does it collect and send in sales tax for her? Her accountant's call. Those sales leave the "tax you may owe" total. */
export async function setMarketplaceRemitsTax(tx: Tx, channelId: string, remits: boolean) {
  if (!(await tx`update channels set marketplace_remits_tax = ${!!remits} where id = ${channelId} returning id`).length) throw new UserError("That marketplace wasn't found.");
}
export type TaxRemittanceInput = { paidOn: string; amountCents: number | null; periodNote?: string | null; note?: string | null };
function checkRemittance(a: TaxRemittanceInput) {
  if (!isIsoDate(a.paidOn)) throw new UserError("Choose the date you sent the tax in.");
  if (a.amountCents === null || !Number.isSafeInteger(a.amountCents) || a.amountCents <= 0) throw new UserError("Enter the amount you sent in.");
}
export async function createTaxRemittance(tx: Tx, a: TaxRemittanceInput, userId?: string | null): Promise<string> {
  checkRemittance(a);
  return (await tx`insert into sales_tax_remittances (paid_on, amount_cents, period_note, note, created_by) values (${a.paidOn}::date, ${a.amountCents}, ${clean(a.periodNote)}, ${clean(a.note)}, ${userId ?? null}) returning id`)[0].id as string;
}
export async function deleteTaxRemittance(tx: Tx, id: string) {
  await unmatchBank(tx, "sales_tax_remittance", id);
  if (!(await tx`delete from sales_tax_remittances where id = ${id} returning id`).length) throw new UserError("That payment wasn't found.");
}
export type TaxRemittanceRow = { id: string; paid_on: string; amount_cents: number; period_note: string | null; note: string | null };
export async function listTaxRemittancesPage(tx: Tx, o: PageOpts = {}): Promise<Page<TaxRemittanceRow>> {
  const a = pageArgs(o);
  const total = (await tx`select count(*)::int as n from sales_tax_remittances`)[0].n as number;
  fit(a, total);
  const rows = await tx<TaxRemittanceRow[]>`select id, paid_on::text as paid_on, amount_cents, period_note, note from sales_tax_remittances order by paid_on desc, created_at desc, id limit ${a.pageSize} offset ${a.offset}`;
  return pageOf([...rows], total, a);
}
/** Sales tax collected by marketplace for a period, so she can see where it came from. */
export async function salesTaxByChannel(tx: Tx, p: Period) {
  const rows = await tx`
    select c.id, coalesce(c.name, 'Sold directly') as name, coalesce(c.marketplace_remits_tax, false) as remits, count(*)::int as n,
           coalesce(sum(v.sales_tax_cents - v.sales_tax_refunded_cents),0)::bigint as cents, count(*) filter (where v.sales_tax_cents is null)::int as unknown
    from v_sale_profit v left join channels c on c.id = v.channel_id
    where v.sold_at >= ${new Date(p.from)} and v.sold_at < ${new Date(p.to)} group by c.id, c.name, c.marketplace_remits_tax, c.sort order by c.sort nulls last`;
  return rows.map((r) => ({ channelId: r.id as string | null, name: r.name as string, remits: r.remits as boolean, sales: r.n as number, collectedCents: n(r.cents), unknownSales: r.unknown as number }));
}

// ---------- write-offs ----------

export const WRITE_OFF_LABELS: Record<string, string> = { donated: "Donated", disposed: "Thrown away", damaged: "Damaged, can't be sold", lost: "Lost or missing" };
export type WriteOffRow = { id: string; item_id: string; item_code: string; display_name: string; photo_path: string | null; kind: string; happened_on: string; cost_cents: number | null; cost_status: string; note: string | null };
export async function listWriteOffsPage(tx: Tx, o: PageOpts & { kind?: string | null } = {}): Promise<Page<WriteOffRow>> {
  const a = pageArgs(o);
  const where = tx`where w.undone_at is null ${o.kind && WRITE_OFF_LABELS[o.kind] ? tx`and w.kind = ${o.kind}` : tx``}`;
  const total = (await tx`select count(*)::int as n from write_offs w ${where}`)[0].n as number;
  fit(a, total);
  const rows = await tx<WriteOffRow[]>`select w.id, w.item_id, i.item_code, i.display_name, i.photo_path, w.kind, w.happened_on::text as happened_on, w.cost_cents, w.cost_status, w.note
    from write_offs w join v_items i on i.id = w.item_id ${where} order by w.happened_on desc, w.created_at desc, w.id limit ${a.pageSize} offset ${a.offset}`;
  return pageOf(rows.map((r) => ({ ...r, cost_cents: r.cost_cents === null ? null : Number(r.cost_cents) })), total, a);
}
const CANDIDATE = (tx: Tx) => tx`i.status in ('donated','disposed','damaged') and not exists (select 1 from write_offs w where w.item_id = i.id and w.undone_at is null)`;
/** Items already marked donated, thrown away or damaged that have no write-off entry. Nothing is assumed about their cost: she confirms each one. */
export async function writeOffCandidateCount(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from items i where ${CANDIDATE(tx)}`)[0].n as number;
}
export type WriteOffCandidate = { id: string; item_code: string; display_name: string; photo_path: string | null; status: string; cost_cents: number | null; cost_status: string; updated_at: Date };
export async function writeOffCandidatesPage(tx: Tx, o: PageOpts = {}): Promise<Page<WriteOffCandidate>> {
  const a = pageArgs(o);
  const total = await writeOffCandidateCount(tx);
  fit(a, total);
  const rows = await tx<WriteOffCandidate[]>`select i.id, i.item_code, i.display_name, i.photo_path, i.status, c.cost_cents, c.cost_status, i.updated_at
    from v_items i join item_costs c on c.item_id = i.id where ${CANDIDATE(tx)} order by i.item_seq limit ${a.pageSize} offset ${a.offset}`;
  return pageOf(rows.map((r) => ({ ...r, cost_cents: r.cost_cents === null ? null : Number(r.cost_cents) })), total, a);
}
/** Look up an item to write off from a scanned or typed item number. */
export async function writeOffLookup(tx: Tx, raw: string) {
  const { kind, value } = classifyScan(/^\d{1,7}$/.test(raw.trim()) ? `ITM-${raw.trim()}` : raw);
  if (kind !== "item") throw new UserError("That doesn't look like an item number. Item numbers look like ITM-000123.");
  const it = (await tx`select i.id, i.item_code, i.display_name, i.status, i.photo_path, c.cost_cents, c.cost_status from v_items i join item_costs c on c.item_id = i.id where i.item_code = ${value}`)[0];
  if (!it) throw new UserError(`${value} isn't in the system yet.`);
  return { id: it.id as string, item_code: it.item_code as string, display_name: it.display_name as string, status: it.status as string, photo_path: it.photo_path as string | null,
    cost_cents: it.cost_cents === null ? null : Number(it.cost_cents), cost_status: it.cost_status as string };
}

// ---------- adjustments (tips, shipping, carrier and fee adjustments) ----------

export type AdjustmentRow = { id: string; kind: string; amount_cents: number; happened_at: Date; channel_name: string | null; sale_id: string | null; item_code: string | null; order_ref: string | null; external_ref: string | null; note: string | null };
export async function listAdjustmentsPage(tx: Tx, o: PageOpts & { kind?: string | null; channelId?: string | null } = {}): Promise<Page<AdjustmentRow>> {
  const a = pageArgs(o);
  const where = tx`where true ${clean(o.kind) ? tx`and j.kind = ${clean(o.kind)}` : tx``} ${o.channelId ? tx`and coalesce(j.channel_id, s.channel_id) = ${o.channelId}` : tx``}`;
  const total = (await tx`select count(*)::int as n from sale_adjustments j left join sales s on s.id = j.sale_id ${where}`)[0].n as number;
  fit(a, total);
  const rows = await tx<AdjustmentRow[]>`select j.id, j.kind, j.amount_cents, j.happened_at, c.name as channel_name, j.sale_id, i.item_code, j.order_ref, j.external_ref, j.note
    from sale_adjustments j left join sales s on s.id = j.sale_id left join items i on i.id = s.item_id left join channels c on c.id = coalesce(j.channel_id, s.channel_id)
    ${where} order by j.happened_at desc, j.created_at desc, j.id limit ${a.pageSize} offset ${a.offset}`;
  return pageOf(rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) })), total, a);
}

// ---------- the review list (anything the app could not classify) ----------

export const EXCEPTION_SOURCES: Record<string, string> = { whatnot_report: "Whatnot report", bank_import: "Bank or card file", sales_import: "Sales file", manual: "Added by hand", sale: "A sale", bank_match: "Bank matching", inbox: "Add from a file" };
/** Say in plain words what a review item is and what she can do about it. Unknown kinds get an honest generic line. */
export function explainException(e: { source: string; kind: string }): string {
  const k = e.kind;
  if (k === "probable_duplicate") return "This line looks like one that was already imported, so it was held back instead of being added twice. If it really is a second, separate transaction, add it. If it's the same one, dismiss it.";
  if (k === "oversold") return "A sale was recorded for something the count says you don't have. Find the unit and match it to the order, correct the count, or cancel or refund the sale.";
  if (k === "unit_mismatch") return "A different item than the one ordered was matched to this sale. If that was on purpose, note why and close this. If not, unmatch it from the order and scan the right one.";
  if (k === "matched_more_than_once") return "One record was matched to more than one bank line before the app started checking for that. Open bank matching and make sure the lines really add up to it.";
  if (k === "sale_needs_item") return "A file showed a sale, but no item in stock matched it, so the sale wasn't recorded. Find the item (scan it or search for it), record the sale on it, then close this with a note.";
  if (/refund/.test(k)) return "The file shows a refund the app couldn't tie to a sale by itself. Link it to the sale and record the refund there, or dismiss it with a note.";
  if (/tip/.test(k)) return "The file shows a tip. Record it as a tip so it counts as revenue.";
  if (/carrier|shipping/.test(k)) return "The file shows a shipping or carrier charge or credit that isn't part of a sale. Record it as a shipping adjustment so shipping costs are right.";
  if (/fee/.test(k)) return "The file shows a fee or fee credit that isn't part of a sale. Record it as a fee adjustment so fees are right.";
  if (/unmatched|unknown_row|unsupported/.test(k)) return "The app didn't recognize this row, so it wasn't counted anywhere. Decide what it is: an adjustment, part of a sale, an expense, or nothing.";
  return "The app couldn't tell what this is, so it hasn't been counted anywhere. Decide what it is, or dismiss it with a note saying why.";
}
export type ExceptionRow = { id: string; source: string; kind: string; summary: string; raw: unknown; amount_cents: number | null; external_ref: string | null; status: string; resolution: string | null; resolved_at: Date | null; created_at: Date; sale_id: string | null; linked_entity: string | null; linked_id: string | null; explanation: string; sourceLabel: string };

export async function openExceptionCount(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from finance_exceptions where status = 'open'`)[0].n as number;
}
export async function listExceptionsPage(tx: Tx, o: PageOpts & { status?: string | null; source?: string | null; q?: string | null } = {}): Promise<Page<ExceptionRow> & { open: number }> {
  const a = pageArgs(o, 20); const q = clean(o.q);
  const status = ["open", "resolved", "dismissed"].includes(o.status ?? "") ? (o.status as string) : o.status === "all" ? null : "open";
  const where = tx`where true ${status ? tx`and status = ${status}` : tx``} ${clean(o.source) ? tx`and source = ${clean(o.source)}` : tx``}
    ${q ? tx`and (summary ilike ${"%" + q + "%"} or external_ref ilike ${"%" + q + "%"} or kind ilike ${"%" + q + "%"})` : tx``}`;
  const total = (await tx`select count(*)::int as n from finance_exceptions ${where}`)[0].n as number;
  fit(a, total);
  const rows = await tx`select id, source, kind, summary, raw, amount_cents, external_ref, status, resolution, resolved_at, created_at, sale_id, linked_entity, linked_id
    from finance_exceptions ${where} order by (status = 'open') desc, created_at desc, id limit ${a.pageSize} offset ${a.offset}`;
  const out = rows.map((r) => ({ ...(r as unknown as ExceptionRow), amount_cents: r.amount_cents === null ? null : Number(r.amount_cents), explanation: explainException(r as never), sourceLabel: EXCEPTION_SOURCES[r.source as string] ?? String(r.source).replace(/_/g, " ") }));
  return { ...pageOf(out, total, a), open: await openExceptionCount(tx) };
}
async function openException(tx: Tx, id: string) {
  const ex = (await tx`select * from finance_exceptions where id = ${id} for update`)[0];
  if (!ex) throw new UserError("That review item wasn't found.");
  if (ex.status !== "open") throw new UserError("That one was already taken care of.");
  return ex;
}
const rawWhen = (raw: unknown): Date | null => {
  const r = (raw ?? {}) as Record<string, unknown>;
  for (const k of ["happened_at", "date", "posted_on", "transaction_date", "Date", "sold_at"]) { const v = r[k]; if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return isIsoDate(v) ? localDate(v) : new Date(v); }
  return null;
};

/** Review action: this is a tip, a shipping, carrier or fee adjustment. Records it and closes the item. */
export async function resolveExceptionAsAdjustment(tx: Tx, id: string, a: { kind: AdjustmentKind; amountCents?: number | null; saleId?: string | null; channelId?: string | null; happenedOn?: string | null; note?: string | null }, userId?: string | null) {
  const ex = await openException(tx, id);
  const amount = a.amountCents ?? (ex.amount_cents === null ? null : Number(ex.amount_cents));
  if (amount === null) throw new UserError("Enter the amount. Use a minus sign for money that was taken from you.");
  const src = String(ex.source);
  const channelId = a.channelId || (src.startsWith("whatnot") ? ((await tx`select id from channels where key = 'whatnot'`)[0]?.id as string | undefined) ?? null : null);
  const when = isIsoDate(a.happenedOn) ? localDate(a.happenedOn) : rawWhen(ex.raw) ?? (ex.created_at as Date);
  const made = await recordAdjustment(tx, { kind: a.kind, amountCents: amount, saleId: a.saleId || (ex.sale_id as string | null), channelId, happenedAt: when,
    externalRef: (ex.external_ref as string | null) ?? `exception:${id}`, note: clean(a.note) ?? String(ex.summary).slice(0, 300), userId, exceptionId: id });
  await resolveException(tx, id, { resolution: made.duplicate ? "Already recorded as an adjustment with the same reference." : `Recorded as ${a.kind.replace(/_/g, " ")} of ${fmtCents(amount)}.`, userId, linkedEntity: "sale_adjustments", linkedId: made.id, saleId: made.saleId });
  return made;
}
/** Review action: this belongs to a sale. Ties the item to that sale and closes it with her note (the correction itself is made on the sale). */
export async function resolveExceptionLinkToSale(tx: Tx, id: string, saleRef: string, note: string, userId?: string | null): Promise<string> {
  await openException(tx, id);
  const ref = clean(saleRef);
  if (!ref) throw new UserError("Type the item number or order number of the sale.");
  const code = classifyScan(/^\d{1,7}$/.test(ref) ? `ITM-${ref}` : ref);
  const hits = await tx`
    select s.id from sales s left join items i on i.id = s.item_id left join orders o on o.id = s.order_id
    where s.status <> 'canceled' and (s.id::text = ${ref} or i.item_code = ${code.kind === "item" ? code.value : ""} or o.external_order_id = ${ref} or s.external_ref = ${ref})
    order by s.sold_at desc limit 2`;
  if (!hits.length) throw new UserError("No sale found with that item number or order number.");
  if (hits.length > 1) throw new UserError("More than one sale matches that. Use the item number of the exact item.");
  await resolveException(tx, id, { resolution: clean(note) ?? "Linked to its sale.", userId, linkedEntity: "sales", linkedId: hits[0].id as string, saleId: hits[0].id as string });
  return hits[0].id as string;
}
/** Review action: this was a business expense. Creates the expense and closes the item. */
export async function resolveExceptionAsExpense(tx: Tx, id: string, a: { category: string; amountCents?: number | null; spentOn?: string | null; vendor?: string | null; note?: string | null }, userId?: string | null): Promise<string> {
  const ex = await openException(tx, id);
  const amount = a.amountCents ?? (ex.amount_cents === null ? null : Math.abs(Number(ex.amount_cents)));
  const when = rawWhen(ex.raw);
  const spentOn = isIsoDate(a.spentOn) ? a.spentOn : ymd(when ?? (ex.created_at as Date));
  const expenseId = await createExpense(tx, { spentOn, category: a.category, amountCents: amount === null ? null : Math.abs(amount), vendor: clean(a.vendor) ?? EXCEPTION_SOURCES[String(ex.source)] ?? null, note: clean(a.note) ?? String(ex.summary).slice(0, 300) }, userId);
  await resolveException(tx, id, { resolution: `Recorded as an expense (${categoryLabel(a.category)}).`, userId, linkedEntity: "expenses", linkedId: expenseId });
  return expenseId;
}
/** Review action: set it aside. A typed reason is required and kept. */
export async function dismissException(tx: Tx, id: string, reason: string, userId?: string | null) {
  if (!clean(reason)) throw new UserError("Say why you're dismissing this. A few words is enough; it's kept with the record.");
  await resolveException(tx, id, { resolution: clean(reason) as string, status: "dismissed", userId });
}
/** Put a closed review item back in the open list (she changed her mind). Anything it created stays; undo that separately. */
export async function reopenException(tx: Tx, id: string) {
  if (!(await tx`update finance_exceptions set status = 'open', resolution = null, resolved_by = null, resolved_at = null where id = ${id} and status <> 'open' returning id`).length) throw new UserError("That review item is already open.");
}

// ---------- change history for one record, and corrections ----------

/** Corrections she made, with the reason she typed, newest first. */
export async function listCorrectionsPage(tx: Tx, o: PageOpts & { entity?: string | null } = {}) {
  const a = pageArgs(o);
  const where = clean(o.entity) ? tx`where c.entity = ${clean(o.entity)}` : tx``;
  const total = (await tx`select count(*)::int as n from corrections c ${where}`)[0].n as number;
  fit(a, total);
  const rows = await tx`select c.id, c.entity, c.entity_id, c.action, c.reason, c.created_at, p.display_name, p.email, c.created_by,
      (select count(*)::int from audit_log a where a.correction_id = c.id) as changes
    from corrections c left join profiles p on p.user_id = c.created_by ${where} order by c.created_at desc, c.id limit ${a.pageSize} offset ${a.offset}`;
  return pageOf(rows.map((r) => ({ id: r.id as string, entity: r.entity as string, what: ENTITY[r.entity as string] ?? String(r.entity).replace(/_/g, " "), action: r.action as string, reason: r.reason as string, at: r.created_at as Date,
    who: (r.display_name as string) || (r.email as string) || (r.created_by ? "A team member" : "The system"), changes: r.changes as number })), total, a);
}

// ---------- accounting method ----------

export type AccountingSettings = { method: string; reviewed_with_accountant: boolean };
export async function accountingSettings(tx: Tx): Promise<AccountingSettings> {
  const v = (await tx`select value from settings where key = 'accounting'`)[0]?.value as Partial<AccountingSettings> | undefined;
  return { method: v?.method ?? "specific_identification", reviewed_with_accountant: v?.reviewed_with_accountant === true };
}
/** The app only implements specific identification (each item carries its own cost). This records whether her accountant has reviewed that. */
export async function setAccountantReviewed(tx: Tx, reviewed: boolean) {
  const value = { method: "specific_identification", reviewed_with_accountant: !!reviewed };
  await tx`insert into settings (key, value) values ('accounting', ${tx.json(value)}) on conflict (key) do update set value = excluded.value, updated_at = now()`;
}
export const REPORT_LABEL = "Management report, not reviewed by an accountant";

// ---------- audit trail ----------

const ENTITY: Record<string, string> = {
  purchase_lots: "purchase", item_costs: "item cost", sales: "sale", refunds: "refund", expenses: "expense", payouts: "payout", owner_equity: "owner money entry",
  bank_transactions: "bank line", profiles: "team member", channels: "marketplace settings", price_rules: "pricing rule", items: "item",
  write_offs: "write-off", sale_adjustments: "adjustment", sales_tax_remittances: "sales tax payment", finance_exceptions: "review item", orders: "order",
};
const FIELD: Record<string, string> = {
  merchandise_cents: "items cost", shipping_cents: "shipping", tax_cents: "tax", discount_cents: "discount", total_landed_cents: "total paid", qty_purchased: "how many bought", qty_received: "how many received",
  cost_basis: "cost certainty", cost_status: "cost certainty", cost_cents: "cost", method: "how the cost was set", allocation_method: "how cost is split", purchase_date: "purchase date",
  gross_cents: "price", shipping_charged_cents: "shipping charged", marketplace_fee_cents: "marketplace fee", processing_fee_cents: "payment fee", shipping_cost_cents: "shipping cost",
  fees_estimated: "fees are an estimate", cogs_cents: "cost of the item", cogs_status: "cost certainty", status: "status", sold_at: "sale date", amount_cents: "amount", fee_refund_cents: "fee refunded",
  return_shipping_cents: "return shipping", item_returned: "item came back", restocked: "put back in stock", spent_on: "date", category: "category", vendor: "paid to", note: "note", notes: "notes",
  paid_on: "date", happened_on: "date", kind: "type", matched_kind: "matched to", matched_id: "matched record", description: "description", posted_on: "date", payment_method: "paid with",
  return_eligible: "can be returned", return_deadline: "return deadline", supplier_id: "supplier", role: "role", can_view_financials: "can see money", active: "active",
  fee_percent_bp: "marketplace fee rate", processing_percent_bp: "payment fee rate", processing_fixed_cents: "fixed payment fee", fees_verified: "fees confirmed", reason: "reason",
  channel_id: "where sold", external_ref: "reference", source_document_id: "receipt", display_name: "name", email: "email",
  sales_tax_cents: "sales tax collected", sales_tax_refund_cents: "sales tax refunded", refunded_at: "refund date", happened_at: "date", resolution: "what was decided", summary: "summary",
  match_split: "split across several lines", match_reason: "reason for the difference", marketplace_remits_tax: "marketplace sends in sales tax", period_note: "period covered",
  undone_at: "undone", undone_note: "why it was undone", prior_status: "status before", buyer: "buyer", external_order_id: "order number", needs_unit: "waiting for its item", ship_by: "ship by",
};
const HIDE = new Set(["matched_id", "supplier_id", "channel_id", "source_document_id", "id", "created_at", "updated_at", "updated_by", "created_by", "item_id", "user_id", "lot_seq", "lot_code", "external_key", "import_batch_id", "sale_id", "order_id", "show_id", "pick_scanned_at", "pack_scanned_at",
  "product_id", "variant_id", "raw", "dedupe_key", "linked_id", "linked_entity", "resolved_by", "undone_by", "exception_id", "by_user", "label_document_id"]);
const HEADLINE: Record<string, string[]> = {
  purchase_lots: ["total_landed_cents", "cost_basis", "purchase_date"], sales: ["gross_cents", "sold_at"], refunds: ["amount_cents", "restocked"], expenses: ["amount_cents", "category", "vendor"],
  payouts: ["amount_cents", "paid_on"], owner_equity: ["kind", "amount_cents"], bank_transactions: ["description", "amount_cents"], item_costs: ["cost_cents", "cost_status"],
  write_offs: ["kind", "cost_cents", "happened_on"], sale_adjustments: ["kind", "amount_cents"], sales_tax_remittances: ["amount_cents", "paid_on"], finance_exceptions: ["summary", "amount_cents"],
};

function showValue(key: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return key.endsWith("_cents") ? "unknown" : "blank";
  if (key.endsWith("_cents") && (typeof v === "number" || (typeof v === "string" && /^-?\d+$/.test(v)))) return fmtCents(Number(v));
  if (key.endsWith("_bp") && typeof v === "number") return `${(v / 100).toFixed(2)}%`;
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return fmtDate(v);
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return fmtDate(v);
  if (typeof v === "object") return "(details)";
  return String(v).replace(/_/g, " ");
}

export type AuditChange = { field: string; before: string; after: string };
/** Put one audit row into plain words: what happened, and each value before and after. */
export function describeAudit(r: { action: string; entity: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null }): { title: string; changes: AuditChange[] } {
  const thing = ENTITY[r.entity] ?? r.entity.replace(/_/g, " ");
  const article = /^[aeiou]/.test(thing) ? "an" : "a";
  if (r.action === "status") return { title: `Changed an item's status`, changes: [{ field: "status", before: showValue("status", r.before?.status), after: showValue("status", r.after?.status) }] };
  if (r.action === "update" && r.before && r.after) {
    const changes: AuditChange[] = [];
    for (const k of Object.keys(r.after)) {
      if (HIDE.has(k)) continue;
      if (JSON.stringify(r.before[k] ?? null) !== JSON.stringify(r.after[k] ?? null)) changes.push({ field: FIELD[k] ?? k.replace(/_/g, " "), before: showValue(k, r.before[k]), after: showValue(k, r.after[k]) });
    }
    return { title: `Changed ${article} ${thing}`, changes };
  }
  const row = r.action === "delete" ? r.before : r.after;
  const keys = HEADLINE[r.entity] ?? [];
  const changes = keys.filter((k) => row && k in row).map((k) => ({ field: FIELD[k] ?? k.replace(/_/g, " "), before: r.action === "delete" ? showValue(k, row?.[k]) : "", after: r.action === "delete" ? "" : showValue(k, row?.[k]) }));
  return { title: `${r.action === "delete" ? "Deleted" : "Added"} ${article} ${thing}`, changes };
}

const ENTITY_PLURAL: Record<string, string> = {
  purchase_lots: "Purchases", item_costs: "Item costs", sales: "Sales", refunds: "Refunds", expenses: "Expenses", payouts: "Payouts", owner_equity: "My money in & out",
  bank_transactions: "Bank lines", profiles: "Team", channels: "Marketplace settings", price_rules: "Pricing rules", items: "Item status",
  write_offs: "Write-offs", sale_adjustments: "Tips and adjustments", sales_tax_remittances: "Sales tax payments", finance_exceptions: "Review list", orders: "Orders",
};
export const AUDIT_ENTITIES = Object.keys(ENTITY).map((key) => ({ key, label: ENTITY_PLURAL[key] ?? key }));

type AuditDbRow = { id: unknown; at: Date; user_id: string | null; action: string; entity: string; entity_id: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null; reason?: string | null; display_name?: string | null; email?: string | null };
function auditRow(r: unknown) {
  const x = r as AuditDbRow;
  return {
    id: Number(x.id), at: x.at, entity: x.entity, entityId: x.entity_id,
    who: x.display_name || x.email || (x.user_id ? "A team member" : "The system"),
    /** the reason she typed when this was a correction */ reason: x.reason ?? null,
    ...describeAudit(x),
  };
}
const auditWhere = (tx: Tx, o: { entity?: string | null; entityId?: string | null; correctionsOnly?: boolean }) => tx`where true
    ${o.entity && ENTITY[o.entity] ? tx`and a.entity = ${o.entity}` : tx``} ${o.entityId ? tx`and a.entity_id = ${o.entityId}` : tx``} ${o.correctionsOnly ? tx`and a.reason is not null` : tx``}`;

/** The change history, newest first. Keyset paging: pass the last id you have as beforeId to get the next page. */
export async function listAudit(tx: Tx, o: { entity?: string | null; entityId?: string | null; beforeId?: number | null; limit?: number; correctionsOnly?: boolean } = {}) {
  const rows = await tx`
    select a.id, a.at, a.user_id, a.action, a.entity, a.entity_id, a.before, a.after, a.reason, p.display_name, p.email
    from audit_log a left join profiles p on p.user_id = a.user_id
    ${auditWhere(tx, o)} ${o.beforeId ? tx`and a.id < ${o.beforeId}` : tx``}
    order by a.id desc limit ${Math.min(o.limit ?? 100, 500)}`;
  return rows.map(auditRow);
}
/** How many change-history rows match, counted in the database (for "showing 100 of 12,340"). */
export async function countAudit(tx: Tx, o: { entity?: string | null; entityId?: string | null; correctionsOnly?: boolean } = {}): Promise<number> {
  return (await tx`select count(*)::int as n from audit_log a ${auditWhere(tx, o)}`)[0].n as number;
}

// ---------- accountant-ready exports ----------

/** Cents as a plain decimal for spreadsheets ("1234.50"). Unknown is an empty cell, never 0. Integer math only. */
export function dollars(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "";
  const c = Number(cents), a = Math.abs(c);
  return `${c < 0 ? "-" : ""}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : "");
/** Text cells that start with a formula character are prefixed so a spreadsheet shows them as text instead of running them. */
function safeCell(v: unknown): string | number {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return v;
  const s = String(v);
  if (/^[=+@\t\r]/.test(s) || (/^-/.test(s) && !/^-?\d+(\.\d+)?$/.test(s))) return `'${s}`;
  return s;
}

export type Dataset = { name: string; filename: string; title: string; headers: string[]; rows: (string | number | null)[][] };
export const EXPORT_NAMES = ["sales", "refunds", "adjustments", "purchases", "expenses", "payouts", "owner", "bank", "inventory", "write_offs", "sales_tax", "review_list", "audit"] as const;
export type ExportName = (typeof EXPORT_NAMES)[number];
export const EXPORT_TITLES: Record<ExportName, string> = {
  sales: "Sales detail", refunds: "Refunds and returns", adjustments: "Tips and adjustments", purchases: "Purchases", expenses: "Expenses", payouts: "Marketplace payouts",
  owner: "Owner money in and out", bank: "Bank lines with match status", inventory: "Inventory value today", write_offs: "Inventory written off",
  sales_tax: "Sales tax collected and sent in", review_list: "Review list (not yet counted)", audit: "Change history",
};

const CHUNK = 2000;
/** Read every row of a query in chunks, so an export is never cut off at a row limit and never holds one giant result from the database. */
async function everyRow<T>(page: (limit: number, offset: number) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += CHUNK) { const rows = await page(CHUNK, offset); for (const r of rows) out.push(r); if (rows.length < CHUNK) break; }
  return out;
}

export async function exportDataset(tx: Tx, name: ExportName, today = new Date()): Promise<Dataset> {
  const stamp = ymd(today);
  const make = (headers: string[], rows: (string | number | null)[][]): Dataset => ({ name, filename: `${name}-${stamp}.csv`, title: EXPORT_TITLES[name], headers, rows });
  if (name === "sales") {
    const r = await everyRow((limit, offset) => tx`
      select v.sale_id, v.sold_at, v.status, i.item_code,
             coalesce(i.display_name, nullif(concat_ws(' ', nullif(concat_ws(' / ', nullif(pv.color, ''), nullif(pv.size, '')), ''), p.name), ''), 'Unidentified item') as display_name,
             coalesce(i.brand, p.brand) as brand, coalesce(i.category, p.category) as category, c.name as channel, o.external_order_id, o.buyer, sh.title as show_title,
             v.gross_cents, v.discount_cents, v.shipping_charged_cents, v.refunded_cents, v.net_revenue_cents, v.fees_cents, v.fees_estimated, v.shipping_cost_cents,
             v.cogs_cents, v.cogs_known, v.cogs_status, v.restocked, v.profit_cents, l.lot_code, s.name as supplier, v.sales_tax_cents, v.sales_tax_refunded_cents, v.needs_unit
      from v_sale_profit v left join v_items i on i.id = v.item_id left join products p on p.id = v.product_id left join variants pv on pv.id = v.variant_id
      left join channels c on c.id = v.channel_id left join orders o on o.id = v.order_id left join shows sh on sh.id = v.show_id
      left join purchase_lots l on l.id = i.lot_id left join suppliers s on s.id = l.supplier_id order by v.sold_at, v.sale_id limit ${limit} offset ${offset}`);
    return make(["sale_id", "sold_at", "status", "item_number", "item", "brand", "category", "where_sold", "order_number", "buyer", "live_show", "price", "discount", "shipping_charged", "refunded", "net_revenue",
      "fees", "fees_are_estimates", "shipping_cost", "cost_of_goods_sold", "cost_certainty", "returned_to_stock", "profit", "purchase", "supplier", "sales_tax_collected", "sales_tax_refunded", "waiting_for_item", "profit_status"],
      r.map((x) => [x.sale_id, iso(x.sold_at), x.status, x.item_code, x.display_name, x.brand, x.category, x.channel, x.external_order_id, x.buyer, x.show_title, dollars(x.gross_cents), dollars(x.discount_cents),
        dollars(x.shipping_charged_cents), dollars(x.refunded_cents), dollars(x.net_revenue_cents), dollars(x.fees_cents), x.fees_estimated ? "yes" : "no", dollars(x.shipping_cost_cents),
        x.cogs_known ? dollars(x.cogs_cents) : "", x.cogs_known ? x.cogs_status : "unknown", x.restocked ? "yes" : "no", dollars(x.profit_cents), x.lot_code, x.supplier,
        dollars(x.sales_tax_cents), dollars(x.sales_tax_refunded_cents), x.needs_unit ? "yes" : "no",
        completenessOf({ unknownCostSales: x.cogs_known ? 0 : 1, unboundSales: x.needs_unit && !x.cogs_known ? 1 : 0, estimatedCostSales: x.cogs_known && x.cogs_status === "estimated" ? 1 : 0, estimatedFeeSales: x.fees_estimated ? 1 : 0 }).status]));
  }
  if (name === "refunds") {
    const r = await everyRow((limit, offset) => tx`select f.id, f.refunded_at, f.sale_id, i.item_code, f.amount_cents, f.fee_refund_cents, f.return_shipping_cents, f.item_returned, f.restocked, f.reason, f.external_ref, f.sales_tax_refund_cents
      from refunds f join sales s on s.id = f.sale_id left join items i on i.id = s.item_id order by f.refunded_at, f.id limit ${limit} offset ${offset}`);
    return make(["refund_id", "refunded_at", "sale_id", "item_number", "amount_refunded", "fee_refunded_to_me", "return_shipping_i_paid", "item_came_back", "put_back_in_stock", "reason", "reference", "sales_tax_refunded"],
      r.map((x) => [x.id, iso(x.refunded_at), x.sale_id, x.item_code, dollars(x.amount_cents), dollars(x.fee_refund_cents), dollars(x.return_shipping_cents), x.item_returned ? "yes" : "no", x.restocked ? "yes" : "no", x.reason, x.external_ref, dollars(x.sales_tax_refund_cents)]));
  }
  if (name === "adjustments") {
    const r = await everyRow((limit, offset) => tx`select j.id, j.happened_at, j.kind, j.amount_cents, c.name as channel, j.sale_id, i.item_code, j.order_ref, j.external_ref, j.note
      from sale_adjustments j left join sales s on s.id = j.sale_id left join items i on i.id = s.item_id left join channels c on c.id = coalesce(j.channel_id, s.channel_id)
      order by j.happened_at, j.id limit ${limit} offset ${offset}`);
    const where: Record<string, string> = { tip: "revenue", shipping_adjustment: "shipping cost", carrier_adjustment: "shipping cost", fee_adjustment: "fees", other: "other adjustments" };
    return make(["adjustment_id", "date", "type", "amount_positive_is_money_to_me", "counted_in", "where_sold", "sale_id", "item_number", "order_number", "reference", "note"],
      r.map((x) => [x.id, iso(x.happened_at), String(x.kind).replace(/_/g, " "), dollars(x.amount_cents), where[x.kind as string] ?? "", x.channel, x.sale_id, x.item_code, x.order_ref, x.external_ref, x.note]));
  }
  if (name === "purchases") {
    const r = await everyRow((limit, offset) => tx`select l.lot_code, l.purchase_date::text as d, s.name as supplier, l.merchandise_cents, l.shipping_cents, l.tax_cents, l.discount_cents, l.total_landed_cents, l.cost_basis, l.allocation_method,
        l.qty_purchased, (select count(*)::int from items i where i.lot_id = l.id and i.status not in ('reserved_label','removed')) as items, l.payment_method, l.return_eligible, l.return_deadline::text as rd, l.notes,
        (select count(*)::int from documents d where d.lot_id = l.id and d.duplicate_of is null) as receipts
      from purchase_lots l left join suppliers s on s.id = l.supplier_id order by l.purchase_date nulls last, l.lot_seq limit ${limit} offset ${offset}`);
    return make(["purchase", "date", "supplier", "items_cost", "shipping", "tax", "discounts", "total_paid", "cost_certainty", "cost_split_method", "quantity_bought", "items_recorded", "paid_with", "returnable", "return_deadline", "receipts_attached", "notes"],
      r.map((x) => [x.lot_code, x.d, x.supplier, dollars(x.merchandise_cents), x.merchandise_cents === null ? "" : dollars(x.shipping_cents), x.merchandise_cents === null ? "" : dollars(x.tax_cents), x.merchandise_cents === null ? "" : dollars(x.discount_cents),
        dollars(x.total_landed_cents), x.cost_basis, x.allocation_method, x.qty_purchased, x.items, x.payment_method, x.return_eligible ? "yes" : "no", x.rd, x.receipts, x.notes]));
  }
  if (name === "expenses") {
    const r = await everyRow((limit, offset) => tx`select id, spent_on::text as d, category, amount_cents, vendor, note from expenses order by spent_on, created_at, id limit ${limit} offset ${offset}`);
    return make(["expense_id", "date", "category", "amount", "paid_to", "note"], r.map((x) => [x.id, x.d, categoryLabel(x.category), dollars(x.amount_cents), x.vendor, x.note]));
  }
  if (name === "payouts") {
    const r = await everyRow((limit, offset) => tx`select p.id, p.paid_on::text as d, c.name as channel, p.amount_cents, p.external_ref, p.note from payouts p left join channels c on c.id = p.channel_id order by p.paid_on, p.created_at, p.id limit ${limit} offset ${offset}`);
    return make(["payout_id", "date", "from", "amount", "reference", "note"], r.map((x) => [x.id, x.d, x.channel, dollars(x.amount_cents), x.external_ref, x.note]));
  }
  if (name === "owner") {
    const r = await everyRow((limit, offset) => tx`select id, happened_on::text as d, kind, amount_cents, note from owner_equity order by happened_on, created_at, id limit ${limit} offset ${offset}`);
    return make(["entry_id", "date", "type", "amount", "note"], r.map((x) => [x.id, x.d, x.kind === "contribution" ? "owner put money in" : "owner took money out", dollars(x.amount_cents), x.note]));
  }
  if (name === "bank") {
    const r = await everyRow((limit, offset) => tx`select id, account, posted_on::text as d, description, amount_cents, matched_kind, matched_id, match_split, match_reason from bank_transactions order by posted_on, created_at, id limit ${limit} offset ${offset}`);
    const kinds: Record<string, string> = { purchase_lot: "purchase", expense: "expense", payout: "payout", owner_equity: "owner money", refund: "refund", sales_tax_remittance: "sales tax sent in", ignored: "ignored (not business)" };
    return make(["bank_line_id", "account", "date", "description", "amount", "match_status", "matched_to", "matched_record_id", "split_across_lines", "reason_amounts_differ"],
      r.map((x) => [x.id, x.account, x.d, x.description, dollars(x.amount_cents), x.matched_kind ? "matched" : "not matched yet", x.matched_kind ? kinds[x.matched_kind] ?? x.matched_kind : "", x.matched_id, x.match_split ? "yes" : "no", x.match_reason]));
  }
  if (name === "inventory") {
    const rows = await everyRow(async (limit, offset) => (await inventoryValuation(tx, limit, offset)).rows);
    return make(["as_of", "item_number", "item", "brand", "status", "shelf_or_bin", "days_on_hand", "cost", "cost_certainty", "purchase", "supplier"],
      rows.map((x) => [stamp, x.item_code, x.display_name, x.brand, x.status, x.location_code, x.age_days, dollars(x.cost_cents), x.cost_status, x.lot_code, x.supplier_name]));
  }
  if (name === "write_offs") {
    const r = await everyRow((limit, offset) => tx`select w.id, w.happened_on::text as d, w.kind, i.item_code, coalesce(p.name, i.quick_name, 'Unidentified item') as item, w.cost_cents, w.cost_status, w.note
      from write_offs w join items i on i.id = w.item_id left join products p on p.id = i.product_id where w.undone_at is null order by w.happened_on, w.id limit ${limit} offset ${offset}`);
    return make(["write_off_id", "date", "what_happened", "item_number", "item", "cost_written_off", "cost_certainty", "note"],
      r.map((x) => [x.id, x.d, WRITE_OFF_LABELS[x.kind as string] ?? x.kind, x.item_code, x.item, dollars(x.cost_cents), x.cost_status, x.note]));
  }
  if (name === "sales_tax") {
    const c = await everyRow((limit, offset) => tx`select v.sale_id, v.sold_at, i.item_code, ch.name as channel, coalesce(ch.marketplace_remits_tax, false) as remits, v.sales_tax_cents, v.sales_tax_refunded_cents
      from v_sale_profit v left join items i on i.id = v.item_id left join channels ch on ch.id = v.channel_id
      where v.sales_tax_cents is null or v.sales_tax_cents <> 0 or v.sales_tax_refunded_cents <> 0 order by v.sold_at, v.sale_id limit ${limit} offset ${offset}`);
    const m = await everyRow((limit, offset) => tx`select id, paid_on::text as d, amount_cents, period_note, note from sales_tax_remittances order by paid_on, id limit ${limit} offset ${offset}`);
    return make(["type", "date", "sale_id", "item_number", "where_sold", "marketplace_sends_it_in_for_me", "tax_collected", "tax_refunded", "amount_i_sent_in", "note"], [
      ...c.map((x) => ["collected from buyer", iso(x.sold_at), x.sale_id, x.item_code, x.channel, x.remits ? "yes" : "no", x.sales_tax_cents === null ? "" : dollars(x.sales_tax_cents), dollars(x.sales_tax_refunded_cents), "", x.sales_tax_cents === null ? "amount not known" : ""] as (string | number | null)[]),
      ...m.map((x) => ["sent in by me", x.d, "", "", "", "", "", "", dollars(x.amount_cents), [x.period_note, x.note].filter(Boolean).join(" · ")] as (string | number | null)[]),
    ]);
  }
  if (name === "review_list") {
    const r = await everyRow((limit, offset) => tx`select id, created_at, source, kind, summary, amount_cents, external_ref, status, resolution, resolved_at, raw from finance_exceptions order by created_at, id limit ${limit} offset ${offset}`);
    return make(["review_id", "found_on", "from", "kind", "what_it_is", "amount", "reference", "status", "what_was_decided", "decided_on", "source_row"],
      r.map((x) => [x.id, iso(x.created_at), EXCEPTION_SOURCES[x.source as string] ?? x.source, String(x.kind).replace(/_/g, " "), x.summary, dollars(x.amount_cents), x.external_ref, x.status, x.resolution, iso(x.resolved_at), x.raw ? JSON.stringify(x.raw) : ""]));
  }
  if (name === "audit") {
    // newest first, read by id in chunks (keyset), with no row limit
    const out: (string | number | null)[][] = [];
    for (let before: number | null = null; ; ) {
      const r: AuditDbRow[] = await tx<AuditDbRow[]>`select a.id, a.at, p.email, a.user_id, a.action, a.entity, a.entity_id, a.before, a.after, a.reason from audit_log a left join profiles p on p.user_id = a.user_id
        ${before === null ? tx`` : tx`where a.id < ${before}`} order by a.id desc limit ${CHUNK}`;
      for (const x of r) { const d = describeAudit(x); out.push([Number(x.id), iso(x.at), x.email ?? x.user_id ?? "system", x.action, x.entity, x.entity_id,
        `${d.title}${d.changes.length ? ": " + d.changes.map((c) => `${c.field} ${c.before}${c.before && c.after ? " -> " : ""}${c.after}`).join("; ") : ""}`,
        x.before ? JSON.stringify(x.before) : "", x.after ? JSON.stringify(x.after) : "", x.reason ?? ""]); }
      if (r.length < CHUNK) break;
      before = Number(r[r.length - 1].id);
    }
    return make(["change_id", "when", "who", "action", "record_type", "record_id", "summary", "before", "after", "reason_given"], out);
  }
  throw new UserError("Unknown export.");
}

export function toCsv(d: Pick<Dataset, "headers" | "rows">): string {
  return "﻿" + Papa.unparse({ fields: d.headers, data: d.rows.map((r) => r.map(safeCell)) }, { newline: "\r\n" });
}

/** One zip with every export plus a plain-language note on what the numbers mean. */
export async function exportEverything(tx: Tx, today = new Date()): Promise<{ filename: string; bytes: Uint8Array; files: string[] }> {
  const files: Record<string, Uint8Array> = {};
  for (const name of EXPORT_NAMES) { const d = await exportDataset(tx, name, today); files[d.filename] = strToU8(toCsv(d)); }
  const st = await accountingSettings(tx);
  const all = await summary(tx, periodFor("all", today)); const inv = await inventorySnapshot(tx, true);
  const lines = [
    "Resale Studio: records for my accountant", `Prepared ${ymd(today)}`, "",
    st.reviewed_with_accountant ? "The owner has marked the accounting approach as reviewed with an accountant." : "MANAGEMENT REPORT, NOT REVIEWED BY AN ACCOUNTANT.",
    "These files are the business's own records. They are not audited statements.", "",
    "How costs are counted: specific identification. Every physical item carries its own cost (its share of what was paid for the purchase it came from,",
    "including shipping and tax, less discounts). That cost becomes cost of goods sold only when that item sells. Buying inventory is not an expense by itself.",
    "No FIFO or average costing is used. Please confirm this method suits the business.", "",
    "Unknown costs: a blank cost cell means the cost is not known. It is never zero. Profit is blank for a sale whose item cost is unknown.",
    `Right now ${inv.unitsCostUnknown} item(s) on hand and ${all.unknownCostSales} sale(s) have no known cost, so profit to date is overstated by their cost.`,
    "Estimated costs and estimated marketplace fees are flagged in their own columns.", "",
    "Payouts are a marketplace sending money for sales already counted in sales detail. They are cash movements, not additional income.",
    "Refunds reduce revenue. When a refunded item is put back in stock its cost goes back to inventory and is not counted as cost of goods sold for that sale.",
    "Tips and adjustments: tips add to revenue; shipping and carrier adjustments change seller-paid shipping; fee adjustments change fees. Positive amounts are money to the business.",
    "Inventory written off (donated, thrown away, damaged, lost) is its own line below profit from selling, at the item's cost. Items with no known cost are counted, not valued.",
    "Sales tax collected from buyers is not revenue and is not in net_revenue. The sales tax file lists what was collected and what the owner sent in.",
    "The app states no tax law: whether a marketplace collects and sends in sales tax for the business is marked per marketplace by the owner. Please confirm it.",
    `Sales still waiting to be matched to a physical item: ${all.unboundSales}. Their revenue is counted and their cost is unknown until the item is scanned.`,
    `Review list: ${all.openExceptions} transaction(s) the app could not classify are waiting for a decision and are in no total yet (see the review list file).`,
    `Profit to date is marked ${all.completeness.status.toUpperCase()}.${all.completeness.reasons.length ? " " + all.completeness.reasons.join("; ") + "." : ""}`, "",
    `Amounts are in dollars with two decimals. Timestamps are UTC (ISO 8601); plain dates are calendar days in the business time zone (${zone()}). Canceled sales are not included in sales detail.`, "",
    "Files:", ...EXPORT_NAMES.map((x) => `  ${x}-${ymd(today)}.csv  ${EXPORT_TITLES[x]}`),
  ];
  files["READ-ME-FIRST.txt"] = strToU8(lines.join("\r\n"));
  return { filename: `resale-studio-for-accountant-${ymd(today)}.zip`, bytes: zipSync(files, { level: 6 }), files: Object.keys(files) };
}
