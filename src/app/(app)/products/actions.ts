"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { UserError } from "@/server/core";
import * as inv from "@/server/inventory";

export type ProductFormValues = {
  name: string; brand: string; model: string; upc: string; category: string; subcategory: string; description: string; material: string;
  retail: string; suggested: string; photoTemplate: string; authenticityNotes: string; sharedPhotosOk: boolean;
};

function money(label: string, text: string): number | null {
  if (!text.trim()) return null;
  const cents = parseCents(text);
  if (cents === null || cents < 0) throw new UserError(`${label} should be an amount like 68 or 68.00. Leave it blank if you don't know.`);
  return cents;
}
function toInput(v: ProductFormValues): inv.ProductInput {
  return {
    name: v.name, brand: v.brand, model: v.model, upc: v.upc, category: v.category, subcategory: v.subcategory, description: v.description, material: v.material,
    retailCents: money("Original retail price", v.retail ?? ""), suggestedPriceCents: money("Suggested price", v.suggested ?? ""),
    photoTemplate: v.photoTemplate, authenticityNotes: v.authenticityNotes, sharedPhotosOk: !!v.sharedPhotosOk,
  };
}

export async function saveProductAction(id: string | null, values: ProductFormValues) {
  const ctx = await requireUser();
  const res = await run(async () => {
    const input = toInput(values);
    if (id) { await ctx.db((tx) => inv.updateProduct(tx, id, input)); return { id }; }
    return { id: (await ctx.db((tx) => inv.createProduct(tx, input))).id };
  });
  if (res.ok) { revalidatePath("/products"); revalidatePath(`/products/${res.data.id}`); }
  return res;
}

export async function archiveProductAction(id: string, archived: boolean) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db((tx) => inv.setProductArchived(tx, id, archived)));
  if (res.ok) { revalidatePath("/products"); revalidatePath(`/products/${id}`); }
  return res;
}

export async function saveVariantAction(productId: string, variantId: string | null, v: inv.VariantInput) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db(async (tx) => {
    if (variantId) { await inv.updateVariant(tx, variantId, v); return; }
    await inv.requireInventoryWrite(tx);
    if (!Object.values(v).some((x) => (x ?? "").trim())) throw new UserError("Enter at least a size or a color.");
    const before = (await tx`select count(*)::int as n from variants where product_id = ${productId}`)[0].n as number;
    await inv.findOrCreateVariant(tx, productId, v);
    const after = (await tx`select count(*)::int as n from variants where product_id = ${productId}`)[0].n as number;
    if (after === before) throw new UserError("This product already has that exact size and color.");
  }));
  if (res.ok) revalidatePath(`/products/${productId}`);
  return res;
}

export async function deleteVariantAction(productId: string, variantId: string) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db((tx) => inv.deleteVariant(tx, variantId)));
  if (res.ok) revalidatePath(`/products/${productId}`);
  return res;
}
