"use server";
import { revalidatePath } from "next/cache";
import { run, type Result } from "@/lib/action";
import { UserError } from "@/server/core";
import * as A from "@/server/accounting";
import { requireFinWrite } from "./_ui/guard";
import { bool, cents, str } from "./_ui/form";

type Msg = Result<{ message: string }>;
const done = (paths: string[]) => { for (const p of ["/money", ...paths]) revalidatePath(p); };

// ---------- expenses ----------
export async function saveExpenseAction(id: string | null, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    if (str(fd, "intent") === "delete" && id) { await ctx.db((tx) => A.deleteExpense(tx, id)); return { message: "Expense deleted." }; }
    const input = { spentOn: str(fd, "spent_on") ?? "", category: str(fd, "category") ?? "", amountCents: cents(fd, "amount", "Amount"), vendor: str(fd, "vendor"), note: str(fd, "note") };
    await ctx.db(async (tx) => { if (id) await A.updateExpense(tx, id, input); else await A.createExpense(tx, input, ctx.userId); });
    return { message: id ? "Changes saved." : "Expense added." };
  });
  if (r.ok) done(["/money/expenses", "/money/reports"]);
  return r;
}

// ---------- payouts ----------
export async function savePayoutAction(id: string | null, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    if (str(fd, "intent") === "delete" && id) { await ctx.db((tx) => A.deletePayout(tx, id)); return { message: "Payout deleted." }; }
    const input = { paidOn: str(fd, "paid_on") ?? "", amountCents: cents(fd, "amount", "Amount"), channelId: str(fd, "channel_id"), externalRef: str(fd, "reference"), note: str(fd, "note") };
    await ctx.db(async (tx) => { if (id) await A.updatePayout(tx, id, input); else await A.createPayout(tx, input); });
    return { message: id ? "Changes saved." : "Payout added. It counts as cash arriving, not as new sales." };
  });
  if (r.ok) done(["/money/payouts"]);
  return r;
}

// ---------- owner money ----------
export async function saveOwnerEntryAction(id: string | null, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    if (str(fd, "intent") === "delete" && id) { await ctx.db((tx) => A.deleteOwnerEntry(tx, id)); return { message: "Entry deleted." }; }
    const input = { happenedOn: str(fd, "happened_on") ?? "", kind: str(fd, "kind") ?? "", amountCents: cents(fd, "amount", "Amount"), note: str(fd, "note") };
    await ctx.db(async (tx) => { if (id) await A.updateOwnerEntry(tx, id, input); else await A.createOwnerEntry(tx, input); });
    return { message: id ? "Changes saved." : "Added." };
  });
  if (r.ok) done(["/money/owner"]);
  return r;
}

// ---------- bank ----------
export async function importBankAction(fd: FormData): Promise<Result<A.BankImportResult>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const text = fd.get("text");
    if (typeof text !== "string" || text.trim() === "") throw new UserError("Choose a CSV file first.");
    if (text.length > 8_000_000) throw new UserError("That file is very large. Export a shorter date range from your bank and import it in pieces.");
    const mapping: A.BankMapping = { date: str(fd, "col_date") ?? "", description: str(fd, "col_description") ?? "", amount: str(fd, "col_amount"), debit: str(fd, "col_debit"), credit: str(fd, "col_credit"), id: str(fd, "col_id"), flip: bool(fd, "flip") };
    if (str(fd, "amount_style") === "split") mapping.amount = null; else { mapping.debit = null; mapping.credit = null; }
    return ctx.db((tx) => A.importBankCsv(tx, { account: str(fd, "account"), filename: str(fd, "filename"), text, mapping, userId: ctx.userId }));
  });
  if (r.ok) done(["/money/bank", "/money/bank/match"]);
  return r;
}

