"use server";
import { hydrateUploads } from "@/lib/uploads";
import { randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { can, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { fileUrl, putFile } from "@/lib/storage";
import { UserError } from "@/server/core";
import * as inv from "@/server/inventory";
import type { ManualStatus } from "./shared";

const PHOTO_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heic" };
const PHOTO_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Save one or more photos for an item. The file is stored exactly as it came from the camera (the original is never changed),
 * under photos/<item number>/, and a row is added to the item's photos.
 */
export async function uploadItemPhotos(fd: FormData) {
  const ctx = await requireUser();
  const res = await run(async () => {
    if (!can(ctx, "photo")) throw new UserError("Your account can't add photos. Ask the owner if you need access.");
    const code = inv.normalizeItemCode(String(fd.get("code") ?? ""));
    if (!code) throw new UserError("That item couldn't be found.");
    const item = await ctx.db(async (tx) => (await tx<{ id: string; status: string }[]>`select id, status from items where item_code = ${code}`)[0]);
    if (!item) throw new UserError("That item couldn't be found.");
    if (item.status === "reserved_label") throw new UserError("That label isn't on an item yet.");
    await hydrateUploads(fd, ctx.userId);
    const files = fd.getAll("photos").filter((f): f is File => typeof f !== "string" && f.size > 0);
    if (!files.length) throw new UserError("Choose a photo first.");
    let saved = 0;
    for (const f of files.slice(0, 12)) {
      const ext = PHOTO_TYPES[(f.type || "").toLowerCase()];
      if (!ext) throw new UserError("That file isn't a photo this app can keep. Use a JPEG, PNG, WebP or HEIC picture.");
      if (f.size > PHOTO_MAX_BYTES) throw new UserError("That photo is larger than 20 MB. Try the regular camera setting.");
      const path = await putFile(`photos/${code}/${randomUUID()}.${ext}`, Buffer.from(await f.arrayBuffer()), f.type);
      await ctx.db((tx) => inv.addPhoto(tx, { itemId: item.id, storagePath: path, bytes: f.size, userId: ctx.userId }));
      saved++;
    }
    return { saved, code };
  });
  if (res.ok) { revalidatePath(`/inventory/${res.data.code}`); revalidatePath("/inventory"); }
  return res;
}

export async function moveItemsAction(itemIds: string[], bin: string, reason = "move") {
  const ctx = await requireUser();
  const res = await run(() => ctx.db((tx) => inv.moveToBin(tx, itemIds, bin, reason === "batch" ? "batch" : "move")));
  if (res.ok) revalidatePath("/inventory", "layout");
  return res;
}

export async function updateItemAction(itemId: string, code: string, edit: inv.ItemEdit) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db((tx) => inv.updateItemDetails(tx, itemId, edit)));
  if (res.ok) revalidatePath(`/inventory/${code}`);
  return res;
}

export async function changeStatusAction(itemId: string, code: string, to: ManualStatus) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db((tx) => inv.changeItemStatus(tx, itemId, to)));
  if (res.ok) revalidatePath("/inventory", "layout");
  return res;
}

export async function setCostAction(itemId: string, code: string, amount: string, status: "verified" | "estimated" | "unknown") {
  const ctx = await requireUser();
  const res = await run(async () => {
    if (!ctx.canFin) throw new UserError("Only the owner can change what an item cost.");
    if (!["verified", "estimated", "unknown"].includes(status)) throw new UserError("Choose how sure you are about this cost.");
    const cents = status === "unknown" ? null : parseCents(amount);
    if (status !== "unknown" && (cents === null || cents < 0)) throw new UserError("Enter what it cost, like 12.50. If you don't know, choose \"I don't know yet\".");
    await ctx.db((tx) => inv.saveItemCost(tx, itemId, cents, status, ctx.userId));
  });
  if (res.ok) revalidatePath(`/inventory/${code}`);
  return res;
}

export type NewProductDraft = { name: string; brand?: string; category?: string; photoTemplate?: string; upc?: string; model?: string; description?: string; retailCents?: number | null };

export async function linkProductAction(itemId: string, code: string, a: { productId?: string | null; newProduct?: NewProductDraft | null; variantId?: string | null; size?: string; color?: string }) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db((tx) => inv.linkItemToProduct(tx, itemId, a)));
  if (res.ok) revalidatePath(`/inventory/${code}`);
  return res;
}

export async function searchProductsAction(q: string) {
  const ctx = await requireUser();
  return run(() => ctx.db((tx) => inv.searchProducts(tx, String(q ?? "").slice(0, 100))));
}

export async function productPickAction(id: string) {
  const ctx = await requireUser();
  return run(async () => {
    const p = await ctx.db((tx) => inv.getProductPick(tx, id));
    if (!p) throw new UserError("That product couldn't be found.");
    return p;
  });
}

export async function checkBinAction(code: string) {
  const ctx = await requireUser();
  return run(() => ctx.db((tx) => inv.resolveBin(tx, String(code ?? "").slice(0, 80))));
}

/** Anything scanned anywhere: what is it, and the few details worth showing. */
export async function scanAction(code: string) {
  const ctx = await requireUser();
  return run(async () => {
    const hit = await ctx.db((tx) => inv.scanLookup(tx, String(code ?? "").slice(0, 120)));
    return { ...hit, photoUrl: await fileUrl(hit.item?.photo_path) };
  });
}
