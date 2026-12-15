// Photo saving for the mobile wave: retried uploads never duplicate, HEIC originals stay untouched beside a JPEG display copy,
// accepted search words are kept, and shared details for identical items never carry condition or flaws.
import { beforeAll, describe, expect, it } from "vitest";
import { createHash } from "crypto";
import { promises as fs } from "fs";
import { readFileSync } from "fs";
import path from "path";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core"); let photos: typeof import("@/server/photos");
let storage: typeof import("@/lib/storage"); let up: typeof import("@/lib/uploads");
let owner: string, photographer: string, fulfill: string;
let items: { id: string; item_code: string }[];
const sha = (b: Buffer | Uint8Array) => createHash("sha256").update(b).digest("hex");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(900, 3)]);
const heicBytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 31) % 256));

beforeAll(async () => {
  t = await testDb("photos");
  await fs.rm(process.env.LOCAL_STORAGE_DIR!, { recursive: true, force: true });
  core = await import("@/server/core"); photos = await import("@/server/photos"); storage = await import("@/lib/storage"); up = await import("@/lib/uploads");
  owner = await t.makeUser("owner"); photographer = await t.makeUser("photographer"); fulfill = await t.makeUser("fulfillment_assistant");
  items = await t.asUser(owner, (tx) => core.createItems(tx, { count: 12, quickName: "Blue floral wrap dress" }));
});

