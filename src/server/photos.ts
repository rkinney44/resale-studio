// Photography mode: shot lists, saving originals untouched, ordering, and AI suggestions a person confirms field by field.
// Every function takes a transaction already running as the signed-in user. No Next.js imports.
import { randomUUID } from "crypto";
import decodeHeic from "heic-decode";
import { encode as encodeJpeg } from "jpeg-js";
import type { Tx } from "@/lib/db";
import { classifyScan } from "@/lib/codes";
import { getFile, putFile } from "@/lib/storage";
import { withIdempotency } from "@/lib/uploads";
import { UserError } from "@/server/core";
import type { AiResult, Identification, Suggested } from "@/server/ai";

// ---------- shot lists ----------

export type TemplateKey = "apparel" | "footwear" | "handbag" | "general";
export type Shot = { key: string; label: string };
export type Templates = Record<TemplateKey, Shot[]>;
export const TEMPLATE_KEYS: TemplateKey[] = ["apparel", "footwear", "handbag", "general"];
export const TEMPLATE_NAMES: Record<TemplateKey, string> = { apparel: "Clothing", footwear: "Shoes", handbag: "Handbags", general: "Everything else" };

const shots = (...labels: string[]): Shot[] => labels.map((label) => ({ key: shotKey(label), label }));
export function shotKey(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "other";
}
export const DEFAULT_TEMPLATES: Templates = {
  apparel: shots("Front", "Back", "Brand label", "Size label", "Material label", "Condition or defects", "Measurements"),
  footwear: shots("Front", "Side", "Rear", "Sole", "Size label", "Defects"),
  handbag: shots("Exterior", "Interior", "Hardware", "Brand markings", "Condition", "Authenticity documentation"),
  general: shots("Front", "Back", "Detail", "Defects"),
};

function validShots(v: unknown): Shot[] | null {
  if (!Array.isArray(v)) return null;
  const out: Shot[] = [];
  for (const s of v) {
    const label = typeof s === "string" ? s : typeof (s as Shot)?.label === "string" ? (s as Shot).label : "";
    const clean = label.trim().slice(0, 40);
    if (!clean) continue;
    let key = typeof s === "object" && s && typeof (s as Shot).key === "string" && (s as Shot).key ? (s as Shot).key : shotKey(clean);
    while (out.some((o) => o.key === key)) key += "_2";
    out.push({ key, label: clean });
  }
  return out.length ? out : null;
}

/** Shot lists from the `photo_templates` setting, falling back to the built-in lists for anything missing or empty. */
export async function getTemplates(tx: Tx): Promise<Templates> {
  const saved = ((await tx<{ value: Record<string, unknown> }[]>`select value from settings where key = 'photo_templates'`)[0]?.value ?? {}) as Record<string, unknown>;
  const out = {} as Templates;
  for (const k of TEMPLATE_KEYS) out[k] = validShots(saved[k]) ?? DEFAULT_TEMPLATES[k];
  return out;
}

/** Save shot lists typed one per line. An empty list goes back to the built-in one. */
export async function saveTemplates(tx: Tx, lists: Partial<Record<TemplateKey, string[]>>): Promise<Templates> {
  const current = await getTemplates(tx);
  const value = {} as Templates;
  for (const k of TEMPLATE_KEYS) {
    const given = lists[k];
    if (given === undefined) { value[k] = current[k]; continue; }
    if (given.filter((x) => x.trim()).length > 20) throw new UserError("Keep each list to 20 photos or fewer.");
    value[k] = validShots(given) ?? DEFAULT_TEMPLATES[k];
  }
  const r = await tx`insert into settings (key, value) values ('photo_templates', ${tx.json(value)}) on conflict (key) do update set value = excluded.value, updated_at = now() returning key`;
  if (!r.length) throw new UserError("Only the owner or a partner can change the photo lists.");
  return value;
}

export function isTemplateKey(v: unknown): v is TemplateKey { return typeof v === "string" && (TEMPLATE_KEYS as string[]).includes(v); }

// ---------- items and their photos ----------

export type PhotoRow = {
  id: string; storage_path: string; shot_type: string; sort: number; is_original: boolean; bytes: number | null; created_at: Date;
  /** a JPEG made for showing a photo browsers can't draw (HEIC). The original at storage_path is never changed. */
  display_path: string | null; mime: string | null;
  /** true when the original is in a format most browsers can't show and no display copy exists yet */
  needs_display_copy: boolean;
};
const PHOTO_COLS = "id, storage_path, shot_type, sort, is_original, bytes, created_at, display_path, mime, needs_display_copy";
export type PhotoItem = {
  id: string; item_code: string; status: string; display_name: string; brand: string | null; size: string | null; color: string | null;
  condition: string | null; defects: string | null; product_id: string | null; variant_id: string | null; photo_template: TemplateKey | null;
  shared_photos_ok: boolean | null; location_code: string | null;
};

