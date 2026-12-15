// Money that isn't a purchase: expenses, payouts, owner money, bank reconciliation, sales screens, reports, exports, audit trail.
// Profit is defined once, in src/server/reports.ts. The breakdowns here group the same v_sale_profit columns with the same
// arithmetic, and tests check that every breakdown adds back up to reports.summary.
import { createHash } from "crypto";
import Papa from "papaparse";
import { strToU8, zipSync } from "fflate";
import type { Tx } from "@/lib/db";
import { fmtCents, parseCents } from "@/lib/money";
import { classifyScan } from "@/lib/codes";
import { UserError, finishImport, importOnce, startImport } from "@/server/core";
import { cashSummary, inventorySnapshot, periodFor, receivables, summary, type Period, type Summary } from "@/server/reports";
import { isIsoDate } from "@/server/purchases";

const clean = (s: string | null | undefined) => { const v = (s ?? "").trim().replace(/\s+/g, " "); return v === "" ? null : v; };
const n = (v: unknown) => Number(v ?? 0);

// ---------- periods ----------

export type PeriodKind = "today" | "week" | "month" | "year" | "all" | "custom";
export const PERIOD_LABELS: Record<PeriodKind, string> = { today: "Today", week: "Last 7 days", month: "This month", year: "This year", all: "All time", custom: "Custom" };
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const localDate = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };

