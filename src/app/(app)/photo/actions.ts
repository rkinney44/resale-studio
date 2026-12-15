"use server";
import { hydrateUploads, idempotencyDone } from "@/lib/uploads";
import { deleteFile } from "@/lib/storage";
import { revalidatePath } from "next/cache";
import { can, getCtx, requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import { normalizeItemCode } from "@/server/inventory";
import { aiConfigured, identifyItem } from "@/server/ai";
import {
  TEMPLATE_KEYS, acceptKeywords, aiCopyPath, applySuggestion, applyToIdentical, attachDisplayCopy, displayCopyPath, itemPhotos, loadAiImages, rejectSuggestion, removePhoto, reorderPhotos,
  savePhoto, saveTemplates, setCover, storeIdentification, type AiField, type TemplateKey,
} from "@/server/photos";

const NOT_ALLOWED = "Your account isn't set up for photos. Ask the owner if you need access.";

export type UploadPhotoResult =
  | { ok: true; data: { id: string; needsDisplayCopy: boolean } }
  /** retry: false means trying again can't help (the reason is final); signedOut means the session ended */
  | { ok: false; error: string; retry: boolean; signedOut?: boolean };

/**
 * Save one photo exactly as taken. Form fields: file (the original), itemCode, optional itemId, shot, width, height,
 * preview (small JPEG for AI reading), display (JPEG display copy of a HEIC original), idem (idempotency key: the same key
 * never creates a second photo), source ("inventory" refuses labels that aren't on an item yet, like the item page always did).
 * Called by the waiting-work queue, possibly much later and in the background, so it never redirects.
 */
export async function uploadPhoto(form: FormData): Promise<UploadPhotoResult> {
  const ctx = await getCtx();
  if (!ctx) return { ok: false, error: "You've been signed out. Sign in again and your waiting photos will finish uploading.", retry: true, signedOut: true };
  let final = false;
  const r = await run(async () => {
    try {
      if (!can(ctx, "photo")) throw new UserError(NOT_ALLOWED);
      const code = normalizeItemCode(String(form.get("itemCode") ?? ""));
      if (!code) throw new UserError("That item wasn't found.");
      const item = await ctx.db(async (tx) => (await tx<{ id: string; status: string }[]>`select id, status from items where item_code = ${code}`)[0]);
      if (!item) throw new UserError(`${code} isn't in the system, so this photo has nowhere to go. Save it to your phone, then remove it from the list.`);
      if (form.get("source") === "inventory" && item.status === "reserved_label") throw new UserError("That label isn't on an item yet.");
      const idem = String(form.get("idem") ?? "").trim() || null;
      // already saved by an earlier attempt whose answer never arrived: don't pull the big file through again
      const before = idem ? await ctx.db((tx) => idempotencyDone(tx, idem, ctx.userId)) : false;
      if (!before) {
        try { await hydrateUploads(form, ctx.userId); }
        catch { throw new Error("upload not found in storage"); } // the direct upload is gone or never finished: send it again
      }
      const file = form.get("file");
      const blank = !(file instanceof File) || file.size === 0;
      if (blank && !before) throw new UserError("No photo came through. Please take it again.");
      const bytes = async (k: string) => { const v = form.get(k); return v instanceof File && v.size > 0 ? Buffer.from(await v.arrayBuffer()) : null; };
      const n = (k: string) => { const v = Number(form.get(k)); return Number.isInteger(v) && v > 0 && v < 100000 ? v : null; };
      const f = blank ? null : (file as File);
      const row = await ctx.db(async (tx) => savePhoto(tx, {
        itemId: item.id, itemCode: code, data: f ? Buffer.from(await f.arrayBuffer()) : Buffer.from([0]), mime: f?.type ?? "image/jpeg", filename: f?.name ?? "photo.jpg",
        shotType: String(form.get("shot") ?? "other"), width: n("width"), height: n("height"), userId: ctx.userId,
        aiCopy: await bytes("preview"), displayCopy: await bytes("display"), idempotencyKey: idem,
      }));
      return { id: row.id, needsDisplayCopy: row.needs_display_copy };
    } catch (e) { if (e instanceof UserError || (e as { code?: string })?.code === "42501") final = true; throw e; }
  });
  revalidatePath("/photo", "layout"); revalidatePath("/inventory", "layout");
  return r.ok ? r : { ok: false, error: r.error, retry: !final };
}

/** Add a JPEG display copy to a stored HEIC photo, made by a browser that can read it. The original is not touched. */
export async function addDisplayCopy(photoId: string, form: FormData) {
  const ctx = await requireUser();
  const r = await run(async () => {
    if (!can(ctx, "photo")) throw new UserError(NOT_ALLOWED);
    const v = form.get("display");
    if (!(v instanceof File) || !v.size) throw new UserError("That preview couldn't be used.");
    const data = Buffer.from(await v.arrayBuffer());
    await ctx.db((tx) => attachDisplayCopy(tx, photoId, data));
  });
  if (r.ok) revalidatePath("/photo", "layout");
  return r;
}

export async function deletePhoto(photoId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => removePhoto(tx, photoId)));
  if (r.ok) { // the record is gone; now remove the stored picture and its small AI copy
    await deleteFile(r.data).catch(() => {});
    await deleteFile(aiCopyPath(r.data)).catch(() => {});
    await deleteFile(displayCopyPath(r.data)).catch(() => {});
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
    const result = await identifyItem(images, { userId: ctx.userId });
    if (!result.ok) throw new UserError(result.reason === "not_configured" ? "AI help isn't set up yet. You can fill in the details by hand."
      : result.limited ? `${result.message} Fill in the details by hand for now.`
      : `AI couldn't read the photos just now (${result.message}) Nothing was changed. You can try again or fill in the details by hand.`);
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
/** Keep the search words a person approved on the item, for listing time. */
export async function acceptSearchWords(suggestionId: string, words: string, checkedMyself: boolean) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => acceptKeywords(tx, { suggestionId, keywords: words, confirmedLow: checkedMyself, userId: ctx.userId })));
  revalidatePath("/photo", "layout");
  return r;
}
/** Give other identical items this item's product details (never its condition or flaws), after the person chose them. */
export async function shareWithIdentical(sourceItemId: string, targetItemIds: string[], sameSizeAndColor: boolean) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => applyToIdentical(tx, { sourceItemId, targetItemIds, sameSizeAndColor, copyKeywords: true })));
  revalidatePath("/photo", "layout"); revalidatePath("/inventory", "layout");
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