export async function photoItem(tx: Tx, rawCode: string): Promise<{ item: PhotoItem; photos: PhotoRow[] } | null> {
  const c = classifyScan(rawCode);
  if (c.kind !== "item") return null;
  const item = (await tx<PhotoItem[]>`
    select v.id, v.item_code, v.status, v.display_name, v.brand, v.size, v.color, v.condition, v.defects, v.product_id, v.variant_id,
           v.photo_template, p.shared_photos_ok, v.location_code
    from v_items v left join products p on p.id = v.product_id where v.item_code = ${c.value}`)[0];
  if (!item) return null;
  return { item, photos: await itemPhotos(tx, item.id) };
}

export function itemPhotos(tx: Tx, itemId: string) {
  return tx<PhotoRow[]>`select ${tx.unsafe(PHOTO_COLS)} from photos where item_id = ${itemId} order by sort, created_at`;
}

export type QueueItem = { id: string; item_code: string; display_name: string; size: string | null; color: string | null; location_code: string | null; age_days: number };
/** Items on hand that have no photos yet, oldest first. */
export async function photoQueue(tx: Tx, limit = 40): Promise<{ items: QueueItem[]; total: number }> {
  const where = tx`photo_count = 0 and status in ('in_stock','processing','returned')`;
  const items = await tx<QueueItem[]>`select id, item_code, display_name, size, color, location_code, age_days from v_items where ${where} order by coalesce(received_at, created_at), item_seq limit ${limit}`;
  const total = (await tx<{ n: number }[]>`select count(*)::int as n from v_items where ${where}`)[0].n;
  return { items, total };
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heic", "image/gif": "gif" };
export const MAX_PHOTO_BYTES = 24 * 1024 * 1024;

export function extFor(mime: string, filename?: string | null): string | null {
  const byMime = EXT[mime.toLowerCase()];
  if (byMime) return byMime;
  const m = filename?.toLowerCase().match(/\.(jpe?g|png|webp|heic|heif|gif)$/);
  return m ? (m[1] === "jpeg" ? "jpg" : m[1] === "heif" ? "heic" : m[1]) : null;
}
/** Where the smaller copy made for AI reading lives. It is never shown or listed; the original is the photo. */
export function aiCopyPath(storagePath: string): string { return storagePath.replace(/\.[a-z0-9]+$/i, "") + ".ai.jpg"; }
/** Where the JPEG display copy of a photo lives: next to the original, `<uuid>.view.jpg`. */
export function displayCopyPath(storagePath: string): string { return storagePath.replace(/\.[a-z0-9]+$/i, "") + ".view.jpg"; }
/** True for formats most browsers outside Apple's can't draw. */
export function needsDisplayCopy(storagePath: string): boolean { return /\.(heic|heif)$/i.test(storagePath); }
/**
 * The file to show for a photo: its display copy when there is one, otherwise the original.
 * Every thumbnail and gallery should use this instead of storage_path. Downloads and backups keep using storage_path (the original).
 */
export function photoDisplayPath(row: { storage_path: string; display_path?: string | null }): string { return row.display_path || row.storage_path; }
const isJpeg = (b: Buffer | Uint8Array) => b.byteLength > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const MAX_DISPLAY_BYTES = 6 * 1024 * 1024;

export const DISPLAY_LONGEST_SIDE = 2048;
const DISPLAY_QUALITY = 85;

/** Shrink RGBA pixels so the longest side is at most `max`, averaging each block of source pixels (no sharpening, no filters). */
export function shrinkRgba(src: Uint8Array | Uint8ClampedArray, w: number, h: number, max = DISPLAY_LONGEST_SIDE): { data: Uint8Array; width: number; height: number } {
  const scale = Math.min(1, max / Math.max(w, h));
  if (scale === 1) return { data: src instanceof Uint8Array ? src : new Uint8Array(src.buffer, src.byteOffset, src.byteLength), width: w, height: h };
  const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor((y * h) / H), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / H));
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor((x * w) / W), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / W));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const i = (yy * w + xx) * 4; r += src[i]; g += src[i + 1]; b += src[i + 2]; n++; }
      const o = (y * W + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return { data: out, width: W, height: H };
}

