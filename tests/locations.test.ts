import { beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "crypto";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let loc: typeof import("@/server/locations");
let photos: typeof import("@/server/photos");
let storage: typeof import("@/lib/storage");
let owner: string, assistant: string, photographer: string, fulfill: string;
let items: { id: string; item_code: string }[];

const idOf = (code: string) => t.asUser(owner, async (tx) => (await tx`select id from locations where code = ${code}`)[0].id as string);
const statusOf = (id: string) => t.asUser(owner, async (tx) => (await tx`select status from items where id = ${id}`)[0].status as string);

beforeAll(async () => {
  t = await testDb("locations");
  core = await import("@/server/core"); loc = await import("@/server/locations"); photos = await import("@/server/photos"); storage = await import("@/lib/storage");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  photographer = await t.makeUser("photographer"); fulfill = await t.makeUser("fulfillment_assistant");
  items = await t.asUser(owner, (tx) => core.createItems(tx, { count: 30, quickName: "Thrifted top", userId: owner }));
});

describe("building the storage map", () => {
  it("previews and creates a shelving unit with the right codes", async () => {
    expect(loc.unitCodes("a", 2, 3)).toEqual({ unit: "A", shelves: ["A-01", "A-02"], bins: ["A-01-01", "A-01-02", "A-01-03", "A-02-01", "A-02-02", "A-02-03"] });
    const r = await t.asUser(assistant, (tx) => loc.createUnit(tx, { unit: "a", shelves: 4, binsPerShelf: 3, capacity: 10, name: "Closet shelves" }));
    expect(r.unit).toBe("A"); expect(r.created).toBe(1 + 4 + 12);
    expect(r.spots.length).toBe(12); expect(r.spots).toContain("A-03-02"); expect(r.spots[0]).toBe("A-01-01"); expect(r.spots[11]).toBe("A-04-03");
    const rows = await t.asUser(assistant, (tx) => tx`select l.code, l.kind, l.capacity, p.code as parent from locations l left join locations p on p.id = l.parent_id order by l.code`);
    expect(rows.map((x) => x.code)).toEqual(["A", "A-01", "A-01-01", "A-01-02", "A-01-03", "A-02", "A-02-01", "A-02-02", "A-02-03", "A-03", "A-03-01", "A-03-02", "A-03-03", "A-04", "A-04-01", "A-04-02", "A-04-03"]);
    expect(rows.find((x) => x.code === "A-03-02")).toMatchObject({ kind: "bin", capacity: 10, parent: "A-03" });
    expect(rows.find((x) => x.code === "A-03")).toMatchObject({ kind: "shelf", capacity: null, parent: "A" });
    expect(rows.find((x) => x.code === "A")).toMatchObject({ kind: "unit", parent: null });
    // every generated code is one the scanner understands as a shelf or bin
    const { classifyScan, locationPayload } = await import("@/lib/codes");
    for (const c of r.spots) { expect(classifyScan(c)).toEqual({ kind: "location", value: c }); expect(classifyScan(locationPayload(c))).toEqual({ kind: "location", value: c }); }
  });

  it("adds a shelf to an existing unit without duplicating anything", async () => {
    const again = await t.asUser(assistant, (tx) => loc.createUnit(tx, { unit: "A", shelves: 5, binsPerShelf: 3, capacity: 10 }));
    expect(again.created).toBe(4); // A-05 and its three bins
    expect((await t.asUser(assistant, (tx) => tx`select count(*)::int as n from locations where code like 'A%'`))[0].n).toBe(21);
  });

  it("creates shelves without bins, racks, rooms and stations, and rejects bad input", async () => {
    const b = await t.asUser(assistant, (tx) => loc.createUnit(tx, { unit: "B", shelves: 2, binsPerShelf: 0, capacity: 25 }));
    expect(b.spots).toEqual(["B-01", "B-02"]);
    expect((await t.asUser(assistant, (tx) => tx`select capacity from locations where code = 'B-01'`))[0].capacity).toBe(25);
    const rack = await t.asUser(assistant, (tx) => loc.createRack(tx, { code: "r", positions: 3, capacity: 20, name: "Rolling rack" }));
    expect(rack.spots).toEqual(["R-01", "R-02", "R-03"]);
    expect((await t.asUser(assistant, (tx) => tx`select kind from locations where code in ('R','R-02') order by code`)).map((x) => x.kind)).toEqual(["rack", "hanging"]);
    await t.asUser(assistant, (tx) => loc.createPlace(tx, { code: "garage", name: "Garage", kind: "room" }));
    await t.asUser(assistant, (tx) => loc.createPlace(tx, { code: "photo", name: "Photo table", kind: "station", stationType: "photography" }));
    await t.asUser(assistant, (tx) => loc.createPlace(tx, { code: "LOC:c-01-01", kind: "bin", capacity: 5 }));
    expect((await t.asUser(assistant, (tx) => tx`select kind, station_type from locations where code = 'PHOTO'`))[0]).toEqual({ kind: "station", station_type: "photography" });
    expect((await t.asUser(assistant, (tx) => tx`select capacity from locations where code = 'C-01-01'`))[0].capacity).toBe(5);
    await expect(t.asUser(assistant, (tx) => loc.createPlace(tx, { code: "PHOTO", kind: "station", stationType: "photography" }))).rejects.toThrow(/already exists/);
    await expect(t.asUser(assistant, (tx) => loc.createPlace(tx, { code: "pack", kind: "station" }))).rejects.toThrow(/what the station is for/);
    await expect(t.asUser(assistant, (tx) => loc.createPlace(tx, { code: "bad code!", kind: "bin" }))).rejects.toThrow(/letters, numbers and dashes/);
    await expect(t.asUser(assistant, (tx) => loc.createUnit(tx, { unit: "A1", shelves: 1, binsPerShelf: 1 }))).rejects.toThrow(/one to three letters/);
    await expect(t.asUser(assistant, (tx) => loc.createUnit(tx, { unit: "D", shelves: 0, binsPerShelf: 1 }))).rejects.toThrow(/1 to 99/);
    await expect(t.asUser(assistant, (tx) => loc.createUnit(tx, { unit: "R", shelves: 1, binsPerShelf: 1 }))).rejects.toThrow(/already used/);
    // "print every label in this unit" picks the spots that hold items, not the unit or its shelves
    expect((await t.asUser(assistant, (tx) => loc.spotCodesUnder(tx, "a"))).length).toBe(15);
    expect(await t.asUser(assistant, (tx) => loc.spotCodesUnder(tx, "B"))).toEqual(["B-01", "B-02"]);
    expect(await t.asUser(assistant, (tx) => loc.spotCodesUnder(tx, "A-03-02"))).toEqual(["A-03-02"]);
    await expect(t.asUser(assistant, (tx) => loc.spotCodesUnder(tx, "ZZ"))).rejects.toThrow(/isn't in the system/);
    // people who only pack orders can't change the map
    await expect(t.asUser(fulfill, (tx) => loc.createUnit(tx, { unit: "Z", shelves: 1, binsPerShelf: 1 }))).rejects.toThrow();
  });
});

describe("capacity, occupancy and moving", () => {
  it("scans items into a bin one after another and counts them", async () => {
    const bin = await idOf("A-03-02");
    const first = await t.asUser(assistant, (tx) => loc.scanInto(tx, bin, items[0].item_code.toLowerCase()));
    expect(first).toMatchObject({ item_code: items[0].item_code, moved: true, count: 1, capacity: 10, over: false });
    for (const i of items.slice(1, 10)) await t.asUser(assistant, (tx) => loc.scanInto(tx, bin, i.item_code));
    const again = await t.asUser(assistant, (tx) => loc.scanInto(tx, bin, items[3].item_code));
    expect(again).toMatchObject({ moved: false, count: 10, note: "Already here." });
    const eleventh = await t.asUser(assistant, (tx) => loc.scanInto(tx, bin, items[10].item_code));
    expect(eleventh).toMatchObject({ count: 11, over: true }); // allowed, but she is told the bin is over its limit
    await expect(t.asUser(assistant, (tx) => loc.scanInto(tx, bin, "LOC:A-01-01"))).rejects.toThrow(/shelf or bin label/);
    await expect(t.asUser(assistant, (tx) => loc.scanInto(tx, bin, "ITM-999999"))).rejects.toThrow(/isn't in the system/);
    await expect(t.asUser(assistant, (tx) => loc.scanInto(tx, bin, "hello"))).rejects.toThrow(/isn't an item label/);
  });

  it("reports occupancy, free space and the items that need attention", async () => {
    await t.asUser(owner, async (tx) => {
      await core.moveItems(tx, items.slice(11, 14).map((i) => i.id), await idOf("B-01"));
      await tx`update items set status = 'processing' where id = ${items[20].id}`;
      await tx`update items set status = 'sold' where id = ${items[21].id}`;
      await tx`update items set status = 'missing' where id = ${items[22].id}`;
      await tx`update items set status = 'shipped' where id = ${items[23].id}`;
    });
    const o = await t.asUser(assistant, (tx) => loc.storageOverview(tx));
    const by = (c: string) => o.locations.find((l) => l.code === c)!;
    expect(by("A-03-02")).toMatchObject({ count: 11, capacity: 10 });
    expect(by("B-01")).toMatchObject({ count: 3, capacity: 25 });
    expect(by("A-01-01").count).toBe(0);
    // capacity: 15 bins of 10 on A, 2 shelves of 25 on B, 3 hanging sections of 20, one bin of 5
    expect(o.totals.capacity).toBe(150 + 50 + 60 + 5);
    expect(o.totals.occupied).toBe(14);
    expect(o.totals.available).toBe(140 + 22 + 25 + 60 + 5); // an over-full bin has no free space, never negative
    expect(o.totals).toMatchObject({ shelved: 14, unshelved: 30 - 14 - 2, processing: 1, awaiting: 1, missing: 1 });
    expect((await t.asUser(assistant, (tx) => loc.listFloorItems(tx, "unshelved"))).length).toBe(14);
    expect((await t.asUser(assistant, (tx) => loc.listFloorItems(tx, "missing"))).map((i) => i.item_code)).toEqual([items[22].item_code]);
    expect((await t.asUser(assistant, (tx) => loc.listFloorItems(tx, "awaiting"))).map((i) => i.item_code)).toEqual([items[21].item_code]);

    expect(loc.fullness(0, 10)).toMatchObject({ level: "empty", label: "Empty" });
    expect(loc.fullness(4, 10)).toMatchObject({ level: "some", label: "6 free", pct: 40 });
    expect(loc.fullness(8, 10)).toMatchObject({ level: "nearly", label: "Nearly full" });
    expect(loc.fullness(10, 10)).toMatchObject({ level: "full", label: "Full" });
    expect(loc.fullness(11, 10)).toMatchObject({ level: "over", label: "Over by 1" });
    expect(loc.fullness(3, null)).toMatchObject({ level: "open", pct: null });

    const map = loc.buildMap(o.locations);
    const a = map.units.find((u) => u.unit.code === "A")!;
    expect(a.rows.map((r) => r.shelf.code)).toEqual(["A-05", "A-04", "A-03", "A-02", "A-01"]); // top shelf drawn at the top
    expect(a.rows[2].spots.map((s) => s.code)).toEqual(["A-03-01", "A-03-02", "A-03-03"]);
    expect([a.count, a.capacity]).toEqual([11, 150]);
    const b = map.units.find((u) => u.unit.code === "B")!;
    expect(b.rows[1].spots.map((s) => s.code)).toEqual(["B-01"]); // shelves without bins are their own tile
    expect(map.racks[0].spots.map((s) => s.code)).toEqual(["R-01", "R-02", "R-03"]);
    expect(map.stations.map((s) => s.code)).toEqual(["PHOTO"]);
    expect(map.areas.map((s) => s.code)).toEqual(["GARAGE"]);
    expect(map.loose.map((s) => s.code)).toEqual(["C-01-01"]);
  });

  it("moves a whole bin in one step and records a movement for every item", async () => {
    const from = await idOf("A-03-02"), to = await idOf("A-01-01");
    const before = await t.asUser(owner, async (tx) => (await tx`select count(*)::int as n from item_movements`)[0].n as number);
    const r = await t.asUser(assistant, (tx) => loc.moveAll(tx, from, "loc:a-01-01"));
    expect(r).toEqual({ moved: 11, to: "A-01-01" });
    const moves = await t.asUser(owner, (tx) => tx`select item_id, from_location_id, to_location_id, reason, moved_by from item_movements where reason = 'batch_move'`);
    expect(moves.length).toBe(11);
    expect(new Set(moves.map((m) => m.item_id)).size).toBe(11);
    expect(moves.every((m) => m.from_location_id === from && m.to_location_id === to && m.moved_by === assistant)).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select count(*)::int as n from item_movements`))[0].n).toBe(before + 11);
    // each item now has its full trail: scanned in, then moved
    const trail = await t.asUser(owner, (tx) => tx`select reason from item_movements where item_id = ${items[0].id} order by id`);
    expect(trail.map((m) => m.reason)).toEqual(["scan", "batch_move"]);
    const d = (await t.asUser(assistant, (tx) => loc.locationDetail(tx, "a-01-01")))!;
    expect(d.items.length).toBe(11); expect(d.loc.parent_code).toBe("A-01");
    expect(d.movements.length).toBe(11); expect(d.movements[0]).toMatchObject({ from_code: "A-03-02", to_code: "A-01-01", reason: "batch_move" });
    await expect(t.asUser(assistant, (tx) => loc.moveAll(tx, from, "A-01-01"))).rejects.toThrow(/nothing here/);
    await expect(t.asUser(assistant, (tx) => loc.moveAll(tx, to, "A-01-01"))).rejects.toThrow(/same spot/);
    await expect(t.asUser(assistant, (tx) => loc.moveAll(tx, to, "Q-09-09"))).rejects.toThrow(/doesn't exist/);
  });

  it("edits a bin and only archives it when empty", async () => {
    const full = await idOf("A-01-01"), empty = await idOf("A-03-02");
    await t.asUser(assistant, (tx) => loc.updateLocation(tx, full, { name: "Summer dresses", capacity: 12 }));
    expect((await t.asUser(assistant, (tx) => loc.locationDetail(tx, "A-01-01")))!.loc).toMatchObject({ name: "Summer dresses", capacity: 12 });
    await expect(t.asUser(assistant, (tx) => loc.updateLocation(tx, full, { name: null, capacity: -1 }))).rejects.toThrow(/whole number/);
    await expect(t.asUser(assistant, (tx) => loc.archiveLocation(tx, full))).rejects.toThrow(/still 11 items/);
    await expect(t.asUser(assistant, async (tx) => loc.archiveLocation(tx, await idOf("A")))).rejects.toThrow(/still 11 items/); // a unit counts everything inside it
    expect(await t.asUser(assistant, (tx) => loc.archiveLocation(tx, empty))).toBe(1);
    expect(await t.asUser(assistant, (tx) => core.findLocation(tx, "A-03-02"))).toBeNull();
    expect((await t.asUser(assistant, (tx) => loc.storageOverview(tx))).locations.some((l) => l.code === "A-03-02")).toBe(false);
    expect(await t.asUser(assistant, async (tx) => loc.archiveLocation(tx, await idOf("R")))).toBe(4); // empty rack and its sections
  });
});

describe("counting a bin", () => {
  it("finds what is missing and what doesn't belong, and saves the count", async () => {
    const bin = await idOf("A-01-01");
    // in the bin according to the system: items 0..10. On the shelf for real: 0..7, plus item 12 (recorded in B-01) and item 15 (no shelf)
    const expected = await t.asUser(assistant, (tx) => loc.auditExpected(tx, bin));
    expect(expected.map((e) => e.item_code)).toEqual(items.slice(0, 11).map((i) => i.item_code));
    const scanned = [...items.slice(0, 8).map((i) => i.item_code), items[3].item_code, items[12].item_code.toLowerCase(), items[15].item_code, "ITM-777777", "LOC:A-01-01", "012345678905"];
    const r = await t.asUser(assistant, (tx) => loc.saveAudit(tx, { locationId: bin, scanned, userId: assistant }));
    expect(r.expected).toBe(11);
    expect(r.found.map((x) => x.item_code)).toEqual(items.slice(0, 8).map((i) => i.item_code));
    expect(r.missing.map((x) => x.item_code)).toEqual(items.slice(8, 11).map((i) => i.item_code));
    expect(r.unexpected.map((x) => [x.item_code, x.location_code])).toEqual([[items[12].item_code, "B-01"], [items[15].item_code, null]]);
    expect(r.unknown.sort()).toEqual(["012345678905", "ITM-777777"]);

    const saved = (await t.asUser(assistant, (tx) => tx`select * from inventory_audits where id = ${r.auditId}`))[0];
    expect(saved).toMatchObject({ location_id: bin, started_by: assistant, expected: 11, found: 8, missing: 3, unexpected: 2 });
    expect(saved.finished_at).toBeTruthy();
    expect(saved.detail.missing).toEqual(items.slice(8, 11).map((i) => i.item_code));
    const stamped = await t.asUser(assistant, (tx) => tx`select item_code from items where last_audited_at is not null order by item_seq`);
    expect(stamped.map((x) => x.item_code)).toEqual([...items.slice(0, 8), items[12], items[15]].map((i) => i.item_code)); // only things actually seen
    // counting changes nothing by itself
    expect(await statusOf(items[8].id)).toBe("in_stock");
    expect((await t.asUser(assistant, (tx) => loc.locationDetail(tx, "A-01-01")))!.lastAudit).toMatchObject({ expected: 11, found: 8, missing: 3, unexpected: 2 });

    // she chooses to mark two of the three missing
    const n = await t.asUser(assistant, (tx) => loc.markMissing(tx, [items[8].id, items[9].id], { locationCode: "A-01-01" }));
    expect(n).toBe(2);
    expect(await statusOf(items[8].id)).toBe("missing"); expect(await statusOf(items[10].id)).toBe("in_stock");
    const tasks = await t.asUser(assistant, (tx) => tx`select title, detail, urgency, item_id, status from tasks where kind = 'missing_item' order by title`);
    expect(tasks.map((x) => x.title)).toEqual([`Find ${items[8].item_code}`, `Find ${items[9].item_code}`]);
    expect(tasks[0]).toMatchObject({ urgency: "normal", item_id: items[8].id, status: "open" }); expect(tasks[0].detail).toMatch(/A-01-01/);
    const notes = await t.asUser(assistant, (tx) => tx`select kind, title, link from notifications where kind = 'missing_inventory' order by title`);
    expect(notes.length).toBe(2); expect(notes[0]).toMatchObject({ title: `${items[8].item_code} is missing`, link: `/inventory/${items[8].item_code}` });
    expect(await t.asUser(assistant, (tx) => loc.markMissing(tx, [items[8].id], { locationCode: "A-01-01" }))).toBe(0); // no duplicates
    expect((await t.asUser(assistant, (tx) => tx`select count(*)::int as n from tasks where kind = 'missing_item'`))[0].n).toBe(2);

    // and to record the two strays where they really are
    expect(await t.asUser(assistant, (tx) => loc.moveHere(tx, r.unexpected.map((x) => x.id), bin))).toBe(2);
    const stray = await t.asUser(owner, (tx) => tx`select reason, to_location_id from item_movements where item_id = ${items[12].id} order by id desc limit 1`);
    expect(stray[0]).toMatchObject({ reason: "audit", to_location_id: bin });
    const o = await t.asUser(assistant, (tx) => loc.storageOverview(tx));
    expect(o.locations.find((l) => l.code === "A-01-01")!.count).toBe(11); // 11 - 2 missing + 2 strays
    expect(o.totals.missing).toBe(3);
  });

  it("recovers a missing item when it turns up in a later count or scan", async () => {
    const bin = await idOf("A-01-01");
    const r = await t.asUser(assistant, (tx) => loc.saveAudit(tx, { locationId: bin, scanned: [items[8].item_code], userId: assistant }));
    expect(r.recovered.map((x) => x.item_code)).toEqual([items[8].item_code]);
    expect(await statusOf(items[8].id)).toBe("in_stock");
    expect((await t.asUser(assistant, (tx) => tx`select status from tasks where kind = 'missing_item' and item_id = ${items[8].id}`))[0].status).toBe("done");
    // the other one is found in a different bin by an ordinary scan
    const res = await t.asUser(assistant, async (tx) => loc.scanInto(tx, (await tx`select id from locations where code = 'B-02'`)[0].id, items[9].item_code));
    expect(res).toMatchObject({ moved: true, from: "A-01-01", note: "This one was marked missing. Found it." });
    expect(await statusOf(items[9].id)).toBe("in_stock");
    expect((await t.asUser(assistant, (tx) => tx`select count(*)::int as n from tasks where kind = 'missing_item' and status = 'open'`))[0].n).toBe(0);
  });

  it("flags a sold item that can't be found as urgent", async () => {
    await t.asUser(owner, (tx) => core.moveItems(tx, [items[21].id], null as unknown as string)); // stays unshelved
    expect(await t.asUser(assistant, (tx) => loc.markMissing(tx, [items[21].id]))).toBe(1);
    const task = (await t.asUser(assistant, (tx) => tx`select urgency, detail from tasks where kind = 'missing_item' and item_id = ${items[21].id}`))[0];
    expect(task.urgency).toBe("urgent"); expect(task.detail).toMatch(/waiting to ship/);
  });
});

describe("photography mode", () => {
  it("uses the built-in shot lists until the owner changes them", async () => {
    const d = await t.asUser(photographer, (tx) => photos.getTemplates(tx));
    expect(d.apparel.map((s) => s.label)).toEqual(["Front", "Back", "Brand label", "Size label", "Material label", "Condition or defects", "Measurements"]);
    expect(d.footwear.map((s) => s.label)).toEqual(["Front", "Side", "Rear", "Sole", "Size label", "Defects"]);
    expect(d.handbag.map((s) => s.label)).toEqual(["Exterior", "Interior", "Hardware", "Brand markings", "Condition", "Authenticity documentation"]);
    expect(d.general.map((s) => s.label)).toEqual(["Front", "Back", "Detail", "Defects"]);
    await expect(t.asUser(photographer, (tx) => photos.saveTemplates(tx, { general: ["Top"] }))).rejects.toThrow();
    const saved = await t.asUser(owner, (tx) => photos.saveTemplates(tx, { general: ["Front", " Tag ", "", "Flaws"], footwear: [] }));
    expect(saved.general).toEqual([{ key: "front", label: "Front" }, { key: "tag", label: "Tag" }, { key: "flaws", label: "Flaws" }]);
    const now = await t.asUser(photographer, (tx) => photos.getTemplates(tx));
    expect(now.general.length).toBe(3); expect(now.footwear.length).toBe(6); expect(now.apparel.length).toBe(7);
  });

  it("saves originals byte for byte, in order, against the scanned item", async () => {
    const item = items[25];
    const q = await t.asUser(photographer, (tx) => photos.photoQueue(tx, 5));
    expect(q.items.length).toBe(5); expect(q.total).toBeGreaterThan(5);
    const original = randomBytes(300_000), second = randomBytes(1234);
    const a = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: original, mime: "image/jpeg", shotType: "Front", width: 4032, height: 3024, userId: photographer, aiCopy: Buffer.from("small") }));
    const b = await t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: second, mime: "", filename: "IMG_2.HEIC", shotType: "Brand label", userId: photographer }));
    expect(a.storage_path).toMatch(new RegExp(`^photos/${item.item_code}/[0-9a-f-]{36}\\.jpg$`));
    expect(b.storage_path).toMatch(/\.heic$/);
    const back = await storage.getFile(a.storage_path);
    expect(back.length).toBe(300_000);
    expect(createHash("sha256").update(back).digest("hex")).toBe(createHash("sha256").update(original).digest("hex"));
    expect((await storage.getFile(photos.aiCopyPath(a.storage_path))).toString()).toBe("small");
    const rows = await t.asUser(photographer, (tx) => tx`select shot_type, is_original, bytes, width, sort, taken_by, item_id from photos where item_id = ${item.id} order by sort`);
    expect(rows).toEqual([
      { shot_type: "front", is_original: true, bytes: 300_000, width: 4032, sort: 1, taken_by: photographer, item_id: item.id },
      { shot_type: "brand_label", is_original: true, bytes: 1234, width: null, sort: 2, taken_by: photographer, item_id: item.id },
    ]);
    const loaded = (await t.asUser(photographer, (tx) => photos.photoItem(tx, item.item_code.toLowerCase())))!;
    expect(loaded.item.item_code).toBe(item.item_code); expect(loaded.photos.length).toBe(2);
    expect((await t.asUser(photographer, (tx) => tx`select photo_path, photo_count from v_items where id = ${item.id}`))[0]).toEqual({ photo_path: a.storage_path, photo_count: 2 });

    await expect(t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: Buffer.from("x"), mime: "application/pdf", shotType: "Front" }))).rejects.toThrow(/isn't a photo/);
    await expect(t.asUser(photographer, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: items[0].item_code, data: Buffer.from("x"), mime: "image/png", shotType: "Front" }))).rejects.toThrow(/wasn't found/);
    await expect(t.asUser(fulfill, (tx) => photos.savePhoto(tx, { itemId: item.id, itemCode: item.item_code, data: Buffer.from("x"), mime: "image/png", shotType: "Front" }))).rejects.toThrow();

    // cover and order
    await t.asUser(photographer, (tx) => photos.setCover(tx, item.id, b.id));
    expect((await t.asUser(photographer, (tx) => photos.itemPhotos(tx, item.id))).map((p) => p.id)).toEqual([b.id, a.id]);
    expect((await t.asUser(photographer, (tx) => tx`select photo_path from v_items where id = ${item.id}`))[0].photo_path).toBe(b.storage_path);
    await t.asUser(photographer, (tx) => photos.reorderPhotos(tx, item.id, [a.id, b.id]));
    expect((await t.asUser(photographer, (tx) => photos.itemPhotos(tx, item.id))).map((p) => p.id)).toEqual([a.id, b.id]);

    // a retake adds a new photo; only the owner or a partner can remove the old one
    await expect(t.asUser(photographer, (tx) => photos.removePhoto(tx, b.id))).rejects.toThrow(/owner or a partner/);
    await t.asUser(owner, (tx) => photos.removePhoto(tx, b.id));
    expect((await t.asUser(photographer, (tx) => photos.itemPhotos(tx, item.id))).length).toBe(1);

    // AI reads the small copy when there is one, and skips originals it can't take
    const imgs = await photos.loadAiImages([{ storage_path: a.storage_path }, { storage_path: b.storage_path }]);
    expect(imgs.images.length).toBe(1); expect(imgs.images[0].data.toString()).toBe("small"); expect(imgs.skipped).toBe(1);
  });

  it("applies AI suggestions only field by field, and never a low confidence one without a tick", async () => {
    const item = items[26];
    const result = { ok: true as const, model: "test-model", data: {
      brand: { value: "Madewell", confidence: "high" }, product_type: { value: "Jeans", confidence: "high" }, style: { value: null, confidence: "low" },
      color: { value: "Indigo", confidence: "medium" }, pattern: { value: null, confidence: "low" }, size: { value: "28", confidence: "low" },
      material: { value: "Cotton", confidence: "weird" }, condition: { value: "good", confidence: "high" }, defects: { value: "Small mark on left knee", confidence: "medium" },
      keywords: { value: ["denim", "high rise"], confidence: "medium" }, possible_product: { value: "Madewell Perfect Vintage Jean", confidence: "medium" },
    } as never };
    const s = await t.asUser(photographer, (tx) => photos.storeIdentification(tx, item.id, result));
    expect(s.status).toBe("pending");
    expect(s.suggestion.material.confidence).toBe("low"); // unrecognised confidence is treated as low
    // nothing was applied by storing it
    expect((await t.asUser(owner, (tx) => tx`select condition, defects, product_id from items where id = ${item.id}`))[0]).toEqual({ condition: null, defects: null, product_id: null });

    await expect(t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: { size: "28" } }))).rejects.toThrow(/low confidence/);
    await expect(t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: { material: "Cotton" } }))).rejects.toThrow(/low confidence/);
    await expect(t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: { condition: "mint" } }))).rejects.toThrow(/from the list/);
    await expect(t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: {} }))).rejects.toThrow(/at least one/);

    // the photographer confirms what is about the item itself
    const one = await t.asUser(photographer, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: { condition: "good", defects: "Small mark on left knee" }, userId: photographer }));
    expect(one).toMatchObject({ status: "partially_accepted", applied: ["condition", "defects"] });
    expect((await t.asUser(owner, (tx) => tx`select condition, defects, product_id from items where id = ${item.id}`))[0]).toEqual({ condition: "good", defects: "Small mark on left knee", product_id: null });

    // the owner accepts brand, type and color (corrected), and ticks the size after checking the tag
    const two = await t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: { brand: "Madewell", product_type: "Jeans", color: "Dark indigo", size: "28", possible_product: "Madewell Perfect Vintage Jean" }, confirmedLow: ["size"], userId: owner }));
    expect(two.status).toBe("partially_accepted"); // material was never accepted
    const row = (await t.asUser(owner, (tx) => tx`select product_name, brand, category, size, color from v_items where id = ${item.id}`))[0];
    expect(row).toEqual({ product_name: "Madewell Perfect Vintage Jean", brand: "Madewell", category: "Jeans", size: "28", color: "Dark indigo" });
    const three = await t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: { material: "Cotton" }, confirmedLow: ["material"], userId: owner }));
    expect(three.status).toBe("accepted");
    const final = (await t.asUser(owner, (tx) => photos.latestSuggestion(tx, item.id)))!;
    expect(final).toMatchObject({ status: "accepted", model: "test-model" });
    expect(final.suggestion._accepted).toMatchObject({ color: "Dark indigo", size: "28", material: "Cotton" });
    expect((await t.asUser(owner, (tx) => tx`select reviewed_by from ai_suggestions where id = ${s.id}`))[0].reviewed_by).toBe(owner);
  });

  it("doesn't let one item's suggestion rewrite a product other items share", async () => {
    const [a, b] = [items[27], items[28]];
    const productId = await t.asUser(owner, async (tx) => {
      const id = (await tx`insert into products(name, brand) values ('Wrap Dress', 'Lulus') returning id`)[0].id as string;
      const v = (await tx`insert into variants(product_id, size, color) values (${id}, 'M', 'Sage') returning id`)[0].id as string;
      await tx`update items set product_id = ${id}, variant_id = ${v} where id in ${tx([a.id, b.id])}`;
      return id;
    });
    const s = await t.asUser(owner, (tx) => photos.storeIdentification(tx, a.id, { ok: true, model: "m", data: {
      brand: { value: "Zara", confidence: "high" }, material: { value: "Polyester", confidence: "high" }, size: { value: "L", confidence: "high" },
    } as never }));
    const r = await t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s.id, accept: { brand: "Zara", material: "Polyester", size: "L" }, userId: owner }));
    expect(r.kept).toEqual(["brand"]); expect(r.applied.sort()).toEqual(["material", "size"]);
    expect((await t.asUser(owner, (tx) => tx`select brand, material from products where id = ${productId}`))[0]).toEqual({ brand: "Lulus", material: "Polyester" });
    const rows = await t.asUser(owner, (tx) => tx`select item_code, size, color from v_items where id in ${tx([a.id, b.id])} order by item_seq`);
    expect(rows).toEqual([{ item_code: a.item_code, size: "L", color: "Sage" }, { item_code: b.item_code, size: "M", color: "Sage" }]); // the other item is untouched
    const s2 = await t.asUser(owner, (tx) => photos.storeIdentification(tx, b.id, { ok: true, model: "m", data: { brand: { value: "X", confidence: "high" } } as never }));
    await t.asUser(owner, (tx) => photos.rejectSuggestion(tx, s2.id, owner));
    await expect(t.asUser(owner, (tx) => photos.applySuggestion(tx, { suggestionId: s2.id, accept: { brand: "X" } }))).rejects.toThrow(/dismissed/);
  });
});

// ------------------------------------------------------------------------------------------------------------
// Wave 2: capacity at the most specific level, shelf order, counts that survive a reload, reporting an item missing
// ------------------------------------------------------------------------------------------------------------

describe("space is counted once, at the most specific level that has a limit", () => {
  it("does not double count when a shelf and its bins both have limits", async () => {
    const before = (await t.asUser(assistant, (tx) => loc.storageOverview(tx))).totals;
    // unit K: one shelf of 3 bins holding 10 each
    await t.asUser(assistant, (tx) => loc.createUnit(tx, { unit: "K", shelves: 1, binsPerShelf: 3, capacity: 10 }));
    const mid = (await t.asUser(assistant, (tx) => loc.storageOverview(tx))).totals;
    expect(mid.capacity - before.capacity).toBe(30);
    // now she also types a limit on the shelf itself (30), and on the whole unit (40)
    await t.asUser(assistant, async (tx) => { await loc.updateLocation(tx, await idOf("K-01"), { name: null, capacity: 30 }); await loc.updateLocation(tx, await idOf("K"), { name: null, capacity: 40 }); });
    const fresh = await t.asUser(owner, (tx) => core.createItems(tx, { count: 6, quickName: "Capacity thing", userId: owner }));
    await t.asUser(owner, async (tx) => {
      await core.moveItems(tx, fresh.slice(0, 4).map((i) => i.id), await idOf("K-01-01"));
      await core.moveItems(tx, [fresh[4].id], await idOf("K-01")); // one sitting loose on the shelf, outside any bin
    });
    const after = (await t.asUser(assistant, (tx) => loc.storageOverview(tx))).totals;
    expect(after.capacity - before.capacity).toBe(30);                 // was 100 (30 + 30 + 40) before the fix
    expect(after.occupied - before.occupied).toBe(4);                  // items in the bins whose limits count
    expect(after.available - before.available).toBe(26);
    expect(after.spotsWithoutLimit - before.spotsWithoutLimit).toBe(1); // the loose item on the shelf has no limit that applies to it

    // the same rule, directly
    const L = (id: string, parent: string | null, capacity: number | null, count: number, kind = "bin") => ({ id, parent_id: parent, capacity, count, kind: kind as never });
    expect(loc.capacityTotals([L("u", null, 40, 0, "unit"), L("s", "u", 30, 1, "shelf"), L("b1", "s", 10, 4), L("b2", "s", 10, 0), L("b3", "s", 10, 12)]))
      .toEqual({ capacity: 30, occupied: 16, available: 16, spotsWithoutLimit: 1 });
    // a limit on the shelf only (bins have none) counts at the shelf; the bins are not "missing a limit" in the total twice
    expect(loc.capacityTotals([L("s", null, 30, 2, "shelf"), L("b1", "s", null, 5), L("b2", "s", null, 0)]))
      .toMatchObject({ capacity: 30, occupied: 2, available: 28 });
    // mixed: one bin with a limit makes the shelf's own limit step aside
    expect(loc.capacityTotals([L("s", null, 30, 0, "shelf"), L("b1", "s", 12, 3), L("b2", "s", null, 9)]))
      .toEqual({ capacity: 12, occupied: 3, available: 9, spotsWithoutLimit: 1 });

    // the shelf's own page now reflects what is in its bins, not just what sits loose on it
    const shelf = await t.asUser(assistant, (tx) => loc.locationDetail(tx, "K-01"));
    expect(shelf!.rollup).toMatchObject({ count: 5, capacity: 30, occupied: 4, available: 26 });
    const unit = await t.asUser(assistant, (tx) => loc.locationDetail(tx, "K"));
    expect(unit!.rollup).toMatchObject({ count: 5, capacity: 30 });
    // and the map's unit total follows the same rule
    const map = loc.buildMap((await t.asUser(assistant, (tx) => loc.storageOverview(tx))).locations);
    expect(map.units.find((u) => u.unit.code === "K")).toMatchObject({ count: 5, capacity: 30 });
  });
});

describe("shelf order", () => {
  it("sorts A-2 before A-10 in the database and in the browser helper", async () => {
    await t.asUser(assistant, async (tx) => { for (const code of ["N-10", "N-2", "N-1", "N-2-10", "N-2-9", "N-100"]) await loc.createPlace(tx, { code, kind: "bin" }); });
    const want = ["N-1", "N-2", "N-2-9", "N-2-10", "N-10", "N-100"];
    const spots = (await t.asUser(assistant, (tx) => loc.holdingSpots(tx))).map((s) => s.code).filter((c) => c.startsWith("N-"));
    expect(spots).toEqual(want);
    expect((await t.asUser(assistant, (tx) => loc.storageOverview(tx))).locations.map((l) => l.code).filter((c) => c.startsWith("N-"))).toEqual(want);
    // plain text order, the old behavior, gets it wrong
    expect([...want].sort()).not.toEqual(want);
    expect([...want].reverse().sort(loc.naturalCompare)).toEqual(want);
    expect(loc.naturalKey("a-2")).toBe("A-0000000002");
    // the helper other modules can drop into an ORDER BY
    const viaHelper = await t.asUser(assistant, async (tx) => (await tx`select l.code from locations l where l.code like 'N-%' order by ${loc.binOrder(tx, "l.code")}`).map((r) => r.code));
    expect(viaHelper).toEqual(want);
    const viaSql = await t.asUser(assistant, async (tx) => (await tx`select code from locations where code like 'N-%' order by app.natural_key(code) collate "C"`).map((r) => r.code));
    expect(viaSql).toEqual(want);
    // the app's own zero padded codes keep their order
    expect(["A-03-02", "A-03-10", "A-10-01", "A-02-01"].sort(loc.naturalCompare)).toEqual(["A-02-01", "A-03-02", "A-03-10", "A-10-01"]);
    // bin labels print in shelf order too
    const labels = await import("@/server/labels");
    expect((await t.asUser(assistant, (tx) => labels.loadLocationLabels(tx, ["N-10", "N-2", "N-1"]))).map((l) => l.code)).toEqual(["N-1", "N-2", "N-10"]);
  });
});

describe("a count in progress survives a reload or a different device", () => {
  it("keeps the draft in the database, picks it up again, and finishes it as one record", async () => {
    const binId = await idOf("N-1");
    const three = await t.asUser(owner, (tx) => core.createItems(tx, { count: 3, quickName: "Counted thing", userId: owner }));
    await t.asUser(owner, async (tx) => { await core.moveItems(tx, three.map((i) => i.id), binId); });

    const d1 = await t.asUser(fulfill, (tx) => loc.startAuditDraft(tx, binId, fulfill)); // someone who picks and packs can count
    expect(d1).toMatchObject({ location: { code: "N-1" }, scanned: [] });
    expect(await t.asUser(fulfill, (tx) => loc.saveAuditDraft(tx, d1.auditId, fulfill, [three[0].item_code, three[0].item_code, " ", three[1].item_code]))).toBe(2);

    // "a different device": a brand new request with no browser state at all
    const again = await t.asUser(fulfill, (tx) => loc.openAuditDraft(tx, fulfill));
    expect(again).toMatchObject({ auditId: d1.auditId, location: { id: binId, code: "N-1" }, scanned: [three[0].item_code, three[1].item_code] });
    expect((await t.asUser(fulfill, (tx) => loc.openAuditDraft(tx, fulfill, "n-1")))!.auditId).toBe(d1.auditId);
    expect(await t.asUser(fulfill, (tx) => loc.openAuditDraft(tx, fulfill, "N-2"))).toBeNull();
    // starting the same bin again carries on rather than starting a second count
    expect((await t.asUser(fulfill, (tx) => loc.startAuditDraft(tx, binId, fulfill))).auditId).toBe(d1.auditId);
    // it is hers: nobody else picks it up or overwrites it
    expect(await t.asUser(assistant, (tx) => loc.openAuditDraft(tx, assistant))).toBeNull();
    await expect(t.asUser(assistant, (tx) => loc.saveAuditDraft(tx, d1.auditId, assistant, []))).rejects.toThrow(/belongs to someone else/);
    // an unfinished count is not shown as a finished one
    expect((await t.asUser(owner, (tx) => loc.recentAudits(tx, 50))).some((a) => a.id === d1.auditId)).toBe(false);
    expect((await t.asUser(owner, (tx) => loc.locationDetail(tx, "N-1")))!.lastAudit).toBeNull();

    const result = await t.asUser(fulfill, (tx) => loc.saveAudit(tx, { locationId: binId, scanned: again!.scanned, userId: fulfill, auditId: d1.auditId }));
    expect(result.auditId).toBe(d1.auditId);
    expect([result.expected, result.found.length, result.missing.map((m) => m.item_code)]).toEqual([3, 2, [three[2].item_code]]);
    const rows = await t.asUser(owner, (tx) => tx`select finished_at, expected, found, missing, detail ->> 'status' as status from inventory_audits where location_id = ${binId}`);
    expect(rows.length).toBe(1); // the draft became the record; no second row
    expect(rows[0]).toMatchObject({ expected: 3, found: 2, missing: 1, status: "finished" });
    expect(await t.asUser(fulfill, (tx) => loc.openAuditDraft(tx, fulfill))).toBeNull();
    await expect(t.asUser(fulfill, (tx) => loc.saveAuditDraft(tx, d1.auditId, fulfill, ["x"]))).rejects.toThrow(/already finished/);
    expect((await t.asUser(owner, (tx) => loc.recentAudits(tx, 50))).find((a) => a.id === d1.auditId)).toMatchObject({ expected: 3, found: 2, missing: 1 });

    // giving up on a count leaves a trace but nothing that looks like a result
    const n2 = await idOf("N-2");
    const d2 = await t.asUser(photographer, (tx) => loc.startAuditDraft(tx, n2, photographer));
    await t.asUser(photographer, (tx) => loc.discardAuditDraft(tx, d2.auditId, photographer));
    expect(await t.asUser(photographer, (tx) => loc.openAuditDraft(tx, photographer))).toBeNull();
    expect((await t.asUser(owner, (tx) => loc.recentAudits(tx, 50))).some((a) => a.id === d2.auditId)).toBe(false);
  });
});

describe("anyone on the floor can report an item missing, and nothing more", () => {
  it("lets a fulfillment assistant and a photographer report, creating the to-do and heads-up once", async () => {
    const four = await t.asUser(owner, (tx) => core.createItems(tx, { count: 4, quickName: "Might vanish", userId: owner }));
    await t.asUser(owner, async (tx) => { await tx`update items set status = 'sold' where id = ${four[1].id}`; await tx`update items set status = 'shipped' where id = ${four[3].id}`; });
    // before the fix these roles got "not allowed" (they cannot add to-dos); now they can report
    expect(await t.asUser(fulfill, (tx) => loc.markMissing(tx, [four[0].id, four[1].id, four[3].id], { locationCode: "N-1" }))).toBe(2); // a shipped item is not "missing"
    expect(await t.asUser(photographer, (tx) => loc.markMissing(tx, [four[2].id]))).toBe(1);
    expect(await statusOf(four[0].id)).toBe("missing"); expect(await statusOf(four[3].id)).toBe("shipped");
    const tasks = await t.asUser(owner, (tx) => tx`select item_id, kind, urgency, detail, status from tasks where item_id in ${tx(four.map((f) => f.id))} order by created_at`);
    expect(tasks.map((x) => [x.item_id, x.kind, x.urgency])).toEqual([[four[0].id, "missing_item", "normal"], [four[1].id, "missing_item", "urgent"], [four[2].id, "missing_item", "normal"]]);
    expect(tasks[0].detail).toMatch(/last recorded in N-1/); expect(tasks[1].detail).toMatch(/sold and waiting to ship/);
    // reporting again changes nothing
    expect(await t.asUser(fulfill, (tx) => loc.markMissing(tx, [four[0].id]))).toBe(0);
    expect((await t.asUser(owner, (tx) => tx`select 1 from tasks where item_id = ${four[0].id}`)).length).toBe(1);
    const notes = await t.asUser(owner, (tx) => tx`select dedupe_key, link from notifications where kind = 'missing_inventory' and link = ${`/inventory/${four[0].item_code}`}`);
    expect(notes.length).toBe(1);
    const today = (await t.asUser(owner, (tx) => tx`select app.today()::text as d`))[0].d;
    expect(notes[0].dedupe_key).toBe(`missing:${four[0].id}:${today}`); // dated by the business's calendar, not the server's

    // the permission is narrow: these roles still cannot add to-dos or heads-ups directly, or delete anything
    await expect(t.asUser(fulfill, (tx) => tx`insert into tasks (kind, title) values ('custom', 'x')`)).rejects.toThrow();
    await expect(t.asUser(photographer, (tx) => tx`insert into notifications (kind, title) values ('x', 'y')`)).rejects.toThrow();
    // and people who never touch stock cannot use it at all
    const accountant = await t.makeUser("accountant"), off = await t.makeUser("fulfillment_assistant", { active: false });
    for (const who of [accountant, off]) await expect(t.asUser(who, (tx) => loc.markMissing(tx, [four[0].id]))).rejects.toThrow(/not allowed/);
    // hostile input is just ignored
    expect(await t.asUser(fulfill, (tx) => loc.markMissing(tx, ["'; drop table items; --", "nope"]))).toBe(0);
    // found again by scanning it into a bin: back in stock, to-do closed
    const foundBin = await t.asUser(owner, async (tx) => (await tx`insert into locations(code, kind) values ('FOUND-1','bin') returning id`)[0].id as string);
    await t.asUser(fulfill, (tx) => loc.scanInto(tx, foundBin, four[0].item_code));
    expect(await statusOf(four[0].id)).toBe("in_stock");
    expect((await t.asUser(owner, (tx) => tx`select status from tasks where item_id = ${four[0].id}`))[0].status).toBe("done");
  });
});
