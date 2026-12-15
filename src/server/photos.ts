// Photography mode: shot lists, saving originals untouched, ordering, and AI suggestions a person confirms field by field.
// Every function takes a transaction already running as the signed-in user. No Next.js imports.
import { randomUUID } from "crypto";
import type { Tx } from "@/lib/db";
import { classifyScan } from "@/lib/codes";
import { getFile, putFile } from "@/lib/storage";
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

export type PhotoRow = { id: string; storage_path: string; shot_type: string; sort: number; is_original: boolean; bytes: number | null; created_at: Date };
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
  return tx<PhotoRow[]>`select id, storage_path, shot_type, sort, is_original, bytes, created_at from photos where item_id = ${itemId} order by sort, created_at`;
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

/**
 * Save a photo exactly as it came off the camera: same bytes, no resizing, no filters, no edits.
 * `aiCopy` is an optional small JPEG the phone makes only so AI can read it quickly; it never replaces the original.
 */
export async function savePhoto(tx: Tx, a: {
  itemId: string; itemCode: string; data: Buffer | Uint8Array; mime: string; filename?: string | null; shotType: string;
  width?: number | null; height?: number | null; userId?: string | null; aiCopy?: Buffer | Uint8Array | null;
}): Promise<PhotoRow> {
  const ext = extFor(a.mime, a.filename);
  if (!ext) throw new UserError("That file isn't a photo this app can keep. Use the camera, or pick a JPEG, PNG, HEIC or WebP picture.");
  if (!a.data.byteLength) throw new UserError("That photo came through empty. Please take it again.");
  if (a.data.byteLength > MAX_PHOTO_BYTES) throw new UserError("That photo is larger than 24 MB. Take it with the regular camera setting and try again.");
  if (classifyScan(a.itemCode).kind !== "item") throw new UserError("That item wasn't found.");
  const exists = (await tx`select 1 from items where id = ${a.itemId} and item_code = ${a.itemCode}`).length;
  if (!exists) throw new UserError("That item wasn't found.");
  const path = `photos/${a.itemCode}/${randomUUID()}.${ext}`;
  // the row goes in first so a person without permission is refused before any file is written
  const row = (await tx<PhotoRow[]>`
    insert into photos (item_id, storage_path, shot_type, is_original, width, height, bytes, sort, taken_by)
    values (${a.itemId}, ${path}, ${shotKey(a.shotType)}, true, ${a.width ?? null}, ${a.height ?? null}, ${a.data.byteLength},
            (select coalesce(max(sort), 0) + 1 from photos where item_id = ${a.itemId}), ${a.userId ?? null})
    returning id, storage_path, shot_type, sort, is_original, bytes, created_at`)[0];
  await putFile(path, a.data, a.mime || "application/octet-stream");
  if (a.aiCopy && a.aiCopy.byteLength && a.aiCopy.byteLength < 4 * 1024 * 1024) {
    try { await putFile(aiCopyPath(path), a.aiCopy, "image/jpeg"); } catch { /* the original is saved; AI can still try the original */ }
  }
  return row;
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

export const AI_FIELDS = ["brand", "product_type", "style", "color", "pattern", "size", "material", "condition", "defects", "possible_product", "keywords"] as const;
export type AiField = (typeof AI_FIELDS)[number];
export const AI_FIELD_NAMES: Record<AiField, string> = {
  brand: "Brand", product_type: "Type of item", style: "Style", color: "Color", pattern: "Pattern", size: "Size on the tag", material: "Material",
  condition: "Condition", defects: "Flaws seen", possible_product: "Might be this product", keywords: "Search words",
};
/** Fields that are saved onto the item or its product when accepted. Search words are kept with the suggestion for listing time. */
export const APPLY_FIELDS: AiField[] = ["brand", "product_type", "style", "color", "pattern", "size", "material", "condition", "defects", "possible_product"];
export const CONDITIONS = ["new_with_tags", "new_without_tags", "like_new", "good", "fair", "poor", "for_parts"] as const;

const AI_MIMES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };
const AI_MAX_BYTES = 3_600_000; // the AI service takes images up to about 5 MB once encoded

/** Read the pictures to send for identification: the small AI copy when there is one, else the original if it is a size and type AI accepts. */
export async function loadAiImages(photos: { storage_path: string }[], read: (p: string) => Promise<Buffer> = getFile): Promise<{ images: { data: Buffer; mime: string }[]; skipped: number }> {
  const images: { data: Buffer; mime: string }[] = [];
  let skipped = 0;
  for (const p of photos.slice(0, 8)) {
    let got: { data: Buffer; mime: string } | null = null;
    try { got = { data: await read(aiCopyPath(p.storage_path)), mime: "image/jpeg" }; } catch { /* no small copy */ }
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
  const productFields = (["brand", "product_type", "material", "possible_product"] as AiField[]).filter((f) => val(f));
  const variantFields = (["size", "color", "pattern", "style"] as AiField[]).filter((f) => val(f));
  let productId = item.product_id;
  if (!productId && (productFields.length || variantFields.length)) {
    const name = val("possible_product") || [val("brand"), val("product_type")].filter(Boolean).join(" ") || item.quick_name || "Unidentified item";
    productId = (await tx<{ id: string }[]>`
      insert into products (name, brand, category, material) values (${name}, ${val("brand") || null}, ${val("product_type") || null}, ${val("material") || null}) returning id`)[0].id;
    await tx`update items set product_id = ${productId} where id = ${item.id}`;
    applied.push(...productFields);
  } else if (productId && productFields.length) {
    const p = (await tx<{ brand: string | null; category: string | null; material: string | null; others: number }[]>`
      select brand, category, material, (select count(*)::int from items where product_id = ${productId} and id <> ${item.id}) as others from products where id = ${productId} for update`)[0];
    const set = (f: AiField, cur: string | null) => {
      if (!val(f)) return cur;
      if (cur && p.others > 0 && cur.toLowerCase() !== val(f).toLowerCase()) { kept.push(f); return cur; }
      applied.push(f); return val(f);
    };
    const brand = set("brand", p.brand), category = set("product_type", p.category), material = set("material", p.material);
    if (val("possible_product")) kept.push("possible_product"); // an existing product keeps its name
    await tx`update products set brand = ${brand}, category = ${category}, material = ${material} where id = ${productId}`;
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
