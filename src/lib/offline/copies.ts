"use client";
// Browser-made JPEG copies of a photo. The original file is never changed, re-encoded or replaced: these are extra
// files made from it. Safari can decode HEIC, so on an iPhone or iPad this is where a HEIC photo gets the JPEG
// "display copy" that other browsers need. When the browser can't decode the file, every copy is null and the
// server marks the photo as needing a display copy.

export function isHeic(file: { type?: string; name?: string }): boolean {
  return /image\/hei[cf]/i.test(file.type ?? "") || /\.(heic|heif)$/i.test(file.name ?? "");
}

type Drawable = { source: CanvasImageSource; width: number; height: number; close: () => void };

async function decode(file: Blob): Promise<Drawable | null> {
  if (typeof createImageBitmap === "function") {
    try { const bmp = await createImageBitmap(file); return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() }; } catch { /* try an <img> next */ }
  }
  if (typeof Image === "undefined" || typeof URL === "undefined") return null;
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async"; img.src = url;
    await (img.decode ? img.decode() : new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error("decode")); }));
    if (!img.naturalWidth) throw new Error("decode");
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch { URL.revokeObjectURL(url); return null; }
}

function draw(d: Drawable, maxSide: number, quality: number): Promise<Blob | null> {
  const scale = Math.min(1, maxSide / Math.max(d.width, d.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(d.width * scale)); canvas.height = Math.max(1, Math.round(d.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve(null);
  ctx.drawImage(d.source, 0, 0, canvas.width, canvas.height);
  return new Promise((res) => canvas.toBlob((b) => res(b && b.type === "image/jpeg" && b.size > 0 ? b : null), "image/jpeg", quality));
}

export type Copies = {
  /** small JPEG for AI reading (longest side 1568 px) */
  ai: Blob | null;
  /** JPEG display copy (longest side 2048 px). Only made for HEIC originals; other formats display as they are. */
  view: Blob | null;
  width: number | null; height: number | null;
  /** false when this browser could not read the picture at all */
  decoded: boolean;
};

export async function makeCopies(file: Blob & { name?: string }): Promise<Copies> {
  const d = await decode(file);
  if (!d) return { ai: null, view: null, width: null, height: null, decoded: false };
  try {
    const ai = await draw(d, 1568, 0.85).catch(() => null);
    const view = isHeic(file) ? await draw(d, 2048, 0.85).catch(() => null) : null;
    return { ai, view, width: d.width, height: d.height, decoded: true };
  } finally { d.close(); }
}

/** A display copy for a photo that is already stored (drawn from an <img> that loaded), for filling in copies later. */
export async function displayCopyFromUrl(url: string): Promise<Blob | null> {
  try {
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) return null;
    const d = await decode(await res.blob());
    if (!d) return null;
    try { return await draw(d, 2048, 0.85); } finally { d.close(); }
  } catch { return null; }
}
