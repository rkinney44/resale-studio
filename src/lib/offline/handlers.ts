"use client";
// What "finish this job" means for each kind of waiting work. Every handler sends the job's idempotency key.
import { uploadPhoto } from "@/app/(app)/photo/actions";
import { uploadReceiptAction } from "@/app/(app)/purchases/actions";
import { queuedAssignBin, queuedScanPack, queuedScanPick, type QueuedResult } from "./actions";
import { makeCopies } from "./copies";
import type { Handler, HandlerResult } from "./queue";
import { MAX_UPLOAD_BYTES, TOO_LARGE_MESSAGE, UploadError, prepareUploads } from "@/lib/upload-client";

const s = (v: unknown) => (typeof v === "string" ? v : "");
const fromAction = (r: QueuedResult): HandlerResult => (r.ok ? { ok: true } : r);

/** payload: { itemCode, itemId?, shot, source? }. The file is sent untouched; small JPEG copies are made fresh on each try. */
export const photoHandler: Handler = async (job, io) => {
  if (!job.blob) return { ok: false, retry: false, error: "The photo file is no longer on this device, so it can't be uploaded. Please take it again." };
  if (job.blob.size > MAX_UPLOAD_BYTES) return { ok: false, retry: false, error: TOO_LARGE_MESSAGE };
  const file = new File([job.blob], job.blobName || "photo.jpg", { type: job.blobType || job.blob.type });
  const copies = await makeCopies(file);
  const fd = new FormData();
  fd.set("file", file); fd.set("itemCode", s(job.payload.itemCode)); fd.set("shot", s(job.payload.shot) || "other"); fd.set("idem", job.idempotencyKey);
  if (s(job.payload.source)) fd.set("source", s(job.payload.source));
  if (copies.ai) fd.set("preview", new File([copies.ai], "preview.jpg", { type: "image/jpeg" }));
  if (copies.view) fd.set("display", new File([copies.view], "display.jpg", { type: "image/jpeg" }));
  if (copies.width) fd.set("width", String(copies.width));
  if (copies.height) fd.set("height", String(copies.height));
  io.onProgress(0, file.size);
  try { await prepareUploads(fd, { onProgress: (p) => io.onProgress(p.loaded, p.total) }); }
  catch (e) {
    if (e instanceof UploadError) return { ok: false, retry: e.retryable || e.signedOut, signedOut: e.signedOut, error: e.message };
    return { ok: false, retry: true, error: "The upload didn't finish. It will try again by itself." };
  }
  const r = await uploadPhoto(fd);
  return r.ok ? { ok: true } : { ok: false, retry: r.retry, signedOut: r.signedOut, error: r.error };
};

/**
 * payload: { lotId?: string, kind?: string }. Sends a receipt photo or PDF through the purchases screen's own upload action.
 * That action is safe to repeat: it recognises a file it already has by its contents and answers "already uploaded".
 * It is told the upload is queued, so for a receipt with no purchase it does not try to open the review page.
 */
export const receiptHandler: Handler = async (job, io) => {
  if (!job.blob) return { ok: false, retry: false, error: "The receipt file is no longer on this device, so it can't be uploaded. Please add it again." };
  if (job.blob.size > MAX_UPLOAD_BYTES) return { ok: false, retry: false, error: TOO_LARGE_MESSAGE };
  const fd = new FormData();
  fd.set("file", new File([job.blob], job.blobName || "receipt", { type: job.blobType || job.blob.type }));
  if (s(job.payload.kind)) fd.set("kind", s(job.payload.kind));
  fd.set("queued", "1"); // the action answers instead of opening the receipt's review page
  io.onProgress(0, job.blob.size);
  try { await prepareUploads(fd, { onProgress: (p) => io.onProgress(p.loaded, p.total) }); }
  catch (e) {
    if (e instanceof UploadError) return { ok: false, retry: e.retryable || e.signedOut, signedOut: e.signedOut, error: e.message };
    return { ok: false, retry: true, error: "The upload didn't finish. It will try again by itself." };
  }
  const r = await uploadReceiptAction(s(job.payload.lotId) || null, fd);
  if (r.ok) return { ok: true };
  // this action can't tell us whether a problem is passing or final; its one passing answer is the generic one
  return { ok: false, retry: /Something went wrong/.test(r.error), error: r.error };
};

export const handlers: Record<string, Handler> = {
  photo: photoHandler,
  receipt: receiptHandler,
  assign_bin: async (job) => fromAction(await queuedAssignBin({ itemCode: s(job.payload.itemCode), binCode: s(job.payload.binCode), idempotencyKey: job.idempotencyKey })),
  scan_pick: async (job) => fromAction(await queuedScanPick({ code: s(job.payload.code), idempotencyKey: job.idempotencyKey })),
  scan_pack: async (job) => fromAction(await queuedScanPack({ orderId: s(job.payload.orderId), code: s(job.payload.code), idempotencyKey: job.idempotencyKey })),
};
