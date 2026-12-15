"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { run, type Result } from "@/lib/action";
import { requireFin } from "@/lib/auth";
import { fileUrl } from "@/lib/storage";
import { UserError, recordRefund, recordSale } from "@/server/core";
import { isIsoDate } from "@/server/purchases";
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

/** A date she picked becomes noon that day, so the sale lands on the day she meant in any nearby time zone. Today keeps the actual time. */
function when(day: string | null): Date | null {
  if (!day) return null;
  if (!isIsoDate(day)) throw new UserError("That date doesn't look right.");
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  if (day === today) return now;
  const [y, m, d] = day.split("-").map(Number);
  const at = new Date(y, m - 1, d, 12);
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
    const out = await ctx.db((tx) => recordRefund(tx, { saleId, amountCents: amount, feeRefundCents: feeBack, returnShippingCents: ship, itemReturned: returned, restock, reason: str(fd, "reason"), refundedAt: when(str(fd, "refunded_on")), userId: ctx.userId }));
    return { message: out.itemStatus === "in_stock" ? "Refund recorded. The item is back in stock and can be sold again." : out.saleStatus === "refunded" ? "Refund recorded in full." : "Partial refund recorded." };
  });
  if (r.ok) { revalidatePath(`/sales/${saleId}`); revalidatePath("/sales"); revalidatePath("/money"); }
  return r;
}
