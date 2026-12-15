"use server";
import { revalidatePath } from "next/cache";
import { run, type Result } from "@/lib/action";
import { UserError, deleteAdjustment, recordAdjustment, undoWriteOff, writeOffItem, type AdjustmentKind, type WriteOffKind } from "@/server/core";
import { tzDayStart } from "@/server/reports";
import { isIsoDate } from "@/server/purchases";
import * as A from "@/server/accounting";
import { requireFinWrite } from "./_ui/guard";
import { bool, cents, str } from "./_ui/form";

type Msg = Result<{ message: string }>;
/** Noon on a typed calendar day in the business time zone, so the entry lands on the day she meant. */
function noonOn(day: string): Date {
  if (!isIsoDate(day)) throw new UserError("That date doesn't look right.");
  const [y, m, d] = day.split("-").map(Number);
  return new Date(tzDayStart(y, m - 1, d).getTime() + 12 * 3600 * 1000);
}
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
      if (intent === "purchase") { const lot = str(fd, "lot_id"); if (!lot) throw new UserError("Choose a purchase."); await A.matchTransaction(tx, txnId, "purchase_lot", lot, { reason: str(fd, "reason") }); return { message: "Matched to that purchase." }; }
      if (intent === "record") {
        const [kind, id] = (str(fd, "record") ?? "").split(":");
        if (!kind || !id) throw new UserError("Choose the record this bank line belongs to.");
        await A.matchTransaction(tx, txnId, kind as A.MatchKind, id, { reason: str(fd, "reason") });
        return { message: "Matched." };
      }
      if (intent === "tax") { await A.createTaxRemittanceFromTransaction(tx, txnId, ctx.userId); return { message: "Saved as sales tax you sent in." }; }
      if (intent === "ignore") { await A.matchTransaction(tx, txnId, "ignored"); return { message: "Ignored. It won't count as business money." }; }
      if (intent === "undo") { const u = await A.unmatchTransaction(tx, txnId); return { message: u.unmatched > 1 ? `Split undone: ${u.unmatched} bank lines are waiting again. The record they pointed to is still there.` : "Match undone. The record it pointed to is still there." }; }
      throw new UserError("Choose what this line is.");
    });
  });
  if (r.ok) done(["/money/bank", "/money/bank/match", "/money/expenses", "/money/payouts", "/money/owner"]);
  return r;
}

/** One record paid in several pieces: match the ticked bank lines to it. They must add up to the record exactly. */
export async function splitBankAction(fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const [kind, id] = (str(fd, "record") ?? "").split(":");
    const lines = fd.getAll("line").filter((v): v is string => typeof v === "string" && v !== "");
    if (!kind || !id) throw new UserError("Choose the record these lines add up to.");
    const out = await ctx.db((tx) => A.matchSplit(tx, kind as A.MatchKind, id, lines));
    return { message: `Matched ${out.lines} bank lines to that record.` };
  });
  if (r.ok) done(["/money/bank", "/money/bank/match"]);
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

// ---------- review list ----------
export async function resolveExceptionAction(id: string, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const intent = str(fd, "intent") ?? "";
    return ctx.db(async (tx) => {
      if (intent === "adjustment") {
        const made = await A.resolveExceptionAsAdjustment(tx, id, { kind: (str(fd, "kind") ?? "other") as AdjustmentKind, amountCents: cents(fd, "amount", "Amount"), happenedOn: str(fd, "happened_on"), note: str(fd, "note") }, ctx.userId);
        return { message: made.duplicate ? "That was already recorded, so nothing was added twice. Closed." : "Recorded and closed. It now counts in your reports." };
      }
      if (intent === "link_sale") { await A.resolveExceptionLinkToSale(tx, id, str(fd, "sale_ref") ?? "", str(fd, "note") ?? "", ctx.userId); return { message: "Linked to the sale and closed. Open the sale to record the refund or correct the fee." }; }
      if (intent === "expense") { await A.resolveExceptionAsExpense(tx, id, { category: str(fd, "category") ?? "other", amountCents: cents(fd, "amount", "Amount"), spentOn: str(fd, "spent_on") }, ctx.userId); return { message: "Recorded as an expense and closed." }; }
      if (intent === "dismiss") { await A.dismissException(tx, id, str(fd, "reason") ?? "", ctx.userId); return { message: "Dismissed. Your reason is kept with it." }; }
      if (intent === "add_bank_line") { await A.importBankLineFromException(tx, id, ctx.userId); return { message: "Added as its own bank line. It's waiting to be matched." }; }
      if (intent === "reopen") { await A.reopenException(tx, id); return { message: "Back in the waiting list." }; }
      throw new UserError("Choose what to do with this.");
    });
  });
  if (r.ok) done(["/money/exceptions", "/money/reports", "/money/bank", "/money/bank/match", "/money/expenses", "/money/adjustments"]);
  return r;
}