describe("a retried upload never creates a second photo", () => {
  it("the same idempotency key returns the same photo and stores one file", async () => {
    const item = items[0];
    const save = () => t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: JPEG, mime: "image/jpeg", shotType: "Front", userId: photographer, idempotencyKey: "photo-job-0001" }));
    const first = await save();
    const again = await save();       // the first answer was lost; the queue sends it again
    const third = await save();
    expect(again.id).toBe(first.id); expect(third.id).toBe(first.id); expect(again.storage_path).toBe(first.storage_path);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from photos where item_id = ${item.id}`))[0].n).toBe(1);
    expect((await up.listStored(`photos/${item.item_code}`)).length).toBe(1);
    // a different key is a different photo (a deliberate retake)
    const retake = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: JPEG, mime: "image/jpeg", shotType: "Front", userId: photographer, idempotencyKey: "photo-job-0002" }));
    expect(retake.id).not.toBe(first.id);
    expect((await t.asUser(owner, (tx) => photos.itemPhotos(tx, item.id))).map((p) => p.sort)).toEqual([1, 2]);
  });

  it("two attempts landing at the same moment still make one photo", async () => {
    const item = items[1];
    const save = () => t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: JPEG, mime: "image/jpeg", shotType: "Back", userId: photographer, idempotencyKey: "photo-job-race" }));
    const [a, b] = await Promise.all([save(), save()]);
    expect(a.id).toBe(b.id);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from photos where item_id = ${item.id}`))[0].n).toBe(1);
  });

  it("a refused save leaves no photo, and its key can be used once the problem is fixed", async () => {
    const item = items[2];
    await expect(t.asUser(fulfill, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: JPEG, mime: "image/jpeg", shotType: "Front", userId: fulfill, idempotencyKey: "photo-job-denied" }))).rejects.toThrow();
    await expect(t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: Buffer.from("x"), mime: "application/pdf", shotType: "Front", userId: photographer, idempotencyKey: "photo-job-badtype" }))).rejects.toThrow(/isn't a photo/);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from photos where item_id = ${item.id}`))[0].n).toBe(0);
    expect(await t.asUser(photographer, (tx) => up.idempotencyDone(tx, "photo-job-badtype", photographer))).toBe(false);
    // a retry of a photo the owner has since removed creates nothing
    const p = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: JPEG, mime: "image/jpeg", shotType: "Front", userId: photographer, idempotencyKey: "photo-job-removed" }));
    await t.asUser(owner, (tx) => photos.removePhoto(tx, p.id));
    await expect(t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: JPEG, mime: "image/jpeg", shotType: "Front", userId: photographer, idempotencyKey: "photo-job-removed" }))).rejects.toThrow(/already saved earlier/);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from photos where item_id = ${item.id}`))[0].n).toBe(0);
  });
});

describe("HEIC photos: original untouched, JPEG display copy beside it", () => {
  it("stores the original byte for byte and the display copy as <uuid>.view.jpg", async () => {
    const item = items[3];
    const row = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: heicBytes, mime: "image/heic", filename: "IMG_4411.HEIC", shotType: "Front", userId: photographer, displayCopy: JPEG, aiCopy: Buffer.from("small"), idempotencyKey: "heic-job-0001" }));
    expect(row.storage_path).toMatch(new RegExp(`^photos/${item.item_code}/[0-9a-f-]{36}\\.heic$`));
    expect(row.display_path).toBe(row.storage_path.replace(/\.heic$/, ".view.jpg"));
    expect(row).toMatchObject({ mime: "image/heic", needs_display_copy: false, is_original: true, bytes: heicBytes.byteLength });
    expect(sha(await storage.getFile(row.storage_path))).toBe(sha(heicBytes));   // never re-encoded
    expect((await storage.getFile(row.display_path!)).equals(JPEG)).toBe(true);
    expect(photos.photoDisplayPath(row)).toBe(row.display_path);
    // AI can't take HEIC: it reads the small AI copy, or failing that the JPEG display copy, never the HEIC itself
    expect((await photos.loadAiImages([row])).images.map((i) => i.data.toString())).toEqual(["small"]);
    const viaDisplay = await photos.loadAiImages([row], async (p) => { if (p.endsWith(".ai.jpg")) throw new Error("none"); return storage.getFile(p); });
    expect(viaDisplay.images.length).toBe(1); expect(viaDisplay.images[0].mime).toBe("image/jpeg"); expect(viaDisplay.images[0].data.equals(JPEG)).toBe(true);
    expect((await photos.loadAiImages([{ storage_path: row.storage_path }], async (p) => { if (p.endsWith(".ai.jpg")) throw new Error("none"); return storage.getFile(p); }))).toMatchObject({ images: [], skipped: 1 });
    // the shared view shows the display copy (0920); the original stays reachable as original_photo_path
    expect((await t.asUser(owner, (tx) => tx`select photo_path, original_photo_path from v_items where id = ${item.id}`))[0]).toEqual({ photo_path: row.display_path, original_photo_path: row.storage_path });
    // the SQL suggested to the integrator for a display_path column in v_items gives the display copy
    const viaSql = (await t.asUser(owner, (tx) => tx`select (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as display_path from items i where i.id = ${item.id}`))[0];
    expect(viaSql.display_path).toBe(row.display_path);
  });

  it("marks a HEIC with no display copy as needing one, without failing the save", async () => {
    const item = items[4];
    const none = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: heicBytes, mime: "", filename: "IMG_2.heif", shotType: "Back", userId: photographer }));
    expect(none).toMatchObject({ display_path: null, needs_display_copy: true, mime: "image/heic" });
    expect(photos.photoDisplayPath(none)).toBe(none.storage_path); // nothing better to show: the screen falls back to a neutral tile if it can't draw it
    // something that isn't a JPEG is not accepted as a display copy
    const bad = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: heicBytes, mime: "image/heic", shotType: "Label", userId: photographer, displayCopy: Buffer.from("not a jpeg at all") }));
    expect(bad).toMatchObject({ display_path: null, needs_display_copy: true });
    expect((await t.asUser(owner, (tx) => photos.photosNeedingDisplayCopy(tx))).map((p) => p.id).sort()).toEqual([none.id, bad.id].sort());
    // bytes that aren't a readable HEIC get no server copy (and the save still succeeded)
    expect(await photos.serverDisplayCopy(heicBytes, "image/heic")).toBeNull();

    // later, a browser that can read HEIC makes the copy: the original still isn't touched
    const fixed = await t.asUser(photographer, (tx) => photos.attachDisplayCopy(tx, none.id, JPEG));
    expect(fixed).toMatchObject({ display_path: photos.displayCopyPath(none.storage_path), needs_display_copy: false });
    expect(sha(await storage.getFile(none.storage_path))).toBe(sha(heicBytes));
    const other = Buffer.concat([JPEG, Buffer.from("different")]);
    await t.asUser(photographer, (tx) => photos.attachDisplayCopy(tx, none.id, other)); // a second copy never replaces the first
    expect((await storage.getFile(fixed.display_path!)).equals(JPEG)).toBe(true);
    await expect(t.asUser(photographer, (tx) => photos.attachDisplayCopy(tx, bad.id, Buffer.from("nope")))).rejects.toThrow(/couldn't be used/);
    await expect(t.asUser(fulfill, (tx) => photos.attachDisplayCopy(tx, bad.id, JPEG))).rejects.toThrow();
    expect((await t.asUser(owner, (tx) => photos.photosNeedingDisplayCopy(tx))).map((p) => p.id)).toEqual([bad.id]);
  });

  it("leaves ordinary photos alone: no display copy, shown as they are", async () => {
    const item = items[5];
    const row = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: JPEG, mime: "image/jpeg", shotType: "Front", userId: photographer }));
    expect(row).toMatchObject({ display_path: null, needs_display_copy: false, mime: "image/jpeg" });
    expect(photos.photoDisplayPath(row)).toBe(row.storage_path);
    expect(photos.needsDisplayCopy("photos/ITM-000001/a.HEIC")).toBe(true); expect(photos.needsDisplayCopy("photos/ITM-000001/a.jpg")).toBe(false);
    expect(photos.displayCopyPath("photos/ITM-000001/abc.heic")).toBe("photos/ITM-000001/abc.view.jpg");
  });
});

const suggestion = (over: Record<string, unknown> = {}) => ({ ok: true as const, model: "test-model", data: {
  brand: { value: "Lulus", confidence: "high" }, product_type: { value: "Dresses", confidence: "high" }, subcategory: { value: "Midi wrap dress", confidence: "medium" },
  color: { value: "Blue", confidence: "high" }, size: { value: "M", confidence: "high" }, material: { value: "Polyester", confidence: "high" },
  condition: { value: "good", confidence: "medium" }, defects: { value: "Loose thread at hem", confidence: "medium" },
  keywords: { value: ["Wrap Dress", "floral", " midi ", "floral"], confidence: "medium" }, possible_product: { value: "Lulus Floral Wrap Midi", confidence: "medium" }, ...over,
} as never });

describe("AI suggestions and confirmed data", () => {
  it("a later suggestion never changes anything a person accepted or typed", async () => {
    const item = items[6];
    // typed by hand
    await t.asUser(owner, (tx) => tx`update items set condition = 'new_with_tags', defects = 'None found', notes = 'Checked by Kaitlyn' where id = ${item.id}`);
    const first = await t.asUser(photographer, (tx) => photos.storeIdentification(tx, item.id, suggestion()));
    await t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: first.id, accept: { brand: "Lulus", product_type: "Dresses", subcategory: "Midi wrap dress", size: "M", color: "Blue" }, userId: owner }));
    const before = (await t.asUser(owner, (tx) => tx`select v.brand, v.category, v.subcategory, v.size, v.color, v.condition, v.defects, i.notes, i.product_id, i.variant_id, i.keywords from v_items v join items i on i.id = v.id where v.id = ${item.id}`))[0];
    expect(before).toMatchObject({ brand: "Lulus", category: "Dresses", subcategory: "Midi wrap dress", size: "M", color: "Blue", condition: "new_with_tags", defects: "None found", keywords: [] });

    // the AI is asked again and now disagrees about everything
    const second = await t.asUser(photographer, (tx) => photos.storeIdentification(tx, item.id, suggestion({
      brand: { value: "Zara", confidence: "high" }, product_type: { value: "Skirts", confidence: "high" }, subcategory: { value: "Maxi", confidence: "high" }, size: { value: "XL", confidence: "high" },
      color: { value: "Red", confidence: "high" }, condition: { value: "poor", confidence: "high" }, defects: { value: "Torn", confidence: "high" }, keywords: { value: ["red", "skirt"], confidence: "high" },
    })));
    expect(second.status).toBe("pending");
    const after = (await t.asUser(owner, (tx) => tx`select v.brand, v.category, v.subcategory, v.size, v.color, v.condition, v.defects, i.notes, i.product_id, i.variant_id, i.keywords from v_items v join items i on i.id = v.id where v.id = ${item.id}`))[0];
    expect(after).toEqual(before); // storing a suggestion applies nothing
    // dismissing it also changes nothing
    await t.asUser(owner, (tx) => photos.rejectSuggestion(tx, second.id, owner));
    expect((await t.asUser(owner, (tx) => tx`select condition, defects, keywords from items where id = ${item.id}`))[0]).toEqual({ condition: "new_with_tags", defects: "None found", keywords: [] });
    // only an explicit acceptance changes a confirmed value, and only the field accepted
    const third = await t.asUser(photographer, (tx) => photos.storeIdentification(tx, item.id, suggestion({ condition: { value: "like_new", confidence: "high" } })));
    await t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: third.id, accept: { condition: "like_new" }, userId: owner }));
    expect((await t.asUser(owner, (tx) => tx`select condition, defects from items where id = ${item.id}`))[0]).toEqual({ condition: "like_new", defects: "None found" });
  });

  it("keeps accepted search words on the item, tidied, and asks for a tick on a low confidence list", async () => {
    const item = items[7];
    const s = await t.asUser(photographer, (tx) => photos.storeIdentification(tx, item.id, suggestion()));
    expect((await t.asUser(owner, (tx) => tx`select keywords from items where id = ${item.id}`))[0].keywords).toEqual([]); // not saved by storing
    const saved = await t.asUser(photographer, (tx) => photos.acceptKeywords(tx, { suggestionId: s.id, keywords: "Wrap Dress, floral,  midi , floral", userId: photographer }));
    expect(saved).toEqual(["wrap dress", "floral", "midi"]);
    expect((await t.asUser(owner, (tx) => tx`select keywords from items where id = ${item.id}`))[0].keywords).toEqual(["wrap dress", "floral", "midi"]);
    const row = (await t.asUser(owner, (tx) => photos.latestSuggestion(tx, item.id)))!;
    expect(row.suggestion._accepted).toMatchObject({ keywords: "wrap dress, floral, midi" }); expect(row.status).toBe("pending");
    // a second acceptance adds to what is there
    const s2 = await t.asUser(photographer, (tx) => photos.storeIdentification(tx, item.id, suggestion({ keywords: { value: ["boho"], confidence: "low" } })));
    await expect(t.asUser(owner, (tx) => photos.acceptKeywords(tx, { suggestionId: s2.id, keywords: ["boho"] }))).rejects.toThrow(/low confidence/);
    expect(await t.asUser(owner, (tx) => photos.acceptKeywords(tx, { suggestionId: s2.id, keywords: ["Boho", "MIDI"], confirmedLow: true }))).toEqual(["wrap dress", "floral", "midi", "boho"]);
    await expect(t.asUser(owner, (tx) => photos.acceptKeywords(tx, { suggestionId: s2.id, keywords: " , " }))).rejects.toThrow(/at least one/);
    expect(photos.cleanKeywords(Array.from({ length: 30 }, (_, i) => `w${i}`)).length).toBe(20);
    expect(await t.asUser(owner, (tx) => photos.setItemKeywords(tx, item.id, "one, two"))).toEqual(["one", "two"]);
  });
});

describe("the same details for identical items", () => {
  it("copies only product-level facts, never condition or flaws, and never over something already set", async () => {
    const [src, same1, same2, typed, different, shipped] = items.slice(8, 14).concat(items.slice(0, 0));
    const extra = await t.asUser(owner, (tx) => core.createItems(tx, { count: 2, quickName: "Blue floral wrap dress" }));
    const [diff, gone] = [different ?? extra[0], shipped ?? extra[1]];
    // the source item is identified and accepted, including its own condition and a flaw
    const s = await t.asUser(owner, (tx) => photos.storeIdentification(tx, src.id, suggestion()));
    await t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: { brand: "Lulus", product_type: "Dresses", material: "Polyester", size: "M", color: "Blue", condition: "good", defects: "Loose thread at hem", possible_product: "Lulus Floral Wrap Midi" }, userId: owner }));
    await t.asUser(owner, (tx) => photos.acceptKeywords(tx, { suggestionId: s.id, keywords: ["wrap dress", "floral"], userId: owner }));
    // one of the others already has details a person typed, one already belongs to a different product, one has shipped
    await t.asUser(owner, async (tx) => {
      await tx`update items set condition = 'new_with_tags', defects = 'None', keywords = ${["handpicked"]} where id = ${typed.id}`;
      const other = (await tx`insert into products(name, brand) values ('Something else', 'Other') returning id`)[0].id as string;
      await tx`update items set product_id = ${other} where id = ${diff.id}`;
      await tx`update items set status = 'shipped' where id = ${gone.id}`;
    });

    const found = await t.asUser(photographer, (tx) => photos.identicalCandidates(tx, src.id));
    const codes = found.items.map((i) => i.item_code);
    expect(codes).toEqual(expect.arrayContaining([same1.item_code, same2.item_code, typed.item_code]));
    expect(codes).not.toContain(src.item_code); expect(codes).not.toContain(diff.item_code); expect(codes).not.toContain(gone.item_code);
    expect(found.items.every((i) => i.reason === "same_name")).toBe(true);

    await expect(t.asUser(owner, (tx) => photos.applyToIdentical(tx, { sourceItemId: src.id, targetItemIds: [] }))).rejects.toThrow(/at least one/);
    const r = await t.asUser(owner, (tx) => photos.applyToIdentical(tx, { sourceItemId: src.id, targetItemIds: [same1.id, same2.id, typed.id, diff.id, src.id], sameSizeAndColor: true, copyKeywords: true }));
    expect(r.updated.sort()).toEqual([same1.item_code, same2.item_code, typed.item_code].sort());
    expect(r.skipped).toEqual([{ item_code: diff.item_code, why: "already has a different product" }]);

    const rows = await t.asUser(owner, (tx) => tx`select v.item_code, v.brand, v.category, v.size, v.color, v.condition, v.defects, i.keywords from v_items v join items i on i.id = v.id where v.id in ${tx([src.id, same1.id, same2.id, typed.id, diff.id])}`);
    const by = Object.fromEntries(rows.map((x) => [x.item_code, x]));
    expect(by[src.item_code]).toMatchObject({ brand: "Lulus", category: "Dresses", size: "M", color: "Blue", condition: "good", defects: "Loose thread at hem" });
    // product facts arrived; this item's own condition and flaws did NOT travel
    for (const c of [same1.item_code, same2.item_code]) expect(by[c]).toMatchObject({ brand: "Lulus", category: "Dresses", size: "M", color: "Blue", condition: null, defects: null, keywords: ["wrap dress", "floral"] });
    // what a person had already typed on the third one is exactly as it was
    expect(by[typed.item_code]).toMatchObject({ brand: "Lulus", condition: "new_with_tags", defects: "None", keywords: ["handpicked"] });
    expect(by[diff.item_code]).toMatchObject({ brand: "Other", size: null });

    // running it again changes nothing
    const twice = await t.asUser(owner, (tx) => photos.applyToIdentical(tx, { sourceItemId: src.id, targetItemIds: [same1.id], sameSizeAndColor: true, copyKeywords: true }));
    expect(twice).toEqual({ updated: [], skipped: [{ item_code: same1.item_code, why: "already has these details" }] });
    // an item with nothing accepted yet has nothing to share
    await expect(t.asUser(owner, (tx) => photos.applyToIdentical(tx, { sourceItemId: gone.id, targetItemIds: [same1.id] }))).rejects.toThrow(/Accept this item's brand or type first/);
    // a role that can't change items can't do this either
    await expect(t.asUser(await t.makeUser("accountant"), (tx) => photos.applyToIdentical(tx, { sourceItemId: src.id, targetItemIds: [gone.id] }))).rejects.toThrow();
  });

  it("offers items on the same product that have no size or color yet, and only fills that in when asked", async () => {
    const made = await t.asUser(owner, (tx) => core.createItems(tx, { count: 3, quickName: "Plain tee" }));
    const [src, a, b] = made;
    await t.asUser(owner, async (tx) => {
      const p = (await tx`insert into products(name, brand) values ('Plain Tee', 'Everlane') returning id`)[0].id as string;
      const v = (await tx`insert into variants(product_id, size, color) values (${p}, 'S', 'White') returning id`)[0].id as string;
      const v2 = (await tx`insert into variants(product_id, size, color) values (${p}, 'L', 'Black') returning id`)[0].id as string;
      await tx`update items set product_id = ${p}, variant_id = ${v} where id = ${src.id}`;
      await tx`update items set product_id = ${p} where id = ${a.id}`;
      await tx`update items set product_id = ${p}, variant_id = ${v2} where id = ${b.id}`;
    });
    const found = await t.asUser(owner, (tx) => photos.identicalCandidates(tx, src.id));
    expect(found.items.map((i) => [i.item_code, i.reason])).toEqual([[a.item_code, "same_product"]]);
    const no = await t.asUser(owner, (tx) => photos.applyToIdentical(tx, { sourceItemId: src.id, targetItemIds: [a.id, b.id] })); // size and color not ticked
    expect(no.updated).toEqual([]);
    const yes = await t.asUser(owner, (tx) => photos.applyToIdentical(tx, { sourceItemId: src.id, targetItemIds: [a.id, b.id], sameSizeAndColor: true }));
    expect(yes.updated).toEqual([a.item_code]); expect(yes.skipped).toEqual([{ item_code: b.item_code, why: "already has its own size or color" }]);
    expect(await t.asUser(owner, (tx) => tx`select item_code, size, color from v_items where id in ${tx([a.id, b.id])} order by item_seq`)).toEqual([
      { item_code: a.item_code, size: "S", color: "White" }, { item_code: b.item_code, size: "L", color: "Black" }]);
  });
});

describe("server-side HEIC display copies (a real HEIC file made with libheif)", () => {
  const real = readFileSync(path.resolve(__dirname, "fixtures/sample-3000x1500.heic"));
  it("decodes a real HEIC into a JPEG no larger than 2048 on its longest side", async () => {
    const jpeg = await photos.serverDisplayCopy(real, "image/heic");
    expect(jpeg).not.toBeNull();
    expect([jpeg![0], jpeg![1], jpeg![2]]).toEqual([0xff, 0xd8, 0xff]);
    // the JPEG's own size, read from its start-of-frame marker
    let i = 2, size: { w: number; h: number } | null = null;
    while (i < jpeg!.length) { const marker = jpeg![i + 1], len = jpeg!.readUInt16BE(i + 2); if (marker === 0xc0) { size = { h: jpeg!.readUInt16BE(i + 5), w: jpeg!.readUInt16BE(i + 7) }; break; } i += 2 + len; }
    expect(size).toEqual({ w: 2048, h: 1024 });
    expect(await photos.serverDisplayCopy(real, "image/jpeg")).toBeNull(); // only HEIC/HEIF is converted
  });
  it("savePhoto makes the copy itself when the phone sent none, and never touches the original", async () => {
    const item = items[11];
    const row = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: real, mime: "image/heic", filename: "IMG_9.HEIC", shotType: "Front", userId: photographer, idempotencyKey: "heic-real-0001" }));
    expect(row).toMatchObject({ display_path: photos.displayCopyPath(row.storage_path), needs_display_copy: false });
    expect(sha(await storage.getFile(row.storage_path))).toBe(sha(real));
    const view = await storage.getFile(row.display_path!);
    expect([view[0], view[1]]).toEqual([0xff, 0xd8]);
  });
});