export async function matchBankAction(txnId: string, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const intent = str(fd, "intent") ?? "";
    return ctx.db(async (tx) => {
      if (intent.startsWith("match:")) { const [, kind, id] = intent.split(":"); await A.matchTransaction(tx, txnId, kind as A.MatchKind, id); return { message: "Matched." }; }
      if (intent === "expense") { await A.createExpenseFromTransaction(tx, txnId, str(fd, "category") ?? "other", ctx.userId); return { message: "Saved as an expense." }; }
      if (intent === "payout") { await A.createPayoutFromTransaction(tx, txnId, str(fd, "channel_id")); return { message: "Saved as a payout." }; }
      if (intent === "owner") { await A.createOwnerEntryFromTransaction(tx, txnId); return { message: "Saved as your own money." }; }
      if (intent === "purchase") { const lot = str(fd, "lot_id"); if (!lot) throw new UserError("Choose a purchase."); await A.matchTransaction(tx, txnId, "purchase_lot", lot); return { message: "Matched to that purchase." }; }
      if (intent === "ignore") { await A.matchTransaction(tx, txnId, "ignored"); return { message: "Ignored. It won't count as business money." }; }
      if (intent === "undo") { await A.unmatchTransaction(tx, txnId); return { message: "Match undone. The record it pointed to is still there." }; }
      throw new UserError("Choose what this line is.");
    });
  });
  if (r.ok) done(["/money/bank", "/money/bank/match", "/money/expenses", "/money/payouts", "/money/owner"]);
  return r;
}

// ---------- method ----------
export async function setReviewedAction(fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const reviewed = str(fd, "reviewed") === "yes";
    await ctx.db((tx) => A.setAccountantReviewed(tx, reviewed));
    return { message: reviewed ? "Noted. Reports no longer say \"not reviewed by an accountant\"." : "Noted. Reports are labeled as not reviewed by an accountant." };
  });
  if (r.ok) done(["/money/method", "/money/reports"]);
  return r;
}

// ---------- bank preview (reads the file, saves nothing) ----------
export type BankPreview = {
  headers: string[]; total: number; mapping: Partial<A.BankMapping>; ready: boolean; problem: string | null;
  ok: number; failed: number; moneyInCents: number; moneyOutCents: number;
  rows: { line: number; ok: boolean; date: string; description: string; amountCents: number | null; error: string | null; raw: string }[];
};
export async function previewBankAction(text: string, mapping: Partial<A.BankMapping> | null, account: string): Promise<Result<BankPreview>> {
  return run(async () => {
    await requireFinWrite();
    if (typeof text !== "string" || text.trim() === "") throw new UserError("That file looks empty.");
    if (text.length > 8_000_000) throw new UserError("That file is very large. Export a shorter date range from your bank and import it in pieces.");
    const { headers, rows } = A.parseCsv(text);
    if (!headers.length || !rows.length) throw new UserError("Couldn't find any rows. Make sure it's a CSV file with a header row at the top.");
    const m = mapping ?? A.detectMapping(headers);
    const base: BankPreview = { headers, total: rows.length, mapping: m, ready: false, problem: null, ok: 0, failed: 0, moneyInCents: 0, moneyOutCents: 0, rows: [] };
    if (!m.date || !m.description || !(m.amount || m.debit || m.credit)) return { ...base, problem: "Choose which columns hold the date, the description and the amount." };
    let norm: A.BankRow[];
    try { norm = A.normalizeBankRows(rows, m as A.BankMapping, account.trim() || "business"); } catch (e) { if (e instanceof UserError) return { ...base, problem: e.message }; throw e; }
    for (const r of norm) { if (r.ok) { base.ok++; if (r.amountCents >= 0) base.moneyInCents += r.amountCents; else base.moneyOutCents += -r.amountCents; } else base.failed++; }
    const pick = [...norm.filter((r) => !r.ok).slice(0, 4), ...norm.filter((r) => r.ok).slice(0, 8)].sort((a, b) => a.line - b.line);
    base.rows = pick.map((r) => ({ line: r.line, ok: r.ok, date: r.ok ? r.postedOn : "", description: r.ok ? r.description : "", amountCents: r.ok ? r.amountCents : null, error: r.ok ? null : r.error,
      raw: Object.values(rows[r.line - 2] ?? {}).join(" | ").slice(0, 140) }));
    return { ...base, ready: base.ok > 0 };
  });
}
