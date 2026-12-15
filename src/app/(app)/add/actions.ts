"use server";
import { revalidatePath } from "next/cache";
import { can, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { classifyScan } from "@/lib/codes";
import { deleteFile, fileUrl } from "@/lib/storage";
import { UserError } from "@/server/core";
import * as inv from "@/server/inventory";
import * as intake from "@/server/intake";
import { aiCopyPath, displayCopyPath } from "@/server/photos";
import { lookupOnline, toPrefill, type OnlinePrefill } from "@/server/barcode-lookup";
import type { NewProductDraft } from "../inventory/actions";

type Picked = NonNullable<Awaited<ReturnType<typeof inv.getProductPick>>>;

export type FloorScan =
  | { kind: "label"; state: "ready" | "in_use" | "unknown"; code: string; label?: string }
  | { kind: "product"; product: Picked; lastCondition: string | null; onHand: number }
  | { kind: "new_barcode"; upc: string }
  | { kind: "bin"; bin: { id: string; code: string } }
  | { kind: "purchase"; id: string; code: string }
  | { kind: "other"; message: string };

/**
 * Any scan on the guided screen. A printed item label starts (or identifies) the item, a tag barcode or product label
 * fills in everything already known about that product, a bin label sets where things are going, and a purchase label
 * ties what follows to that purchase.
 */
export async function floorScanAction(raw: string) {
  const ctx = await requireUser();
  return run<FloorScan>(() => ctx.db(async (tx): Promise<FloorScan> => {
    const text = String(raw ?? "").slice(0, 120);
    const c = classifyScan(text);
    const product = async (id: string | undefined): Promise<FloorScan | null> => {
      const p = id ? await inv.getProductPick(tx, id) : null;
      return p ? { kind: "product", product: p, ...(await intake.productPrefill(tx, p.id)) } : null;
    };
    if (c.kind === "upc") {
      const hit = await inv.findProductByUpc(tx, c.value);
      return hit ? { kind: "product", product: hit, ...(await intake.productPrefill(tx, hit.id)) } : { kind: "new_barcode", upc: c.value };
    }
    if (c.kind === "product") {
      const id = (await tx<{ id: string }[]>`select id from products where product_code = ${c.value}`)[0]?.id;
      return (await product(id)) ?? { kind: "other", message: "That product label isn't in the system." };
    }
    if (c.kind === "location") { const b = await inv.resolveBin(tx, text); return { kind: "bin", bin: { id: b.id, code: b.code } }; }
    if (c.kind === "lot") {
      const lot = (await tx<{ id: string; lot_code: string }[]>`select id, lot_code from lot_labels where lot_code = ${c.value}`)[0];
      return lot ? { kind: "purchase", id: lot.id, code: lot.lot_code } : { kind: "other", message: "That purchase label isn't in the system." };
    }
    const hit = await inv.recoveryCheckLabel(tx, text);
    if (hit.state === "not_item" || !hit.code) return { kind: "other", message: "That isn't an item label, a tag barcode or a bin label." };
    return { kind: "label", state: hit.state, code: hit.code, label: hit.label };
  }));
}

export type OnlineView =
  | { state: "found"; prefill: OnlinePrefill }
  | { state: "own"; product: Picked }
  | { state: "not_found" | "failed" | "used_up" | "off" };

/**
 * A new store barcode: ask the outside product database (server side, at most about 5 seconds) and hand back a
 * prefill for the new product form. Her own catalog always wins. Nothing is saved as a product here.
 */
export async function lookupBarcodeAction(upc: string) {
  const ctx = await requireUser();
  return run<OnlineView>(async () => {
    if (!can(ctx, "inventory")) throw new UserError("Your account can look at inventory but can't add it.");
    const r = await lookupOnline((fn) => ctx.db(fn), String(upc ?? "").slice(0, 20));
    if (r.state === "own") {
      const product = await ctx.db((tx) => inv.getProductPick(tx, r.productId));
      return product ? { state: "own", product } : { state: "not_found" };
    }
    if (r.state !== "found") return { state: r.state };
    const { categories } = await ctx.db((tx) => inv.intakeSuggestions(tx));
    return { state: "found", prefill: toPrefill(r.product, categories) };
  });
}

export type FloorPayload = {
  labelCode: string | null;
  productId?: string | null; newProduct?: NewProductDraft | null; variantId?: string | null; size?: string; color?: string;
  quick?: { name?: string; brand?: string; category?: string; size?: string } | null;
  condition?: string | null; defects?: string | null; lotId?: string | null; binCode?: string | null;
};

/** The one save of the guided screen. Photos follow separately so a slow upload never holds the item back. */
export async function floorSaveAction(a: FloorPayload) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db(async (tx) => {
    const saved = await intake.floorSave(tx, { ...a, userId: ctx.userId });
    const product = saved.productId ? await inv.getProductPick(tx, saved.productId) : null;
    return { ...saved, product };
  }));
  if (res.ok) { revalidatePath("/inventory"); revalidatePath("/recovery"); }
  return res;
}

