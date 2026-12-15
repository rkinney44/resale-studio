"use server";
import { hydrateUploads } from "@/lib/uploads";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { run, type Result } from "@/lib/action";
import { getFile, putFile } from "@/lib/storage";
import { UserError } from "@/server/core";
import { aiConfigured, extractReceipt } from "@/server/ai";
import * as P from "@/server/purchases";
import { requireFinWrite } from "../money/_ui/guard";
import { bool, cents, int, str } from "../money/_ui/form";

const MAX_BYTES = 20 * 1024 * 1024;

function purchaseInput(fd: FormData): P.PurchaseInput {
  const basis = (str(fd, "cost_basis") ?? "verified") as P.CostBasis;
  const unknown = basis === "unknown";
  return {
    supplierName: str(fd, "supplier"), purchaseDate: str(fd, "purchase_date"), costBasis: basis,
    merchandiseCents: unknown ? null : cents(fd, "merchandise", "Items"), totalCents: unknown ? null : cents(fd, "total", "Total paid"),
    shippingCents: cents(fd, "shipping", "Shipping"), taxCents: cents(fd, "tax", "Tax"), discountCents: cents(fd, "discount", "Discounts"),
    qtyPurchased: int(fd, "qty", "How many items"), paymentMethod: str(fd, "payment_method"),
    returnEligible: bool(fd, "return_eligible"), returnDeadline: str(fd, "return_deadline"), notes: str(fd, "notes"),
  };
}

export type DupWarning = { duplicates: P.ProbableDuplicate[] };

export async function createPurchaseAction(fd: FormData): Promise<Result<DupWarning>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const input = purchaseInput(fd);
    return ctx.db(async (tx) => {
      if (!bool(fd, "confirm_duplicate")) {
        const amt = P.resolveAmounts(input);
        const duplicates = await P.probableDuplicates(tx, { supplierName: input.supplierName, purchaseDate: input.purchaseDate, totalCents: amt.totalCents });
        if (duplicates.length) return { duplicates, id: null as string | null };
      }
      const made = await P.createPurchase(tx, input, ctx.userId);
      return { duplicates: [] as P.ProbableDuplicate[], id: made.id as string | null };
    });
  });
  if (!r.ok) return r;
  if (r.data.id) { revalidatePath("/purchases"); redirect(`/purchases/${r.data.id}?saved=1`); }
  return { ok: true, data: { duplicates: r.data.duplicates } };
}

export async function updatePurchaseAction(lotId: string, fd: FormData): Promise<Result<DupWarning>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const input = purchaseInput(fd);
    return ctx.db((tx) => P.updatePurchase(tx, lotId, input, ctx.userId, { reason: str(fd, "reason") }));
  });
  if (!r.ok) return r;
  revalidatePath("/purchases"); revalidatePath(`/purchases/${lotId}`);
  redirect(`/purchases/${lotId}?saved=1`);
}

export async function applyAllocationAction(lotId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const method = (str(fd, "method") ?? "equal") as P.AllocationMethod;
    const a = await ctx.db((tx) => P.applyAllocation(tx, lotId, method, ctx.userId));
    if (a.totalCents === null) return { message: "This purchase's cost is unknown, so its items stay marked as unknown (not $0)." };
    if (method === "manual") return { message: "Okay. Set each item's cost by hand below." };
    return { message: `${a.fellBack ? "Some items have no retail price, so the cost was split evenly instead. " : ""}${a.items} ${a.items === 1 ? "item" : "items"} updated.${a.check.exact ? " Everything adds up exactly." : ""}` };
  });
  if (r.ok) revalidatePath(`/purchases/${lotId}`);
  return r;
}

export async function overrideItemCostAction(lotId: string, itemId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const intent = str(fd, "intent") ?? "set";
    await ctx.db(async (tx) => {
      if (intent === "clear") return P.clearItemOverride(tx, lotId, itemId, ctx.userId);
      if (intent === "detach") return P.detachItem(tx, lotId, itemId, ctx.userId);
      const c = cents(fd, "cost", "Cost");
      if (c === null) throw new UserError("Enter this item's cost.");
      return P.overrideItemCost(tx, lotId, itemId, c, bool(fd, "estimated") ? "estimated" : "verified", ctx.userId);
    });
    return { message: intent === "clear" ? "Back to sharing the purchase cost." : intent === "detach" ? "Removed from this purchase." : "Saved." };
  });
  if (r.ok) { revalidatePath(`/purchases/${lotId}`); revalidatePath("/purchases/costs"); }
  return r;
}

