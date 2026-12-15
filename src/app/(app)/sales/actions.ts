"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { run, type Result } from "@/lib/action";
import { requireFin } from "@/lib/auth";
import { fileUrl } from "@/lib/storage";
import { UserError, cancelSale, recordRefund, recordSale, reverseRefund, updateRefund, updateSale, type SalePatch } from "@/server/core";
import { tzDayStart } from "@/server/reports";
import { todayISO } from "@/lib/time";
import { correctItemCost, isIsoDate, type CostBasis } from "@/server/purchases";
import { saleItemLookup } from "@/server/accounting";
import { requireFinWrite } from "../money/_ui/guard";
import { bool, cents, str } from "../money/_ui/form";

export type LookedUp = Awaited<ReturnType<typeof saleItemLookup>> & { photo_url: string | null };

export async function lookupItemAction(code: string): Promise<Result<LookedUp>> {
  return run(async () => {
    const ctx = await requireFin();
    const it = await ctx.db((tx) => saleItemLookup(tx, code));
    return { ...it, photo_url: await fileUrl(it.photo_path) };
  });
}

/**
 * A date she picked becomes noon that day in the business time zone, so the sale lands on the day she meant wherever
 * the server runs. Today keeps the actual time.
 */
function when(day: string | null): Date | null {
  if (!day) return null;
  if (!isIsoDate(day)) throw new UserError("That date doesn't look right.");
  const now = new Date();
  if (day === todayISO(now)) return now;
  const [y, m, d] = day.split("-").map(Number);
  const at = new Date(tzDayStart(y, m - 1, d).getTime() + 12 * 3600 * 1000);
  if (at > now) throw new UserError("That date is in the future.");
  return at;
}

export async function recordSaleAction(fd: FormData): Promise<Result<void>> {
  const nav: { to: string | null } = { to: null };
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const itemId = str(fd, "item_id");
    if (!itemId) throw new UserError("Scan or enter the item that sold first.");
    const gross = cents(fd, "price", "Price");
    if (gross === null || gross < 0) throw new UserError("Enter the price it sold for.");
    const inPerson = bool(fd, "in_person");
    const actualFees = bool(fd, "fees_actual");
    const mFee = actualFees ? cents(fd, "marketplace_fee", "Marketplace fee") ?? 0 : null;
    const pFee = actualFees ? cents(fd, "processing_fee", "Payment fee") ?? 0 : null;
    for (const [v, label] of [[cents(fd, "discount", "Discount"), "Discount"], [cents(fd, "shipping_charged", "Shipping charged"), "Shipping charged"], [cents(fd, "shipping_cost", "Shipping cost"), "Shipping cost"], [mFee, "Marketplace fee"], [pFee, "Payment fee"]] as const)
      if (v !== null && v < 0) throw new UserError(`${label} can't be negative.`);
    const out = await ctx.db((tx) => recordSale(tx, {
      itemId, channelId: str(fd, "channel_id"), soldAt: when(str(fd, "sold_on")), grossCents: gross,
      discountCents: cents(fd, "discount", "Discount") ?? 0, shippingChargedCents: inPerson ? 0 : cents(fd, "shipping_charged", "Shipping charged") ?? 0,
      // leaving the fee fields as the prefilled estimate records them as an estimate; typing real numbers records them as actual
      marketplaceFeeCents: mFee, processingFeeCents: pFee, shippingCostCents: inPerson ? 0 : cents(fd, "shipping_cost", "Shipping cost") ?? 0,
      userId: ctx.userId, noOrder: inPerson, order: inPerson ? null : { externalOrderId: str(fd, "order_number"), buyer: str(fd, "buyer") },
      // the box only appears when sales tax tracking is on: blank there means "not known yet" (null), never zero
      salesTaxCents: fd.has("sales_tax") ? cents(fd, "sales_tax", "Sales tax") : undefined,
      overrideHold: bool(fd, "override_hold"),
      overrideReason: String(fd.get("override_reason") ?? "").trim() || null,
    }));
    nav.to = `/sales/${out.saleId}?recorded=1${out.delistTasks ? `&delist=${out.delistTasks}` : ""}`;
  });
  if (r.ok && nav.to) { revalidatePath("/sales"); revalidatePath("/money"); redirect(nav.to); }
  return r;
}

export async function recordRefundAction(saleId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const amount = cents(fd, "amount", "Refund amount");
    if (amount === null || amount < 0) throw new UserError("Enter how much you gave back to the buyer. Use 0 if you only paid for return shipping.");
    const feeBack = cents(fd, "fee_refund", "Fees returned") ?? 0, ship = cents(fd, "return_shipping", "Return shipping") ?? 0;
    if (feeBack < 0 || ship < 0) throw new UserError("Amounts can't be negative.");
    const returned = bool(fd, "item_returned"), restock = returned && bool(fd, "restock");
    const taxBack = cents(fd, "sales_tax_refund", "Sales tax refunded") ?? 0;
    const out = await ctx.db((tx) => recordRefund(tx, { saleId, amountCents: amount, feeRefundCents: feeBack, returnShippingCents: ship, salesTaxRefundCents: taxBack, itemReturned: returned, restock, reason: str(fd, "reason"), refundedAt: when(str(fd, "refunded_on")), userId: ctx.userId }));
    return { message: out.itemStatus === "in_stock" ? "Refund recorded. The item is back in stock and can be sold again." : out.saleStatus === "refunded" ? "Refund recorded in full." : "Partial refund recorded." };
  });
  if (r.ok) { revalidatePath(`/sales/${saleId}`); revalidatePath("/sales"); revalidatePath("/money"); }
  return r;
}