/** Undo the item just saved. Its photos are removed from storage as well as from the record. */
export async function undoLastAction(itemId: string) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db((tx) => intake.undoLast(tx, String(itemId))));
  if (res.ok) {
    for (const p of res.data.photoPaths) {
      // the original, its display copy (.view.jpg) and its AI copy (.ai.jpg)
      await deleteFile(p).catch(() => {});
      await deleteFile(displayCopyPath(p)).catch(() => {});
      await deleteFile(aiCopyPath(p)).catch(() => {});
    }
    revalidatePath("/inventory"); revalidatePath("/recovery");
  }
  return res.ok ? { ok: true as const, data: { mode: res.data.mode, itemCode: res.data.itemCode } } : res;
}

export type BatchPayload = { productId?: string | null; newProduct?: NewProductDraft | null; condition?: string | null; lotId?: string | null; cells: { size: string; color: string; qty: number }[] };

/**
 * Save a whole batch of the same product. Every unit gets its own number; the product is entered once.
 * The batch is recorded, and its labels are printed by batch, so someone else adding items at the same moment
 * can never end up in this print run.
 */
export async function addBatchAction(a: BatchPayload) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db(async (tx) => {
    const r = await intake.intakeBatchTracked(tx, { ...a, userId: ctx.userId });
    const product = await inv.getProductPick(tx, r.productId);
    if (!product) throw new UserError("The product couldn't be saved.");
    return { count: r.count, firstCode: r.firstCode, lastCode: r.lastCode, contiguous: r.contiguous, ids: r.ids, batchCode: r.batchCode, labelsHref: `/labels?batch=${r.batchCode}`, product };
  }));
  if (res.ok) revalidatePath("/inventory");
  return res;
}

// ---------- resolve missing info ----------

export type FixCard = intake.MissingItem & { photoUrl: string | null };

/** The next item missing this kind of information (after the given item number, to skip ahead), plus fresh counts. */
export async function nextMissingAction(kind: string, afterSeq = 0) {
  const ctx = await requireUser();
  return run(async () => {
    if (!intake.isMissingKind(kind)) throw new UserError("Pick what to fix.");
    const { item, counts } = await ctx.db(async (tx) => ({ item: await intake.nextMissing(tx, kind, Number(afterSeq) || 0), counts: await intake.missingCounts(tx) }));
    const card: FixCard | null = item ? { ...item, photoUrl: await fileUrl(item.photo_path) } : null;
    return { item: card, counts };
  });
}

export async function setSizeAction(itemId: string, size: string) {
  const ctx = await requireUser();
  const res = await run(async () => {
    if (!can(ctx, "inventory")) throw new UserError("Your account can look at inventory but can't change it.");
    await ctx.db((tx) => intake.setItemSize(tx, String(itemId), String(size ?? "")));
  });
  if (res.ok) revalidatePath("/inventory");
  return res;
}