/**
 * Server-side JPEG display copy of a HEIC/HEIF original, for browsers that can't draw HEIC. Decoded with heic-decode
 * (libheif compiled to WebAssembly, no native code), shrunk to at most 2048 pixels on the longest side, saved as
 * JPEG quality 85 with jpeg-js. The original is never touched. Returns null for anything that isn't a readable HEIC,
 * and never throws: a photo that can't be converted simply stays marked as needing a display copy.
 */
export async function serverDisplayCopy(data: Buffer | Uint8Array, mime: string): Promise<Buffer | null> {
  const m = (mime || "").toLowerCase();
  if (m && m !== "image/heic" && m !== "image/heif") return null;
  try {
    const img = await decodeHeic({ buffer: data });
    if (!img?.width || !img?.height || !img.data?.length) return null;
    const small = shrinkRgba(img.data, img.width, img.height);
    const jpeg = encodeJpeg({ data: small.data, width: small.width, height: small.height }, DISPLAY_QUALITY).data;
    return isJpeg(jpeg) && jpeg.byteLength <= MAX_DISPLAY_BYTES ? Buffer.from(jpeg) : null;
  } catch { return null; }
}

/**
 * Save a photo exactly as it came off the camera: same bytes, no resizing, no filters, no edits.
 * `aiCopy` is an optional small JPEG the phone makes only so AI can read it quickly; it never replaces the original.
 * `displayCopy` is an optional JPEG the phone makes so a HEIC original can be shown in any browser; it is stored beside the
 * original as `<uuid>.view.jpg`. `idempotencyKey` makes a retried upload safe: the same key never creates a second photo.
 */
export async function savePhoto(tx: Tx, a: {
  itemId: string; itemCode: string; data: Buffer | Uint8Array; mime: string; filename?: string | null; shotType: string;
  width?: number | null; height?: number | null; userId?: string | null; aiCopy?: Buffer | Uint8Array | null;
  displayCopy?: Buffer | Uint8Array | null; idempotencyKey?: string | null;
}): Promise<PhotoRow> {
  const ext = extFor(a.mime, a.filename);
  if (!ext) throw new UserError("That file isn't a photo this app can keep. Use the camera, or pick a JPEG, PNG, HEIC or WebP picture.");
  if (!a.data.byteLength) throw new UserError("That photo came through empty. Please take it again.");
  if (a.data.byteLength > MAX_PHOTO_BYTES) throw new UserError("That photo is larger than 24 MB. Take it with the regular camera setting and try again.");
  if (classifyScan(a.itemCode).kind !== "item") throw new UserError("That item wasn't found.");
  const exists = (await tx`select 1 from items where id = ${a.itemId} and item_code = ${a.itemCode}`).length;
  if (!exists) throw new UserError("That item wasn't found.");
  const save = async (): Promise<{ id: string }> => {
    const path = `photos/${a.itemCode}/${randomUUID()}.${ext}`;
    const mime = (a.mime || "").toLowerCase() || (ext === "jpg" ? "image/jpeg" : `image/${ext}`);
    // the row goes in first so a person without permission is refused before any file is written
    const row = (await tx<{ id: string }[]>`
      insert into photos (item_id, storage_path, shot_type, is_original, width, height, bytes, sort, taken_by, mime, needs_display_copy)
      values (${a.itemId}, ${path}, ${shotKey(a.shotType)}, true, ${a.width ?? null}, ${a.height ?? null}, ${a.data.byteLength},
              (select coalesce(max(sort), 0) + 1 from photos where item_id = ${a.itemId}), ${a.userId ?? null}, ${mime}, ${needsDisplayCopy(path)})
      returning id`)[0];
    await putFile(path, a.data, a.mime || "application/octet-stream");
    if (a.aiCopy && a.aiCopy.byteLength && a.aiCopy.byteLength < 4 * 1024 * 1024) {
      try { await putFile(aiCopyPath(path), a.aiCopy, "image/jpeg"); } catch { /* the original is saved; AI can still try the original */ }
    }
    // the phone's own JPEG copy when it sent a usable one; otherwise, for a HEIC, the server makes one
    const sent = a.displayCopy && a.displayCopy.byteLength && a.displayCopy.byteLength <= MAX_DISPLAY_BYTES && isJpeg(a.displayCopy) ? a.displayCopy : null;
    const view = sent ?? (needsDisplayCopy(path) ? await serverDisplayCopy(a.data, mime) : null);
    if (view) {
      try {
        await putFile(displayCopyPath(path), view, "image/jpeg");
        await tx`update photos set display_path = ${displayCopyPath(path)}, needs_display_copy = false where id = ${row.id}`;
      } catch { /* the original is saved; the photo stays marked as needing a display copy */ }
    }
    return { id: row.id };
  };
  // without a signed-in user there is nothing to tie a key to, so the save simply runs
  const saved = a.userId ? await withIdempotency(tx, a.idempotencyKey, a.userId, save) : await save();
  const row = saved ? (await tx<PhotoRow[]>`select ${tx.unsafe(PHOTO_COLS)} from photos where id = ${saved.id}`)[0] : undefined;
  // a retry of a photo that was saved and has since been removed: nothing to do, and nothing is created again
  if (!row) throw new UserError("That photo was already saved earlier and has since been removed.");
  return row;
}