/** Work out the reporting period from page parameters. Custom dates are inclusive on both ends as she types them. */
export function resolvePeriod(sp: { period?: string; from?: string; to?: string }, now = new Date()): { kind: PeriodKind; period: Period; label: string; from: string; to: string } {
  const kind = (["today", "week", "month", "year", "all", "custom"].includes(sp.period ?? "") ? sp.period : "month") as PeriodKind;
  if (kind === "custom" && isIsoDate(sp.from) && isIsoDate(sp.to) && sp.from <= sp.to) {
    const from = localDate(sp.from), end = localDate(sp.to); end.setDate(end.getDate() + 1);
    return { kind, period: { from, to: end }, label: `${sp.from} to ${sp.to}`, from: sp.from, to: sp.to };
  }
  const k = kind === "custom" ? "month" : kind;
  const p = periodFor(k, now);
  const last = new Date(p.to as Date); last.setDate(last.getDate() - 1);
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
  await tx`update bank_transactions set matched_kind = null, matched_id = null where matched_kind = ${kind} and matched_id = ${id}`;
}
export async function deleteExpense(tx: Tx, id: string) {
  await unmatchBank(tx, "expense", id);
  if (!(await tx`delete from expenses where id = ${id} returning id`).length) throw new UserError("Expense not found.");
}
export async function listExpenses(tx: Tx, p?: Period | null) {
  const where = p ? tx`where spent_on >= ${new Date(p.from)}::date and spent_on < ${new Date(p.to)}::date` : tx``;
  return tx<{ id: string; spent_on: string; category: string; amount_cents: number; vendor: string | null; note: string | null }[]>`
    select id, spent_on::text as spent_on, category, amount_cents, vendor, note from expenses ${where} order by spent_on desc, created_at desc limit 1000`;
}
export async function expensesByCategory(tx: Tx, p: Period) {
  const rows = await tx`select category, coalesce(sum(amount_cents),0)::bigint as cents, count(*)::int as n from expenses
    where spent_on >= ${new Date(p.from)}::date and spent_on < ${new Date(p.to)}::date group by category`;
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
export async function listPayouts(tx: Tx) {
  return tx<{ id: string; paid_on: string; amount_cents: number; channel_id: string | null; channel_name: string | null; external_ref: string | null; note: string | null }[]>`
    select p.id, p.paid_on::text as paid_on, p.amount_cents, p.channel_id, c.name as channel_name, p.external_ref, p.note
    from payouts p left join channels c on c.id = p.channel_id order by p.paid_on desc, p.created_at desc limit 1000`;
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
export async function listOwnerEntries(tx: Tx) {
  return tx<{ id: string; happened_on: string; kind: "contribution" | "withdrawal"; amount_cents: number; note: string | null }[]>`
    select id, happened_on::text as happened_on, kind, amount_cents, note from owner_equity order by happened_on desc, created_at desc limit 1000`;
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

export type BankImportResult = { batchId: string; total: number; imported: number; duplicates: number; failed: number; errors: { line: number; error: string }[] };

/** Import a bank or card CSV. Safe to run twice: the second time everything is recognized and nothing is added. */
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
  let imported = 0, duplicates = 0; const errors: { line: number; error: string }[] = [];
  for (const r of norm) {
    if (!r.ok) { errors.push({ line: r.line, error: r.error }); continue; }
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
  return { batchId, total: norm.length, imported, duplicates, failed: errors.length, errors: errors.slice(0, 50) };
}

// ---------- bank matching ----------

export type MatchKind = "purchase_lot" | "expense" | "payout" | "owner_equity" | "ignored";
export type Suggestion = { kind: Exclude<MatchKind, "ignored">; id: string; label: string; daysApart: number };
export type BankTxn = { id: string; account: string; posted_on: string; description: string; amount_cents: number; matched_kind: string | null; matched_id: string | null; suggestions: Suggestion[] };

export async function unreconciledCount(tx: Tx): Promise<number> {
  return (await tx`select count(*)::int as n from bank_transactions where matched_kind is null`)[0].n as number;
}
export async function bankAccounts(tx: Tx): Promise<string[]> {
  return (await tx`select distinct account from bank_transactions order by 1`).map((r) => r.account as string);
}

const dayDiff = (a: string, b: string) => Math.round(Math.abs(Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000);

/** Bank lines that still need a decision, each with likely matches (same amount, within a week). Suggestions only. */
export async function unmatchedTransactions(tx: Tx, limit = 50): Promise<BankTxn[]> {
  const txns = await tx<BankTxn[]>`
    select id, account, posted_on::text as posted_on, description, amount_cents, matched_kind, matched_id
    from bank_transactions where matched_kind is null order by posted_on desc, created_at desc limit ${limit}`;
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
  for (const t of txns) {
    const amt = Number(t.amount_cents); const s: Suggestion[] = [];
    const add = (kind: Suggestion["kind"], pool: { id: string; d: string; cents: unknown; label: string }[], want: number) => {
      for (const c of pool) { if (Number(c.cents) === want) { const days = dayDiff(t.posted_on, c.d); if (days <= 7) s.push({ kind, id: c.id, label: `${c.label} on ${c.d}`.replace(/\s+/g, " "), daysApart: days }); } }
    };
    if (amt < 0) { add("purchase_lot", purchases as never, -amt); add("expense", expenses as never, -amt); }
    if (amt > 0) add("payout", payouts as never, amt);
    add("owner_equity", owner as never, amt);
    t.suggestions = s.sort((a, b) => a.daysApart - b.daysApart).slice(0, 3);
  }
  return txns;
}

export async function matchedTransactions(tx: Tx, limit = 100) {
  return tx<{ id: string; account: string; posted_on: string; description: string; amount_cents: number; matched_kind: string; matched_id: string | null }[]>`
    select id, account, posted_on::text as posted_on, description, amount_cents, matched_kind, matched_id
    from bank_transactions where matched_kind is not null order by posted_on desc, created_at desc limit ${limit}`;
}

async function lockTxn(tx: Tx, id: string, mustBeOpen = true) {
  const t = (await tx`select id, account, posted_on::text as posted_on, description, amount_cents, matched_kind from bank_transactions where id = ${id} for update`)[0];
  if (!t) throw new UserError("Bank line not found.");
  if (mustBeOpen && t.matched_kind) throw new UserError("That bank line is already matched. Undo the match first to change it.");
  return { ...t, amount_cents: Number(t.amount_cents) } as { id: string; account: string; posted_on: string; description: string; amount_cents: number; matched_kind: string | null };
}

const TARGET: Record<string, string> = { purchase_lot: "purchase_lots", expense: "expenses", payout: "payouts", owner_equity: "owner_equity" };

/** Say what a bank line is by pointing it at a record that already exists. */
export async function matchTransaction(tx: Tx, txnId: string, kind: MatchKind, targetId?: string | null) {
  await lockTxn(tx, txnId);
  if (kind === "ignored") { await tx`update bank_transactions set matched_kind = 'ignored', matched_id = null where id = ${txnId}`; return; }
  const table = TARGET[kind];
  if (!table || !targetId) throw new UserError("Choose what this bank line belongs to.");
  if (!(await tx`select 1 from ${tx(table)} where id = ${targetId}`).length) throw new UserError("That record no longer exists.");
  await tx`update bank_transactions set matched_kind = ${kind}, matched_id = ${targetId} where id = ${txnId}`;
}
export async function unmatchTransaction(tx: Tx, txnId: string) {
  await lockTxn(tx, txnId, false);
  await tx`update bank_transactions set matched_kind = null, matched_id = null where id = ${txnId}`;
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

// ---------- sales screens ----------

export type SaleRow = {
  sale_id: string; sold_at: Date; status: string; item_id: string; item_code: string; display_name: string; photo_path: string | null;
  channel_name: string | null; buyer: string | null; external_order_id: string | null;
  gross_cents: number; discount_cents: number; net_revenue_cents: number; refunded_cents: number; profit_cents: number | null; cogs_known: boolean; cogs_status: string; fees_estimated: boolean;
};
export async function listSales(tx: Tx, o: { q?: string | null; channelId?: string | null; from?: string | null; to?: string | null; limit?: number } = {}): Promise<SaleRow[]> {
  const q = clean(o.q);
  const like = q ? `%${q}%` : null;
  const code = q ? classifyScan(q) : null;
  const rows = await tx<SaleRow[]>`
    select v.sale_id, v.sold_at, v.status, v.item_id, i.item_code, i.display_name, i.photo_path, c.name as channel_name, o.buyer, o.external_order_id,
           v.gross_cents, v.discount_cents, v.net_revenue_cents, v.refunded_cents, v.profit_cents, v.cogs_known, v.cogs_status, v.fees_estimated
    from v_sale_profit v join v_items i on i.id = v.item_id left join channels c on c.id = v.channel_id left join orders o on o.id = v.order_id
    where true
      ${o.channelId === "none" ? tx`and v.channel_id is null` : o.channelId ? tx`and v.channel_id = ${o.channelId}` : tx``}
      ${isIsoDate(o.from) ? tx`and v.sold_at >= ${localDate(o.from)}` : tx``}
      ${isIsoDate(o.to) ? tx`and v.sold_at < ${(() => { const d = localDate(o.to as string); d.setDate(d.getDate() + 1); return d; })()}` : tx``}
      ${like ? tx`and (i.display_name ilike ${like} or i.brand ilike ${like} or o.buyer ilike ${like} or o.external_order_id ilike ${like} or i.item_code = ${code?.kind === "item" ? code.value : ""})` : tx``}
    order by v.sold_at desc limit ${Math.min(o.limit ?? 200, 1000)}`;
  // amounts worked out inside the view come back as text; make them plain whole-cent numbers
  return rows.map((r) => ({ ...r, gross_cents: Number(r.gross_cents), discount_cents: Number(r.discount_cents), net_revenue_cents: Number(r.net_revenue_cents), refunded_cents: Number(r.refunded_cents),
    profit_cents: r.profit_cents === null ? null : Number(r.profit_cents) }));
}

export async function getSale(tx: Tx, saleId: string) {
  const sale = (await tx`
    select v.*, s.marketplace_fee_cents, s.processing_fee_cents, s.shipping_cost_cents as seller_shipping_cents, s.cogs_cents as cost_snapshot_cents, s.external_ref,
           i.item_code, i.display_name, i.photo_path, i.status as item_status, i.size, i.color, c.name as channel_name, o.buyer, o.external_order_id, sh.title as show_title
    from v_sale_profit v join sales s on s.id = v.sale_id join v_items i on i.id = v.item_id
    left join channels c on c.id = v.channel_id left join orders o on o.id = v.order_id left join shows sh on sh.id = v.show_id
    where v.sale_id = ${saleId}`)[0];
  if (!sale) return null;
  for (const k of Object.keys(sale)) if (k.endsWith("_cents") && sale[k] !== null) sale[k] = Number(sale[k]);
  const refunds = await tx`select id, refunded_at, amount_cents, fee_refund_cents, return_shipping_cents, item_returned, restocked, reason from refunds where sale_id = ${saleId} order by refunded_at, created_at`;
  return { sale, refunds };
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
    ["reserved_label", "donated", "disposed", "removed"].includes(it.status) ? `This item isn't available to sell (${String(it.status).replace("_", " ")}).` : null;
  return { id: it.id as string, item_code: it.item_code as string, display_name: it.display_name as string, status: it.status as string, photo_path: it.photo_path as string | null,
    size: it.size as string | null, color: it.color as string | null, cost_cents: it.cost_cents === null ? null : Number(it.cost_cents), cost_status: it.cost_status as string,
    listed_cents: it.listed_cents === null ? null : Number(it.listed_cents), blocked };
}

export async function channelOptions(tx: Tx) {
  return tx<{ id: string; key: string; name: string; fee_percent_bp: number; processing_percent_bp: number; processing_fixed_cents: number; fees_verified: boolean }[]>`
    select id, key, name, fee_percent_bp, processing_percent_bp, processing_fixed_cents, fees_verified from channels where account_status <> 'closed' order by enabled desc, sort`;
}

// ---------- reports ----------

export type ProfitDimension = "channel" | "supplier" | "brand" | "category" | "show";
export type ProfitRow = {
  key: string | null; label: string; salesCount: number; revenueCents: number; cogsKnownCents: number; unknownCostSales: number;
  feesCents: number; shippingCostCents: number; grossProfitCents: number; contributionCents: number;
};

/**
 * Profitability split one way. Same columns and arithmetic as reports.summary, only grouped, so the rows always add up to the summary.
 * Sales with unknown cost are counted in revenue and shown in unknownCostSales; their cost is not guessed.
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
  const rows = await tx`
    select ${d.key} as key, ${d.label} as label, count(*)::int as n,
      coalesce(sum(v.net_revenue_cents),0)::bigint as revenue, coalesce(sum(v.cogs_cents),0)::bigint as cogs,
      coalesce(sum(v.fees_cents),0)::bigint as fees, coalesce(sum(v.shipping_cost_cents),0)::bigint as ship,
      count(*) filter (where not v.cogs_known)::int as unknown_cost
    from v_sale_profit v
    join items i on i.id = v.item_id
    left join channels c on c.id = v.channel_id
    left join purchase_lots l on l.id = i.lot_id left join suppliers sup on sup.id = l.supplier_id
    left join products p on p.id = i.product_id
    left join shows sh on sh.id = v.show_id
    where v.sold_at >= ${new Date(p.from)} and v.sold_at < ${new Date(p.to)}
    group by 1, 2 order by 4 desc, 2`;
  return rows.map((r) => {
    const revenue = n(r.revenue), cogs = n(r.cogs), fees = n(r.fees), ship = n(r.ship);
    return { key: r.key as string | null, label: r.label as string, salesCount: r.n as number, revenueCents: revenue, cogsKnownCents: cogs, unknownCostSales: r.unknown_cost as number,
      feesCents: fees, shippingCostCents: ship, grossProfitCents: revenue - cogs, contributionCents: revenue - cogs - fees - ship };
  });
}

export type ManagementReport = { summary: Summary; expenses: { key: string; label: string; cents: number; count: number }[] };
/** Profit-and-loss style management report for a period. All sales figures come from reports.summary. */
export async function managementReport(tx: Tx, p: Period): Promise<ManagementReport> {
  return { summary: await summary(tx, p), expenses: await expensesByCategory(tx, p) };
}

export type TrendPoint = { label: string; from: string; revenueCents: number; profitCents: number; unknownCostSales: number };
/** Revenue and contribution profit by week or month for a simple chart. Same arithmetic as reports.summary per bucket. */
export async function trend(tx: Tx, p: Period, now = new Date()): Promise<{ unit: "week" | "month"; points: TrendPoint[] }> {
  let from = new Date(p.from); const to = new Date(p.to);
  const first = (await tx`select min(sold_at) as m from v_sale_profit`)[0].m as Date | null;
  if (!first) return { unit: "week", points: [] };
  const floor = new Date(first.getFullYear(), first.getMonth(), first.getDate());
  if (from < floor) from = floor;
  const end = to > new Date(now.getTime() + 86400000) ? new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1) : to;
  if (from >= end) return { unit: "week", points: [] };
  const days = Math.round((end.getTime() - from.getTime()) / 86400000);
  const unit: "week" | "month" = days <= 120 ? "week" : "month";
  const bounds: { f: Date; t: Date; label: string }[] = [];
  if (unit === "week") {
    let f = new Date(from.getFullYear(), from.getMonth(), from.getDate());
    while (f < end) { const t = new Date(f); t.setDate(t.getDate() + 7); bounds.push({ f, t: t < end ? t : end, label: `${f.getMonth() + 1}/${f.getDate()}` }); f = t; }
  } else {
    let f = new Date(from.getFullYear(), from.getMonth(), 1);
    while (f < end) { const t = new Date(f.getFullYear(), f.getMonth() + 1, 1); bounds.push({ f: f < from ? from : f, t: t < end ? t : end, label: f.toLocaleDateString("en-US", { month: "short", year: "2-digit" }) }); f = t; }
  }
  const use = bounds.slice(-60);
  const rows = await tx`
    select b.i::int as i, coalesce(sum(v.net_revenue_cents),0)::bigint as revenue, coalesce(sum(v.cogs_cents),0)::bigint as cogs,
           coalesce(sum(v.fees_cents),0)::bigint as fees, coalesce(sum(v.shipping_cost_cents),0)::bigint as ship,
           count(v.sale_id) filter (where not v.cogs_known)::int as unknown_cost
    from unnest(${use.map((b) => b.f.toISOString())}::timestamptz[], ${use.map((b) => b.t.toISOString())}::timestamptz[]) with ordinality as b(f, t, i)
    left join v_sale_profit v on v.sold_at >= b.f and v.sold_at < b.t
    group by b.i order by b.i`;
  return { unit, points: rows.map((r, k) => ({ label: use[k].label, from: ymd(use[k].f), revenueCents: n(r.revenue), profitCents: n(r.revenue) - n(r.cogs) - n(r.fees) - n(r.ship), unknownCostSales: r.unknown_cost as number })) };
}

export type ValuationRow = { item_code: string; display_name: string; brand: string | null; status: string; location_code: string | null; age_days: number; cost_cents: number | null; cost_status: string; lot_code: string | null; supplier_name: string | null };
/** Every item on hand with its own cost. Items with no known cost are listed and counted, never valued at zero. */
export async function inventoryValuation(tx: Tx, limit = 5000) {
  const rows = await tx<ValuationRow[]>`
    select i.item_code, i.display_name, i.brand, i.status, i.location_code, i.age_days, c.cost_cents, c.cost_status, l.lot_code, s.name as supplier_name
    from v_items i join item_costs c on c.item_id = i.id left join purchase_lots l on l.id = i.lot_id left join suppliers s on s.id = l.supplier_id
    where i.status in ('in_stock','processing','listed','reserved','returned') order by i.item_seq limit ${limit}`;
  const snap = await inventorySnapshot(tx, true);
  return { rows, knownCents: snap.costKnownCents, unitsKnown: snap.unitsCostKnown, unitsEstimated: snap.unitsCostEstimated, unitsUnknown: snap.unitsCostUnknown, units: snap.units };
}

/** Money spent on inventory next to money earned from sales, month by month. Buying inventory is not an expense until the item sells. */
export async function purchasesVsSales(tx: Tx, p: Period, now = new Date()) {
  let from = new Date(p.from); const to = new Date(p.to);
  const e = (await tx`select (select min(purchase_date)::text from purchase_lots) as p, (select min(sold_at) from v_sale_profit) as s`)[0] as { p: string | null; s: Date | null };
  const starts = [e.p ? localDate(e.p) : null, e.s].filter((x): x is Date => !!x);
  if (!starts.length) return [];
  const first = starts.reduce((a, b) => (a < b ? a : b));
  const floor = new Date(first.getFullYear(), first.getMonth(), 1);
  if (from < floor) from = floor;
  const end = to > new Date(now.getTime() + 86400000) ? new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1) : to;
  const bounds: { f: Date; t: Date; label: string }[] = [];
  let f = new Date(from.getFullYear(), from.getMonth(), 1);
  while (f < end) { const t = new Date(f.getFullYear(), f.getMonth() + 1, 1); bounds.push({ f: f < from ? from : f, t: t < end ? t : end, label: f.toLocaleDateString("en-US", { month: "short", year: "numeric" }) }); f = t; }
  const out: { label: string; purchasesCents: number; purchasesUnknown: number; revenueCents: number; cogsKnownCents: number; unknownCostSales: number }[] = [];
  for (const b of bounds.slice(-36)) {
    const s = await summary(tx, { from: b.f, to: b.t }); const c = await cashSummary(tx, { from: b.f, to: b.t });
    out.push({ label: b.label, purchasesCents: c.purchasesCents, purchasesUnknown: c.purchasesUnknown, revenueCents: s.revenueCents, cogsKnownCents: s.cogsKnownCents, unknownCostSales: s.unknownCostSales });
  }
  return out;
}

/** Everything the Money home screen shows, from the shared report functions. */
export async function dashboard(tx: Tx, p: Period) {
  const s = await summary(tx, p), cash = await cashSummary(tx, p), inv = await inventorySnapshot(tx, true), owed = await receivables(tx);
  return { summary: s, cash, inventory: inv, receivables: owed, receivablesCents: owed.reduce((a, r) => a + Number(r.outstanding), 0), unreconciled: await unreconciledCount(tx), settings: await accountingSettings(tx) };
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
};
const HIDE = new Set(["matched_id", "supplier_id", "channel_id", "source_document_id", "id", "created_at", "updated_at", "updated_by", "created_by", "item_id", "user_id", "lot_seq", "lot_code", "external_key", "import_batch_id", "sale_id", "order_id", "show_id", "pick_scanned_at", "pack_scanned_at"]);
const HEADLINE: Record<string, string[]> = {
  purchase_lots: ["total_landed_cents", "cost_basis", "purchase_date"], sales: ["gross_cents", "sold_at"], refunds: ["amount_cents", "restocked"], expenses: ["amount_cents", "category", "vendor"],
  payouts: ["amount_cents", "paid_on"], owner_equity: ["kind", "amount_cents"], bank_transactions: ["description", "amount_cents"], item_costs: ["cost_cents", "cost_status"],
};

function showValue(key: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return key.endsWith("_cents") ? "unknown" : "blank";
  if (key.endsWith("_cents") && (typeof v === "number" || (typeof v === "string" && /^-?\d+$/.test(v)))) return fmtCents(Number(v));
  if (key.endsWith("_bp") && typeof v === "number") return `${(v / 100).toFixed(2)}%`;
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return v.slice(0, 10);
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
};
export const AUDIT_ENTITIES = Object.keys(ENTITY).map((key) => ({ key, label: ENTITY_PLURAL[key] ?? key }));

export async function listAudit(tx: Tx, o: { entity?: string | null; beforeId?: number | null; limit?: number } = {}) {
  const rows = await tx`
    select a.id, a.at, a.user_id, a.action, a.entity, a.entity_id, a.before, a.after, p.display_name, p.email
    from audit_log a left join profiles p on p.user_id = a.user_id
    where true ${o.entity && ENTITY[o.entity] ? tx`and a.entity = ${o.entity}` : tx``} ${o.beforeId ? tx`and a.id < ${o.beforeId}` : tx``}
    order by a.id desc limit ${Math.min(o.limit ?? 100, 500)}`;
  return rows.map((r) => ({
    id: Number(r.id), at: r.at as Date, entity: r.entity as string, entityId: r.entity_id as string | null,
    who: (r.display_name as string) || (r.email as string) || (r.user_id ? "A team member" : "The system"),
    ...describeAudit(r as never),
  }));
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
export const EXPORT_NAMES = ["sales", "refunds", "purchases", "expenses", "payouts", "owner", "bank", "inventory", "audit"] as const;
export type ExportName = (typeof EXPORT_NAMES)[number];
export const EXPORT_TITLES: Record<ExportName, string> = {
  sales: "Sales detail", refunds: "Refunds and returns", purchases: "Purchases", expenses: "Expenses", payouts: "Marketplace payouts",
  owner: "Owner money in and out", bank: "Bank lines with match status", inventory: "Inventory value today", audit: "Change history",
};

export async function exportDataset(tx: Tx, name: ExportName, today = new Date()): Promise<Dataset> {
  const stamp = ymd(today);
  const make = (headers: string[], rows: (string | number | null)[][]): Dataset => ({ name, filename: `${name}-${stamp}.csv`, title: EXPORT_TITLES[name], headers, rows });
  if (name === "sales") {
    const r = await tx`
      select v.sale_id, v.sold_at, v.status, i.item_code, i.display_name, i.brand, i.category, c.name as channel, o.external_order_id, o.buyer, sh.title as show_title,
             v.gross_cents, v.discount_cents, v.shipping_charged_cents, v.refunded_cents, v.net_revenue_cents, v.fees_cents, v.fees_estimated, v.shipping_cost_cents,
             v.cogs_cents, v.cogs_known, v.cogs_status, v.restocked, v.profit_cents, l.lot_code, s.name as supplier
      from v_sale_profit v join v_items i on i.id = v.item_id left join channels c on c.id = v.channel_id left join orders o on o.id = v.order_id left join shows sh on sh.id = v.show_id
      left join purchase_lots l on l.id = i.lot_id left join suppliers s on s.id = l.supplier_id order by v.sold_at, v.sale_id`;
    return make(["sale_id", "sold_at", "status", "item_number", "item", "brand", "category", "where_sold", "order_number", "buyer", "live_show", "price", "discount", "shipping_charged", "refunded", "net_revenue",
      "fees", "fees_are_estimates", "shipping_cost", "cost_of_goods_sold", "cost_certainty", "returned_to_stock", "profit", "purchase", "supplier"],
      r.map((x) => [x.sale_id, iso(x.sold_at), x.status, x.item_code, x.display_name, x.brand, x.category, x.channel, x.external_order_id, x.buyer, x.show_title, dollars(x.gross_cents), dollars(x.discount_cents),
        dollars(x.shipping_charged_cents), dollars(x.refunded_cents), dollars(x.net_revenue_cents), dollars(x.fees_cents), x.fees_estimated ? "yes" : "no", dollars(x.shipping_cost_cents),
        x.cogs_known ? dollars(x.cogs_cents) : "", x.cogs_known ? x.cogs_status : "unknown", x.restocked ? "yes" : "no", dollars(x.profit_cents), x.lot_code, x.supplier]));
  }
  if (name === "refunds") {
    const r = await tx`select f.id, f.refunded_at, f.sale_id, i.item_code, f.amount_cents, f.fee_refund_cents, f.return_shipping_cents, f.item_returned, f.restocked, f.reason, f.external_ref
      from refunds f join sales s on s.id = f.sale_id join items i on i.id = s.item_id order by f.refunded_at, f.id`;
    return make(["refund_id", "refunded_at", "sale_id", "item_number", "amount_refunded", "fee_refunded_to_me", "return_shipping_i_paid", "item_came_back", "put_back_in_stock", "reason", "reference"],
      r.map((x) => [x.id, iso(x.refunded_at), x.sale_id, x.item_code, dollars(x.amount_cents), dollars(x.fee_refund_cents), dollars(x.return_shipping_cents), x.item_returned ? "yes" : "no", x.restocked ? "yes" : "no", x.reason, x.external_ref]));
  }
  if (name === "purchases") {
    const r = await tx`select l.lot_code, l.purchase_date::text as d, s.name as supplier, l.merchandise_cents, l.shipping_cents, l.tax_cents, l.discount_cents, l.total_landed_cents, l.cost_basis, l.allocation_method,
        l.qty_purchased, (select count(*)::int from items i where i.lot_id = l.id and i.status not in ('reserved_label','removed')) as items, l.payment_method, l.return_eligible, l.return_deadline::text as rd, l.notes,
        (select count(*)::int from documents d where d.lot_id = l.id and d.duplicate_of is null) as receipts
      from purchase_lots l left join suppliers s on s.id = l.supplier_id order by l.purchase_date nulls last, l.lot_seq`;
    return make(["purchase", "date", "supplier", "items_cost", "shipping", "tax", "discounts", "total_paid", "cost_certainty", "cost_split_method", "quantity_bought", "items_recorded", "paid_with", "returnable", "return_deadline", "receipts_attached", "notes"],
      r.map((x) => [x.lot_code, x.d, x.supplier, dollars(x.merchandise_cents), x.merchandise_cents === null ? "" : dollars(x.shipping_cents), x.merchandise_cents === null ? "" : dollars(x.tax_cents), x.merchandise_cents === null ? "" : dollars(x.discount_cents),
        dollars(x.total_landed_cents), x.cost_basis, x.allocation_method, x.qty_purchased, x.items, x.payment_method, x.return_eligible ? "yes" : "no", x.rd, x.receipts, x.notes]));
  }
  if (name === "expenses") {
    const r = await tx`select id, spent_on::text as d, category, amount_cents, vendor, note from expenses order by spent_on, created_at`;
    return make(["expense_id", "date", "category", "amount", "paid_to", "note"], r.map((x) => [x.id, x.d, categoryLabel(x.category), dollars(x.amount_cents), x.vendor, x.note]));
  }
  if (name === "payouts") {
    const r = await tx`select p.id, p.paid_on::text as d, c.name as channel, p.amount_cents, p.external_ref, p.note from payouts p left join channels c on c.id = p.channel_id order by p.paid_on, p.created_at`;
    return make(["payout_id", "date", "from", "amount", "reference", "note"], r.map((x) => [x.id, x.d, x.channel, dollars(x.amount_cents), x.external_ref, x.note]));
  }
  if (name === "owner") {
    const r = await tx`select id, happened_on::text as d, kind, amount_cents, note from owner_equity order by happened_on, created_at`;
    return make(["entry_id", "date", "type", "amount", "note"], r.map((x) => [x.id, x.d, x.kind === "contribution" ? "owner put money in" : "owner took money out", dollars(x.amount_cents), x.note]));
  }
  if (name === "bank") {
    const r = await tx`select id, account, posted_on::text as d, description, amount_cents, matched_kind, matched_id from bank_transactions order by posted_on, created_at`;
    const kinds: Record<string, string> = { purchase_lot: "purchase", expense: "expense", payout: "payout", owner_equity: "owner money", refund: "refund", ignored: "ignored (not business)" };
    return make(["bank_line_id", "account", "date", "description", "amount", "match_status", "matched_to", "matched_record_id"],
      r.map((x) => [x.id, x.account, x.d, x.description, dollars(x.amount_cents), x.matched_kind ? "matched" : "not matched yet", x.matched_kind ? kinds[x.matched_kind] ?? x.matched_kind : "", x.matched_id]));
  }
  if (name === "inventory") {
    const v = await inventoryValuation(tx, 100000);
    return make(["as_of", "item_number", "item", "brand", "status", "shelf_or_bin", "days_on_hand", "cost", "cost_certainty", "purchase", "supplier"],
      v.rows.map((x) => [stamp, x.item_code, x.display_name, x.brand, x.status, x.location_code, x.age_days, dollars(x.cost_cents), x.cost_status, x.lot_code, x.supplier_name]));
  }
  if (name === "audit") {
    const r = await tx`select a.id, a.at, p.email, a.user_id, a.action, a.entity, a.entity_id, a.before, a.after from audit_log a left join profiles p on p.user_id = a.user_id order by a.id desc limit 50000`;
    return make(["change_id", "when", "who", "action", "record_type", "record_id", "summary", "before", "after"],
      r.map((x) => { const d = describeAudit(x as never); return [Number(x.id), iso(x.at), x.email ?? x.user_id ?? "system", x.action, x.entity, x.entity_id,
        `${d.title}${d.changes.length ? ": " + d.changes.map((c) => `${c.field} ${c.before}${c.before && c.after ? " -> " : ""}${c.after}`).join("; ") : ""}`,
        x.before ? JSON.stringify(x.before) : "", x.after ? JSON.stringify(x.after) : ""]; }));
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
    "Refunds reduce revenue. When a refunded item is put back in stock its cost goes back to inventory and is not counted as cost of goods sold for that sale.", "",
    "Amounts are in dollars with two decimals. Timestamps are UTC (ISO 8601). Canceled sales are not included in sales detail.", "",
    "Files:", ...EXPORT_NAMES.map((x) => `  ${x}-${ymd(today)}.csv  ${EXPORT_TITLES[x]}`),
  ];
  files["READ-ME-FIRST.txt"] = strToU8(lines.join("\r\n"));
  return { filename: `resale-studio-for-accountant-${ymd(today)}.zip`, bytes: zipSync(files, { level: 6 }), files: Object.keys(files) };
}