export async function attachItemsAction(lotId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const a = await ctx.db((tx) => P.attachItems(tx, lotId, str(fd, "codes") ?? "", ctx.userId));
    const parts = [`${a.attached} ${a.attached === 1 ? "item" : "items"} added to this purchase.`];
    if (a.attached && !a.costKnown) parts.push("This purchase's cost is unknown, so their cost stays unknown.");
    if (a.alreadyHere) parts.push(`${a.alreadyHere} already here.`);
    if (a.inOtherPurchase.length) parts.push(`Left alone because they belong to another purchase: ${a.inOtherPurchase.slice(0, 8).map((x) => `${x.item_code} (${x.lot_code})`).join(", ")}${a.inOtherPurchase.length > 8 ? " and more" : ""}.`);
    if (a.notReady.length) parts.push(`Labels not attached to an item yet: ${a.notReady.slice(0, 8).join(", ")}.`);
    if (a.notFound.length) parts.push(`Not found: ${a.notFound.slice(0, 8).join(", ")}${a.notFound.length > 8 ? " and more" : ""}.`);
    return { message: parts.join(" ") };
  });
  if (r.ok) { revalidatePath(`/purchases/${lotId}`); revalidatePath("/purchases/costs"); }
  return r;
}

// ---------- receipts ----------

/** Upload a receipt. With lotId it is attached straight to that purchase; without, it goes to review before it can become a purchase. */
export async function uploadReceiptAction(lotId: string | null, fd: FormData): Promise<Result<{ message?: string; duplicate?: { href: string; label: string } }>> {
  const nav: { to: string | null } = { to: null };
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    await hydrateUploads(fd, ctx.userId);
    const file = fd.get("file");
    if (!(file instanceof File) || file.size === 0) throw new UserError("Choose a photo or PDF of the receipt first.");
    if (file.size > MAX_BYTES) throw new UserError("That file is larger than 20 MB. Try a smaller photo or a PDF.");
    const target = P.receiptPath(file.type, file.name);
    if (!target) throw new UserError("That file type isn't supported. Use a photo (JPG, PNG, HEIC, WebP) or a PDF.");
    const data = Buffer.from(await file.arrayBuffer());
    const sha256 = P.sha256Hex(data);
    const useAi = aiConfigured() && !lotId;
    const base = { kind: str(fd, "kind") ?? "receipt", filename: file.name || null, mime: target.mime, sha256, aiConfigured: useAi, userId: ctx.userId };

    const original = await ctx.db((tx) => P.findOriginal(tx, sha256));
    if (original) {
      await ctx.db((tx) => P.registerDocument(tx, { ...base, storagePath: original.storage_path }));
      return { duplicate: { href: original.lot_id ? `/purchases/${original.lot_id}` : `/purchases/receipts/${original.id}`, label: original.lot_code ? `purchase ${original.lot_code}` : "the receipt you uploaded before" } };
    }
    await putFile(target.path, data, target.mime);
    const reg = await ctx.db((tx) => P.registerDocument(tx, { ...base, storagePath: target.path }));
    if (reg.status === "duplicate") return { duplicate: { href: `/purchases/receipts/${reg.original.id}`, label: "the receipt you uploaded before" } };
    if (lotId) { await ctx.db((tx) => P.attachDocumentToPurchase(tx, reg.id, lotId, ctx.userId)); return { message: "Receipt attached to this purchase." }; }
    if (useAi) {
      // The AI reading is only ever a suggestion saved next to the receipt. Nothing becomes a purchase here.
      const out = await extractReceipt({ data, mime: target.mime }, { userId: ctx.userId });
      await ctx.db((tx) => P.saveExtraction(tx, reg.id, out));
    }
    // sent later by the waiting-work queue: nobody is on the page any more, so don't open the review page
    if (fd.get("queued") === "1") return { message: "Receipt uploaded. It's waiting for you under Receipts." };
    nav.to = `/purchases/receipts/${reg.id}`;
    return {};
  });
  if (r.ok) { revalidatePath("/purchases/receipts"); revalidatePath("/purchases/costs"); if (lotId) revalidatePath(`/purchases/${lotId}`); }
  if (r.ok && nav.to) redirect(nav.to);
  return r;
}

export async function rereadReceiptAction(docId: string): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    if (!aiConfigured()) throw new UserError("AI help isn't set up, so there's nothing to read it with. You can type the details in yourself.");
    const doc = await ctx.db((tx) => P.getDocument(tx, docId));
    if (!doc || doc.lot_id || doc.duplicate_of) throw new UserError("This receipt can't be read again.");
    const out = await extractReceipt({ data: await getFile(doc.storage_path), mime: doc.mime ?? "image/jpeg" }, { userId: ctx.userId });
    const status = await ctx.db((tx) => P.saveExtraction(tx, docId, out));
    return { message: status === "extracted" ? "Read again. Check the suggestions below." : "It couldn't be read this time. You can type the details in yourself." };
  });
  if (r.ok) revalidatePath(`/purchases/receipts/${docId}`);
  return r;
}

export type VerifyState = { matches?: P.ProbableDuplicate[] };