/**
 * Add a display copy to a photo that has none yet (a HEIC saved from a browser that couldn't read it, later opened in one that can).
 * Never touches the original and never replaces an existing display copy.
 */
export async function attachDisplayCopy(tx: Tx, photoId: string, displayCopy: Buffer | Uint8Array): Promise<PhotoRow> {
  if (!displayCopy.byteLength || displayCopy.byteLength > MAX_DISPLAY_BYTES || !isJpeg(displayCopy)) throw new UserError("That preview couldn't be used.");
  const p = (await tx<PhotoRow[]>`select ${tx.unsafe(PHOTO_COLS)} from photos where id = ${photoId} for update`)[0];
  if (!p) throw new UserError("That photo wasn't found.");
  if (p.display_path) return p;
  const path = displayCopyPath(p.storage_path);
  const r = await tx<PhotoRow[]>`update photos set display_path = ${path}, needs_display_copy = false where id = ${photoId} returning ${tx.unsafe(PHOTO_COLS)}`;
  if (!r.length) throw new UserError("Your account can't add photos.");
  await putFile(path, displayCopy, "image/jpeg");
  return r[0];
}

/** Photos whose original can't be shown in most browsers and that have no display copy yet, oldest first. */
export function photosNeedingDisplayCopy(tx: Tx, limit = 200) {
  return tx<(PhotoRow & { item_id: string | null })[]>`select ${tx.unsafe(PHOTO_COLS)}, item_id from photos where needs_display_copy and display_path is null order by created_at limit ${limit}`;
}

/** Remove a photo from an item. Row level security only lets the owner or a partner do this. */
export async function removePhoto(tx: Tx, photoId: string): Promise<string> {
  const r = await tx<{ storage_path: string }[]>`delete from photos where id = ${photoId} returning storage_path`;
  if (!r.length) throw new UserError("Only the owner or a partner can remove a photo.");
  return r[0].storage_path; // the caller removes the stored file once the database change has committed
}

/** Put photos in the given order. The first one is the cover. */
export async function reorderPhotos(tx: Tx, itemId: string, orderedIds: string[]): Promise<void> {
  const current = (await tx<{ id: string }[]>`select id from photos where item_id = ${itemId} order by sort, created_at`).map((r) => r.id);
  const order = [...orderedIds.filter((id, i) => current.includes(id) && orderedIds.indexOf(id) === i), ...current.filter((id) => !orderedIds.includes(id))];
  if (!order.length) return;
  const r = await tx`
    update photos p set sort = v.n from (select unnest(${order}::uuid[]) as id, generate_series(1, ${order.length}) as n) v
    where p.id = v.id and p.item_id = ${itemId}`;
  if (!r.count) throw new UserError("Your account can't reorder photos.");
}
export async function setCover(tx: Tx, itemId: string, photoId: string): Promise<void> {
  const current = (await tx<{ id: string }[]>`select id from photos where item_id = ${itemId} order by sort, created_at`).map((r) => r.id);
  if (!current.includes(photoId)) throw new UserError("That photo wasn't found on this item.");
  await reorderPhotos(tx, itemId, [photoId, ...current.filter((id) => id !== photoId)]);
}

// ---------- AI suggestions ----------