const touch = (saleId: string) => { revalidatePath(`/sales/${saleId}`); revalidatePath("/sales"); revalidatePath("/money"); revalidatePath("/money/reports"); };

/** Correct a sale. Only fields she actually changed are sent on; a reason is required and kept in the change history. */
export async function updateSaleAction(saleId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const money = (k: string, label: string) => { if (!fd.has(k)) return undefined; const v = cents(fd, k, label); if (v === null) throw new UserError(`${label} can't be blank. Use 0 if there wasn't any.`); return v; };
    const patch: SalePatch = {
      grossCents: money("price", "Price"), discountCents: money("discount", "Discount"), shippingChargedCents: money("shipping_charged", "Shipping charged"),
      shippingCostCents: money("shipping_cost", "Shipping I paid"),
    };
    // fees are only treated as typed (and so "actual") when she changed them from what was shown
    const m = money("marketplace_fee", "Marketplace fee"), p = money("processing_fee", "Payment fee");
    if (m !== undefined && String(m) !== str(fd, "was_marketplace_fee")) patch.marketplaceFeeCents = m;
    if (p !== undefined && String(p) !== str(fd, "was_processing_fee")) patch.processingFeeCents = p;
    if (bool(fd, "fees_are_actual")) { patch.marketplaceFeeCents = m; patch.processingFeeCents = p; }
    if (fd.has("sales_tax")) patch.salesTaxCents = cents(fd, "sales_tax", "Sales tax");
    if (fd.has("channel_id")) patch.channelId = str(fd, "channel_id");
    const day = str(fd, "sold_on");
    if (day && day !== str(fd, "was_sold_on")) patch.soldAt = when(day) ?? undefined;
    if (fd.has("buyer")) patch.buyer = str(fd, "buyer");
    if (fd.has("order_number")) patch.externalOrderId = str(fd, "order_number");
    if (fd.has("reference")) patch.externalRef = str(fd, "reference");
    const out = await ctx.db((tx) => updateSale(tx, saleId, patch, { reason: str(fd, "reason"), userId: ctx.userId }));
    return { message: out.changed.length ? `Saved. Changed: ${out.changed.join(", ")}.` : "Nothing was different, so nothing was changed." };
  });
  if (r.ok) touch(saleId);
  return r;
}

/** Correct what the item cost, even after it sold. The cost on this sale follows. */
export async function correctCostAction(saleId: string, itemId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const certainty = (str(fd, "certainty") ?? "verified") as CostBasis;
    const amount = certainty === "unknown" ? null : cents(fd, "cost", "Cost");
    await ctx.db((tx) => correctItemCost(tx, itemId, amount, certainty, { reason: str(fd, "reason"), userId: ctx.userId }));
    return { message: certainty === "unknown" ? "The cost is marked unknown. Profit on this sale is blank until it's known." : "Cost saved. The profit on this sale has been worked out again." };
  });
  if (r.ok) { touch(saleId); revalidatePath("/purchases/costs"); }
  return r;
}

export async function cancelSaleAction(saleId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const reason = str(fd, "reason");
    if (!reason) throw new UserError("Add a short note saying why you're undoing this sale.");
    const out = await ctx.db((tx) => cancelSale(tx, saleId, { reason, userId: ctx.userId }));
    return { message: out.itemId ? "Sale undone. The item is back in stock, and any take-down requests it raised were withdrawn." : "Sale undone." };
  });
  if (r.ok) { touch(saleId); revalidatePath("/orders"); revalidatePath("/inventory"); }
  return r;
}

export async function refundCorrectionAction(saleId: string, refundId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const reason = str(fd, "reason");
    if (str(fd, "intent") === "reverse") {
      const out = await ctx.db((tx) => reverseRefund(tx, refundId, { reason, userId: ctx.userId }));
      return { message: out.itemStatus === "sold" || out.itemStatus === "shipped" ? "Refund reversed. The sale stands again and the item is marked sold." : "Refund reversed. The sale stands again." };
    }
    const money = (k: string, label: string) => { const v = cents(fd, k, label); if (v === null) throw new UserError(`${label} can't be blank. Use 0 if there wasn't any.`); return v; };
    const day = str(fd, "refunded_on");
    await ctx.db((tx) => updateRefund(tx, refundId, { amountCents: money("amount", "Refund amount"), feeRefundCents: money("fee_refund", "Fees returned"), returnShippingCents: money("return_shipping", "Return shipping"),
      salesTaxRefundCents: fd.has("sales_tax_refund") ? money("sales_tax_refund", "Sales tax refunded") : undefined, refundedAt: day && day !== str(fd, "was_refunded_on") ? when(day) ?? undefined : undefined, note: fd.has("note") ? str(fd, "note") : undefined },
      { reason, userId: ctx.userId }));
    return { message: "Refund corrected." };
  });
  if (r.ok) { touch(saleId); revalidatePath("/inventory"); }
  return r;
}
