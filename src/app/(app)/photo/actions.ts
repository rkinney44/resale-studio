"use server";
import { hydrateUploads } from "@/lib/uploads";
import { deleteFile } from "@/lib/storage";
import { revalidatePath } from "next/cache";
import { can, requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import { aiConfigured, identifyItem } from "@/server/ai";
import {
  TEMPLATE_KEYS, applySuggestion, itemPhotos, loadAiImages, rejectSuggestion, removePhoto, reorderPhotos, savePhoto, saveTemplates, setCover, storeIdentification,
  type AiField, type TemplateKey,
} from "@/server/photos";

const NOT_ALLOWED = "Your account isn't set up for photos. Ask the owner if you need access.";

/** Save one photo exactly as taken. The optional "preview" is a small copy used only for AI reading. */
export async function uploadPhoto(form: FormData) {
  const ctx = await requireUser();
  const r = await run(async () => {
    if (!can(ctx, "photo")) throw new UserError(NOT_ALLOWED);
    await hydrateUploads(form, ctx.userId);
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) throw new UserError("No photo came through. Please take it again.");
    const preview = form.get("preview");
    const data = Buffer.from(await file.arrayBuffer());
    const aiCopy = preview instanceof File && preview.size > 0 ? Buffer.from(await preview.arrayBuffer()) : null;
    const n = (k: string) => { const v = Number(form.get(k)); return Number.isInteger(v) && v > 0 && v < 100000 ? v : null; };
    const row = await ctx.db((tx) => savePhoto(tx, {
      itemId: String(form.get("itemId") ?? ""), itemCode: String(form.get("itemCode") ?? ""), data, mime: file.type, filename: file.name,
      shotType: String(form.get("shot") ?? "other"), width: n("width"), height: n("height"), userId: ctx.userId, aiCopy,
    }));
    return { id: row.id };
  });
  revalidatePath("/photo", "layout");
  return r;
}

export async function deletePhoto(photoId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => removePhoto(tx, photoId)));
  if (r.ok) { // the record is gone; now remove the stored picture and its small AI copy
    await deleteFile(r.data).catch(() => {});
    await deleteFile(r.data.replace(/\.[a-z0-9]+$/i, "") + ".ai.jpg").catch(() => {});
  }
  revalidatePath("/photo", "layout");
  return r;
}
export async function makeCover(itemId: string, photoId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => setCover(tx, itemId, photoId)));
  revalidatePath("/photo", "layout");
  return r;
}
export async function orderPhotos(itemId: string, ids: string[]) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => reorderPhotos(tx, itemId, ids)));
  revalidatePath("/photo", "layout");
  return r;
}

/** Ask AI to read this item's photos. The answer is stored as a suggestion only; nothing on the item changes. */
export async function suggestFromPhotos(itemId: string) {
  const ctx = await requireUser();
  const r = await run(async () => {
    if (!can(ctx, "photo")) throw new UserError(NOT_ALLOWED);
    if (!aiConfigured()) throw new UserError("AI help isn't set up yet. You can fill in the details by hand.");
    const photos = await ctx.db((tx) => itemPhotos(tx, itemId));
    if (!photos.length) throw new UserError("Take at least one photo first.");
    const { images, skipped } = await loadAiImages(photos);
    if (!images.length) throw new UserError("These photos are too large or in a format AI can't read. Retake one with this page and try again.");
    const result = await identifyItem(images);
    if (!result.ok) throw new UserError(result.reason === "not_configured" ? "AI help isn't set up yet. You can fill in the details by hand." : `AI couldn't read the photos just now (${result.message}). Nothing was changed. You can try again or fill in the details by hand.`);
    await ctx.db((tx) => storeIdentification(tx, itemId, result));
    return { used: images.length, skipped };
  });
  revalidatePath("/photo", "layout");
  return r;
}

export async function acceptSuggested(suggestionId: string, field: AiField, value: string, checkedMyself: boolean) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => applySuggestion(tx, { suggestionId, accept: { [field]: value }, confirmedLow: checkedMyself ? [field] : [], userId: ctx.userId })));
  revalidatePath("/photo", "layout");
  return r;
}
export async function dismissSuggestion(suggestionId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => rejectSuggestion(tx, suggestionId, ctx.userId)));
  revalidatePath("/photo", "layout");
  return r;
}

export async function saveShotLists(_prev: { error?: string; saved?: boolean } | null, form: FormData): Promise<{ error?: string; saved?: boolean }> {
  const ctx = await requireAdmin();
  const lists: Partial<Record<TemplateKey, string[]>> = {};
  for (const k of TEMPLATE_KEYS) lists[k] = String(form.get(k) ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const r = await run(() => ctx.db((tx) => saveTemplates(tx, lists)));
  revalidatePath("/photo", "layout");
  return r.ok ? { saved: true } : { error: r.error };
}
