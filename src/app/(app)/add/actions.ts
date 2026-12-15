"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { classifyScan } from "@/lib/codes";
import { UserError } from "@/server/core";
import * as inv from "@/server/inventory";
import type { NewProductDraft } from "../inventory/actions";

export type SinglePayload = {
  productId?: string | null; newProduct?: NewProductDraft | null; variantId?: string | null; size?: string; color?: string;
  condition?: string | null; lotId?: string | null; binCode?: string | null;
};

/** Save one item. Returns its new number and the product (with its sizes and colors) so the next one starts prefilled. */
export async function addSingleAction(a: SinglePayload) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db(async (tx) => {
    const item = await inv.intakeSingle(tx, { ...a, userId: ctx.userId });
    const product = await inv.getProductPick(tx, item.productId);
    if (!product) throw new UserError("The product couldn't be saved.");
    return { id: item.id, code: item.item_code, locationCode: item.locationCode, product };
  }));
  if (res.ok) revalidatePath("/inventory");
  return res;
}

export type BatchPayload = { productId?: string | null; newProduct?: NewProductDraft | null; condition?: string | null; lotId?: string | null; cells: { size: string; color: string; qty: number }[] };

/** Save a whole batch of the same product. Every unit gets its own number; the product is entered once. */
export async function addBatchAction(a: BatchPayload) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db(async (tx) => {
    const r = await inv.intakeBatch(tx, { ...a, userId: ctx.userId });
    const product = await inv.getProductPick(tx, r.productId);
    if (!product) throw new UserError("The product couldn't be saved.");
    // Item numbers normally come out as one unbroken run. If someone else was adding items at the same moment they can interleave,
    // so the label link lists each number instead whenever the run has gaps and the list is short enough for a link.
    const labelsHref = r.contiguous || r.count > 150
      ? `/labels?from=${r.firstCode}&to=${r.lastCode}`
      : `/labels?items=${r.codes.join(",")}`;
    return { count: r.count, firstCode: r.firstCode, lastCode: r.lastCode, contiguous: r.contiguous, ids: r.ids, labelsHref, product };
  }));
  if (res.ok) revalidatePath("/inventory");
  return res;
}

export type AddScan =
  | { kind: "product"; product: NonNullable<Awaited<ReturnType<typeof inv.getProductPick>>> }
  | { kind: "new_barcode"; upc: string }
  | { kind: "bin"; bin: { id: string; code: string } }
  | { kind: "purchase"; id: string; code: string }
  | { kind: "item"; code: string; label: string; unused: boolean }
  | { kind: "unknown"; message: string };

/** A scan on the Add Item screen: a tag barcode picks (or starts) the product, a bin label picks the bin, a purchase label picks the purchase. */
export async function scanForAddAction(raw: string) {
  const ctx = await requireUser();
  return run<AddScan>(() => ctx.db(async (tx): Promise<AddScan> => {
    const c = classifyScan(String(raw ?? "").slice(0, 120));
    if (c.kind === "upc") {
      const product = await inv.findProductByUpc(tx, c.value);
      return product ? { kind: "product", product } : { kind: "new_barcode", upc: c.value };
    }
    if (c.kind === "product") {
      const id = (await tx`select id from products where product_code = ${c.value}`)[0]?.id as string | undefined;
      const product = id ? await inv.getProductPick(tx, id) : null;
      return product ? { kind: "product", product } : { kind: "unknown", message: "That product label isn't in the system." };
    }
    if (c.kind === "location") {
      const bin = await inv.resolveBin(tx, raw);
      return { kind: "bin", bin: { id: bin.id, code: bin.code } };
    }
    if (c.kind === "lot") {
      const lot = (await tx`select id, lot_code from lot_labels where lot_code = ${c.value}`)[0];
      return lot ? { kind: "purchase", id: lot.id, code: lot.lot_code } : { kind: "unknown", message: "That purchase label isn't in the system." };
    }
    if (c.kind === "item") {
      const hit = await inv.recoveryCheckLabel(tx, c.value);
      if (hit.state === "unknown") return { kind: "unknown", message: `${c.value} isn't in the system yet.` };
      return { kind: "item", code: c.value, label: hit.label ?? "", unused: hit.state === "ready" };
    }
    return { kind: "unknown", message: "Not sure what that code is. You can search for the product instead." };
  }));
}