export const AI_FIELDS = ["brand", "product_type", "subcategory", "style", "color", "pattern", "size", "material", "condition", "defects", "possible_product", "keywords"] as const;
export type AiField = (typeof AI_FIELDS)[number];
export const AI_FIELD_NAMES: Record<AiField, string> = {
  brand: "Brand", product_type: "Category", subcategory: "More specific kind", style: "Style", color: "Color", pattern: "Pattern", size: "Size on the tag", material: "Material",
  condition: "Condition", defects: "Flaws seen", possible_product: "Might be this product", keywords: "Search words",
};
/** Fields that are saved onto the item or its product when accepted. Search words are accepted separately with `acceptKeywords`. */
export const APPLY_FIELDS: AiField[] = ["brand", "product_type", "subcategory", "style", "color", "pattern", "size", "material", "condition", "defects", "possible_product"];
export const CONDITIONS = ["new_with_tags", "new_without_tags", "like_new", "good", "fair", "poor", "for_parts"] as const;

const AI_MIMES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };
const AI_MAX_BYTES = 3_600_000; // the AI service takes images up to about 5 MB once encoded

/** Read the pictures to send for identification: the small AI copy when there is one, else the original if it is a size and type AI accepts. */
export async function loadAiImages(photos: { storage_path: string; display_path?: string | null }[], read: (p: string) => Promise<Buffer> = getFile): Promise<{ images: { data: Buffer; mime: string }[]; skipped: number }> {
  const images: { data: Buffer; mime: string }[] = [];
  let skipped = 0;
  for (const p of photos.slice(0, 8)) {
    let got: { data: Buffer; mime: string } | null = null;
    try { got = { data: await read(aiCopyPath(p.storage_path)), mime: "image/jpeg" }; } catch { /* no small copy */ }
    // a HEIC original can't be sent to AI, but its JPEG display copy can
    if (!got && p.display_path) { try { const data = await read(p.display_path); if (data.byteLength <= AI_MAX_BYTES) got = { data, mime: "image/jpeg" }; } catch { /* no display copy file */ } }
    if (!got) {
      const mime = AI_MIMES[p.storage_path.split(".").pop()?.toLowerCase() ?? ""];
      if (mime) { try { const data = await read(p.storage_path); if (data.byteLength <= AI_MAX_BYTES) got = { data, mime }; } catch { /* unreadable */ } }
    }
    if (got) images.push(got); else skipped++;
  }
  return { images, skipped: skipped + Math.max(0, photos.length - 8) };
}

function normalize(raw: unknown): Record<string, Suggested<unknown>> {
  const out: Record<string, Suggested<unknown>> = {};
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  for (const f of AI_FIELDS) {
    const s = src[f] as Partial<Suggested<unknown>> | undefined;
    let value: unknown = s && typeof s === "object" ? s.value ?? null : null;
    if (typeof value === "string") value = value.trim() || null;
    if (Array.isArray(value)) { value = value.filter((x) => typeof x === "string" && x.trim()).map((x) => (x as string).trim()).slice(0, 10); if (!(value as string[]).length) value = null; }
    // anything that isn't clearly "high" or "medium" is treated as low, so it can never slip through unconfirmed
    const confidence = s && typeof s === "object" && (s.confidence === "high" || s.confidence === "medium") ? s.confidence : "low";
    out[f] = { value: value as never, confidence };
  }
  return out;
}

export type SuggestionRow = { id: string; item_id: string; status: string; model: string | null; suggestion: Record<string, Suggested<unknown>> & { _accepted?: Record<string, unknown> }; created_at: Date };

/** Keep what the AI said as a pending suggestion. Nothing is applied to the item here. */
export async function storeIdentification(tx: Tx, itemId: string, result: Extract<AiResult<Identification>, { ok: true }>): Promise<SuggestionRow> {
  const suggestion = normalize(result.data);
  return (await tx<SuggestionRow[]>`
    insert into ai_suggestions (item_id, kind, model, suggestion) values (${itemId}, 'identify', ${result.model}, ${tx.json(suggestion as never)})
    returning id, item_id, status, model, suggestion, created_at`)[0];
}

export async function latestSuggestion(tx: Tx, itemId: string): Promise<SuggestionRow | null> {
  return (await tx<SuggestionRow[]>`
    select id, item_id, status, model, suggestion, created_at from ai_suggestions where item_id = ${itemId} and kind = 'identify' order by created_at desc limit 1`)[0] ?? null;
}

function str(v: unknown): string { return typeof v === "string" ? v.trim() : ""; }