export async function verifyReceiptAction(docId: string, fd: FormData): Promise<Result<VerifyState>> {
  const nav: { to: string | null } = { to: null };
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const intent = str(fd, "intent") ?? "verify";
    if (intent === "discard") { await ctx.db((tx) => P.discardDocument(tx, docId)); nav.to = "/purchases/receipts"; return {}; }
    const attachTo = intent === "attach" ? str(fd, "attach_to") : intent.startsWith("same:") ? intent.slice(5) : null;
    if (intent === "attach" && !attachTo) throw new UserError("Choose which purchase this receipt belongs to.");
    if (!attachTo && !bool(fd, "checked")) throw new UserError("Tick the box to say you've checked these details against the receipt.");
    const lines: P.ReceiptLine[] = [];
    const n = Math.min(Number(str(fd, "line_count") ?? 0) || 0, 200);
    for (let i = 0; i < n; i++) lines.push({ description: str(fd, `line_desc_${i}`) ?? "", quantity: int(fd, `line_qty_${i}`, "Line quantity"), unitPriceCents: cents(fd, `line_price_${i}`, "Line price") });
    const basis = (str(fd, "cost_basis") ?? "verified") as P.CostBasis;
    const unknown = basis === "unknown";
    const purchase: P.PurchaseInput = attachTo ? { costBasis: "unknown" } : {
      supplierName: str(fd, "supplier"), purchaseDate: str(fd, "purchase_date"), costBasis: basis,
      merchandiseCents: unknown ? null : cents(fd, "merchandise", "Items"), totalCents: unknown ? null : cents(fd, "total", "Total paid"),
      shippingCents: cents(fd, "shipping", "Shipping"), taxCents: cents(fd, "tax", "Tax"), discountCents: cents(fd, "discount", "Discounts"),
      qtyPurchased: int(fd, "qty", "How many items"), paymentMethod: str(fd, "payment_method"),
    };
    if (!attachTo && !purchase.supplierName) throw new UserError("Who did you buy this from? Add the supplier.");
    const out = await ctx.db((tx) => P.verifyReceipt(tx, docId, { purchase, lines, kind: str(fd, "kind") ?? undefined, decision: attachTo ? { attachTo } : intent === "new" ? "new" : null }, ctx.userId));
    if (out.status === "probable_duplicate") return { matches: out.matches };
    nav.to = `/purchases/${out.lotId}?saved=1`;
    return {};
  });
  if (r.ok && nav.to) { revalidatePath("/purchases"); revalidatePath("/purchases/receipts"); revalidatePath("/purchases/costs"); redirect(nav.to); }
  return r;
}

// ---------- cost queue ----------

export async function costGroupAction(by: P.CostGroupBy, key: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const intent = str(fd, "intent") ?? "";
    return ctx.db(async (tx) => {
      if (intent === "skip") { const s = await P.skipGroup(tx, by, key, ctx.userId); return { message: `Set aside ${s.items} ${s.items === 1 ? "item" : "items"}. Their cost stays unknown.` }; }
      if (intent === "assign") {
        const lot = str(fd, "lot_id");
        if (!lot) throw new UserError("Choose a purchase.");
        const a = await P.assignGroupToPurchase(tx, by, key, lot, ctx.userId);
        const parts = [`${a.attached} ${a.attached === 1 ? "item" : "items"} linked to that purchase.`];
        if (a.attached && !a.costKnown) parts.push("That purchase's cost is unknown too, so they stay in this list.");
        if (a.inOtherPurchase.length) parts.push(`${a.inOtherPurchase.length} left alone because they already belong to another purchase.`);
        return { message: parts.join(" ") };
      }
      if (intent === "cost") {
        const c = cents(fd, "cost", "Cost");
        if (c === null) throw new UserError("Enter a cost.");
        const s = await P.setGroupCost(tx, by, key, { cents: c, mode: str(fd, "mode") === "total" ? "total" : "each", status: str(fd, "certainty") === "verified" ? "verified" : "estimated" }, ctx.userId);
        return { message: `Cost saved on ${s.items} ${s.items === 1 ? "item" : "items"}.` };
      }
      throw new UserError("Choose what to do with these items.");
    });
  });
  if (r.ok) revalidatePath("/purchases/costs");
  return r;
}

export async function bringBackSkippedAction(): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const n = await ctx.db((tx) => P.bringBackSkipped(tx));
    return { message: `${n} ${n === 1 ? "item is" : "items are"} back in the list.` };
  });
  if (r.ok) revalidatePath("/purchases/costs");
  return r;
}

/** Delete a purchase entered by mistake. Only possible when no items are in it; the reason is kept in the change history. */
export async function deletePurchaseAction(lotId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const out = await ctx.db((tx) => P.deletePurchase(tx, lotId, { reason: str(fd, "reason"), userId: ctx.userId }));
    return { message: `Purchase deleted.${out.receiptsReleased ? ` ${out.receiptsReleased} ${out.receiptsReleased === 1 ? "receipt is" : "receipts are"} back in the list of receipts to match.` : ""}` };
  });
  if (!r.ok) return r;
  revalidatePath("/purchases"); revalidatePath("/purchases/receipts"); revalidatePath("/money");
  redirect("/purchases?deleted=1");
}