// ---------- tips and adjustments ----------
export async function saveAdjustmentAction(fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const amount = cents(fd, "amount", "Amount");
    if (amount === null) throw new UserError("Enter the amount. Use a minus sign for money that was taken from you.");
    const day = str(fd, "happened_on");
    const made = await ctx.db((tx) => recordAdjustment(tx, { kind: (str(fd, "kind") ?? "") as AdjustmentKind, amountCents: amount, channelId: str(fd, "channel_id"), saleId: str(fd, "sale_id"), orderRef: str(fd, "order_ref"),
      happenedAt: day ? noonOn(day) : null, externalRef: str(fd, "reference"), note: str(fd, "note"), userId: ctx.userId }));
    return { message: made.duplicate ? "An adjustment with that reference is already recorded for that marketplace, so nothing was added." : made.saleId ? "Added and tied to its sale." : "Added." };
  });
  if (r.ok) done(["/money/adjustments", "/money/reports", "/sales"]);
  return r;
}
export async function deleteAdjustmentAction(id: string, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    await ctx.db((tx) => deleteAdjustment(tx, id, { reason: str(fd, "reason"), userId: ctx.userId }));
    return { message: "Removed. The change history keeps what it was and why you removed it." };
  });
  if (r.ok) done(["/money/adjustments", "/money/reports", "/sales"]);
  return r;
}

// ---------- write-offs ----------
export async function writeOffAction(fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const code = str(fd, "item"); const itemId = str(fd, "item_id");
    if (!code && !itemId) throw new UserError("Scan or type the item number.");
    const out = await ctx.db(async (tx) => {
      const id = itemId ?? (await A.writeOffLookup(tx, code as string)).id;
      return writeOffItem(tx, id, (str(fd, "kind") ?? "") as WriteOffKind, { note: str(fd, "note"), date: str(fd, "happened_on"), userId: ctx.userId });
    });
    return { message: `Written off${out.costCents === null ? ". Its cost isn't known, so it's counted as one item with cost unknown, not as $0." : "."}${out.delistTasks ? " It was still listed, so a take-down to-do was added." : ""}` };
  });
  if (r.ok) done(["/money/writeoffs", "/money/reports", "/inventory"]);
  return r;
}
export async function undoWriteOffAction(id: string, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const out = await ctx.db((tx) => undoWriteOff(tx, id, { reason: str(fd, "reason"), userId: ctx.userId }));
    return { message: `Undone. The item is ${out.itemStatus.replace(/_/g, " ")} again.` };
  });
  if (r.ok) done(["/money/writeoffs", "/money/reports", "/inventory"]);
  return r;
}

// ---------- sales tax ----------
export async function saveSalesTaxSettingsAction(fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const v = await ctx.db((tx) => A.setSalesTaxSettings(tx, { track: bool(fd, "track"), note: str(fd, "note") }));
    return { message: v.track ? "Sales tax tracking is on." : "Sales tax tracking is off. Amounts already recorded are kept." };
  });
  if (r.ok) done(["/money/tax", "/sales/new"]);
  return r;
}
export async function setRemitsTaxAction(channelId: string, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const remits = str(fd, "remits") === "yes";
    await ctx.db((tx) => A.setMarketplaceRemitsTax(tx, channelId, remits));
    return { message: remits ? "Noted. Sales there are left out of the tax you may owe." : "Noted. Sales tax collected there counts toward the tax you may owe." };
  });
  if (r.ok) done(["/money/tax"]);
  return r;
}
export async function saveTaxRemittanceAction(id: string | null, fd: FormData): Promise<Msg> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    if (str(fd, "intent") === "delete" && id) { await ctx.db((tx) => A.deleteTaxRemittance(tx, id)); return { message: "Payment deleted." }; }
    await ctx.db((tx) => A.createTaxRemittance(tx, { paidOn: str(fd, "paid_on") ?? "", amountCents: cents(fd, "amount", "Amount"), periodNote: str(fd, "period_note"), note: str(fd, "note") }, ctx.userId));
    return { message: "Recorded. It comes off the tax you may owe, and it isn't an expense." };
  });
  if (r.ok) done(["/money/tax"]);
  return r;
}