/**
 * Save the fields a person accepted. Rules:
 * - only fields in `accept` are written, with the value the person approved (they may have corrected it);
 * - a low confidence field is refused unless it is listed in `confirmedLow` (the "I checked this myself" tick);
 * - condition and flaws go on the item; brand, type and material go on its product; size, color, pattern and style choose or create the matching variant;
 * - a product shared with other items only has its blanks filled in, so one item's photos can't rewrite the others.
 */
export async function applySuggestion(tx: Tx, a: { suggestionId: string; accept: Partial<Record<AiField, string>>; confirmedLow?: AiField[]; userId?: string | null }): Promise<{ status: string; applied: AiField[]; kept: AiField[] }> {
  const s = (await tx<SuggestionRow[]>`select id, item_id, status, model, suggestion, created_at from ai_suggestions where id = ${a.suggestionId} and kind = 'identify' for update`)[0];
  if (!s) throw new UserError("That suggestion wasn't found.");
  if (s.status === "rejected") throw new UserError("That suggestion was dismissed. Ask for a new one.");
  const fields = (Object.keys(a.accept) as AiField[]).filter((f) => APPLY_FIELDS.includes(f) && str(a.accept[f]));
  if (!fields.length) throw new UserError("Choose at least one detail to accept.");
  const already = s.suggestion._accepted ?? {};
  for (const f of fields) {
    const sug = s.suggestion[f];
    if ((!sug || sug.confidence === "low") && !(a.confirmedLow ?? []).includes(f))
      throw new UserError(`"${AI_FIELD_NAMES[f]}" is a low confidence guess. Tick "I checked this myself" before accepting it.`);
  }
  const val = (f: AiField) => (fields.includes(f) ? str(a.accept[f]) : "");
  const item = (await tx<{ id: string; product_id: string | null; variant_id: string | null; quick_name: string | null }[]>`select id, product_id, variant_id, quick_name from items where id = ${s.item_id} for update`)[0];
  const applied: AiField[] = [], kept: AiField[] = [];

  // item
  if (val("condition")) {
    if (!(CONDITIONS as readonly string[]).includes(val("condition"))) throw new UserError("Choose a condition from the list.");
    await tx`update items set condition = ${val("condition")} where id = ${item.id}`; applied.push("condition");
  }
  if (val("defects")) { await tx`update items set defects = ${val("defects")} where id = ${item.id}`; applied.push("defects"); }

  // product
  const productFields = (["brand", "product_type", "subcategory", "material", "possible_product"] as AiField[]).filter((f) => val(f));
  const variantFields = (["size", "color", "pattern", "style"] as AiField[]).filter((f) => val(f));
  let productId = item.product_id;
  if (!productId && (productFields.length || variantFields.length)) {
    const name = val("possible_product") || [val("brand"), val("product_type")].filter(Boolean).join(" ") || item.quick_name || "Unidentified item";
    productId = (await tx<{ id: string }[]>`
      insert into products (name, brand, category, subcategory, material) values (${name}, ${val("brand") || null}, ${val("product_type") || null}, ${val("subcategory") || null}, ${val("material") || null}) returning id`)[0].id;
    await tx`update items set product_id = ${productId} where id = ${item.id}`;
    applied.push(...productFields);
  } else if (productId && productFields.length) {
    const p = (await tx<{ brand: string | null; category: string | null; subcategory: string | null; material: string | null; others: number }[]>`
      select brand, category, subcategory, material, (select count(*)::int from items where product_id = ${productId} and id <> ${item.id}) as others from products where id = ${productId} for update`)[0];
    const set = (f: AiField, cur: string | null) => {
      if (!val(f)) return cur;
      if (cur && p.others > 0 && cur.toLowerCase() !== val(f).toLowerCase()) { kept.push(f); return cur; }
      applied.push(f); return val(f);
    };
    const brand = set("brand", p.brand), category = set("product_type", p.category), subcategory = set("subcategory", p.subcategory), material = set("material", p.material);
    if (val("possible_product")) kept.push("possible_product"); // an existing product keeps its name
    await tx`update products set brand = ${brand}, category = ${category}, subcategory = ${subcategory}, material = ${material} where id = ${productId}`;
  }

  // variant: choose the matching size/color row for this product, or make it. Other items are never changed.
  if (productId && variantFields.length) {
    const cur = item.variant_id ? (await tx<{ size: string; color: string; pattern: string; material: string; style: string }[]>`select size, color, pattern, material, style from variants where id = ${item.variant_id}`)[0] : null;
    const want = {
      size: val("size") || cur?.size || "", color: val("color") || cur?.color || "", pattern: val("pattern") || cur?.pattern || "",
      material: cur?.material ?? "", style: val("style") || cur?.style || "",
    };
    await tx`insert into variants (product_id, size, color, pattern, material, style) values (${productId}, ${want.size}, ${want.color}, ${want.pattern}, ${want.material}, ${want.style}) on conflict do nothing`;
    const v = (await tx<{ id: string }[]>`select id from variants where product_id = ${productId} and size = ${want.size} and color = ${want.color} and pattern = ${want.pattern} and material = ${want.material} and style = ${want.style}`)[0];
    await tx`update items set variant_id = ${v.id} where id = ${item.id}`;
    applied.push(...variantFields);
  }

  const accepted: Record<string, unknown> = { ...already };
  for (const f of applied) accepted[f] = a.accept[f];
  const offered = APPLY_FIELDS.filter((f) => s.suggestion[f]?.value !== null && s.suggestion[f]?.value !== undefined);
  const status = offered.length > 0 && offered.every((f) => f in accepted) ? "accepted" : "partially_accepted";
  await tx`update ai_suggestions set status = ${status}, reviewed_by = ${a.userId ?? null}, reviewed_at = now(), suggestion = ${tx.json({ ...s.suggestion, _accepted: accepted } as never)} where id = ${s.id}`;
  return { status, applied, kept };
}

export async function rejectSuggestion(tx: Tx, suggestionId: string, userId?: string | null): Promise<void> {
  const r = await tx`update ai_suggestions set status = 'rejected', reviewed_by = ${userId ?? null}, reviewed_at = now() where id = ${suggestionId} and status = 'pending'`;
  if (!r.count) throw new UserError("That suggestion was already reviewed.");
}

// ---------- search words ----------

/** Tidy a list of search words: trimmed, lower case, no repeats, at most 20, each at most 40 characters. */
export function cleanKeywords(words: unknown): string[] {
  const list = Array.isArray(words) ? words : typeof words === "string" ? words.split(/[,\n]/) : [];
  const out: string[] = [];
  for (const w of list) {
    const k = typeof w === "string" ? w.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 40) : "";
    if (k && !out.includes(k)) out.push(k);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Save the search words a person accepted onto the item (`items.keywords`), so they are there when the listing is written.
 * The words are the ones the person approved (they may have edited the AI's list). Words already on the item are kept.
 * A low confidence list needs the "I checked this myself" tick, like every other field.
 */
export async function acceptKeywords(tx: Tx, a: { suggestionId: string; keywords: string[] | string; confirmedLow?: boolean; userId?: string | null }): Promise<string[]> {
  const s = (await tx<SuggestionRow[]>`select id, item_id, status, model, suggestion, created_at from ai_suggestions where id = ${a.suggestionId} and kind = 'identify' for update`)[0];
  if (!s) throw new UserError("That suggestion wasn't found.");
  if (s.status === "rejected") throw new UserError("That suggestion was dismissed. Ask for a new one.");
  const words = cleanKeywords(a.keywords);
  if (!words.length) throw new UserError("Add at least one search word.");
  if ((s.suggestion.keywords?.confidence ?? "low") === "low" && !a.confirmedLow) throw new UserError(`"Search words" is a low confidence guess. Tick "I checked this myself" before accepting it.`);
  const cur = (await tx<{ keywords: string[] }[]>`select keywords from items where id = ${s.item_id} for update`)[0];
  if (!cur) throw new UserError("That item wasn't found.");
  const merged = cleanKeywords([...(cur.keywords ?? []), ...words]);
  const r = await tx`update items set keywords = ${merged} where id = ${s.item_id}`;
  if (!r.count) throw new UserError("Your account can't change this item.");
  await tx`update ai_suggestions set reviewed_by = ${a.userId ?? null}, reviewed_at = now(), suggestion = ${tx.json({ ...s.suggestion, _accepted: { ...(s.suggestion._accepted ?? {}), keywords: words.join(", ") } } as never)} where id = ${s.id}`;
  return merged;
}

/** Search words typed by hand (no AI involved). Replaces the item's list. */
export async function setItemKeywords(tx: Tx, itemId: string, keywords: string[] | string): Promise<string[]> {
  const words = cleanKeywords(keywords);
  const r = await tx`update items set keywords = ${words} where id = ${itemId}`;
  if (!r.count) throw new UserError("Your account can't change this item.");
  return words;
}

// ---------- the same details for identical items ----------

export type IdenticalItem = { id: string; item_code: string; quick_name: string | null; location_code: string | null; reason: "same_name" | "same_product" };

/**
 * Other items that look like the same thing as this one and are still missing what this one now has:
 * - items with no product yet whose quick name matches this item's quick name (or its product's name), and
 * - items already on the same product that have no size/color chosen yet.
 * Only items still on hand are offered. This is a list to show a person; nothing is changed here.
 */
export async function identicalCandidates(tx: Tx, itemId: string, limit = 200): Promise<{ source: { id: string; product_id: string | null; variant_id: string | null; product_name: string | null }; items: IdenticalItem[] }> {
  const src = (await tx<{ id: string; product_id: string | null; variant_id: string | null; quick_name: string | null; product_name: string | null }[]>`
    select i.id, i.product_id, i.variant_id, i.quick_name, p.name as product_name from items i left join products p on p.id = i.product_id where i.id = ${itemId}`)[0];
  if (!src) throw new UserError("That item wasn't found.");
  if (!src.product_id) return { source: src, items: [] };
  const names = [src.quick_name, src.product_name].map((n) => (n ?? "").trim().toLowerCase()).filter(Boolean);
  const items = await tx<IdenticalItem[]>`
    select i.id, i.item_code, i.quick_name, l.code as location_code,
           case when i.product_id is null then 'same_name' else 'same_product' end as reason
    from items i left join locations l on l.id = i.location_id
    where i.id <> ${src.id} and i.status in ('in_stock','processing','returned')
      and ((i.product_id is null and ${names.length > 0} and lower(btrim(coalesce(i.quick_name, ''))) = any(${names}::text[]))
        or (i.product_id = ${src.product_id} and i.variant_id is null and ${src.variant_id !== null}))
    order by i.item_seq limit ${limit}`;
  return { source: src, items };
}

/**
 * Give other identical items the product details one item already has, after a person says so.
 * Only product-level facts travel: the product itself (brand, category, material, name) and, when `sameSizeAndColor`
 * is ticked, the size/color choice. Condition, flaws, measurements, notes and photos are about one physical item and are never copied.
 * Nothing confirmed is overwritten: an item that already has a different product, or already has a size/color, is skipped and reported.
 */
export async function applyToIdentical(tx: Tx, a: { sourceItemId: string; targetItemIds: string[]; sameSizeAndColor?: boolean; copyKeywords?: boolean }): Promise<{ updated: string[]; skipped: { item_code: string; why: string }[] }> {
  const src = (await tx<{ id: string; product_id: string | null; variant_id: string | null; keywords: string[] }[]>`select id, product_id, variant_id, keywords from items where id = ${a.sourceItemId}`)[0];
  if (!src) throw new UserError("That item wasn't found.");
  if (!src.product_id) throw new UserError("Accept this item's brand or type first, so there is something to share.");
  const ids = [...new Set(a.targetItemIds)].filter((id) => /^[0-9a-f-]{36}$/i.test(id) && id !== src.id).slice(0, 500);
  if (!ids.length) throw new UserError("Choose at least one other item.");
  const targets = await tx<{ id: string; item_code: string; product_id: string | null; variant_id: string | null; keywords: string[] }[]>`
    select id, item_code, product_id, variant_id, keywords from items where id in ${tx(ids)} order by item_seq for update`;
  if (!targets.length) throw new UserError("Those items couldn't be changed. They may not exist, or your account can't edit items.");
  const updated: string[] = [], skipped: { item_code: string; why: string }[] = [];
  for (const t of targets) {
    if (t.product_id && t.product_id !== src.product_id) { skipped.push({ item_code: t.item_code, why: "already has a different product" }); continue; }
    const variant = a.sameSizeAndColor && src.variant_id && !t.variant_id ? src.variant_id : t.variant_id;
    const keywords = a.copyKeywords && !(t.keywords ?? []).length ? src.keywords ?? [] : t.keywords ?? [];
    const changed = t.product_id !== src.product_id || variant !== t.variant_id || keywords.length !== (t.keywords ?? []).length;
    if (!changed) { skipped.push({ item_code: t.item_code, why: a.sameSizeAndColor && t.variant_id && t.variant_id !== src.variant_id ? "already has its own size or color" : "already has these details" }); continue; }
    const r = await tx`update items set product_id = ${src.product_id}, variant_id = ${variant}, keywords = ${keywords} where id = ${t.id}`;
    if (!r.count) throw new UserError("Your account can't change these items.");
    updated.push(t.item_code);
  }
  return { updated, skipped };
}
