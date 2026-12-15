// Shelves, bins, racks and stations: the storage map, batch moves and physical counts.
// Every function takes a transaction already running as the signed-in user. No Next.js imports.
import type { Tx } from "@/lib/db";
import { binCode, classifyScan } from "@/lib/codes";
import { UserError, findLocation, moveItems } from "@/server/core";

export type LocationKind = "room" | "zone" | "unit" | "shelf" | "bin" | "rack" | "hanging" | "station";
export type Loc = {
  id: string; code: string; name: string | null; kind: LocationKind; station_type: string | null;
  parent_id: string | null; capacity: number | null; sort: number; count: number;
};

// ---------- shelf order ----------
// Shelf and bin codes sort the way a person reads them: A-2 before A-10, A-01-02 before A-01-10.
// In SQL use `order by ${binOrder(tx, "l.code")}` (or write `app.natural_key(code) collate "C"` directly; the
// function is defined in migration 0230). In the browser use `naturalCompare`.

/** The same key the database function app.natural_key() makes: upper case, every run of digits padded to ten places. */
export function naturalKey(code: string | null | undefined): string {
  return (code ?? "").toUpperCase().replace(/\d+/g, (d) => (d.length >= 10 ? d : d.padStart(10, "0")));
}
/** Compare two shelf or bin codes in shelf order. Plain character order, like collate "C" in the database. */
export function naturalCompare(a: string | null | undefined, b: string | null | undefined): number {
  const x = naturalKey(a), y = naturalKey(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
/** An ORDER BY piece that sorts by a shelf or bin code column in shelf order. Other modules can use this for pick lists. */
export function binOrder(tx: Tx, column = "code") {
  return tx`app.natural_key(${tx(column)}) collate "C"`;
}

/** Statuses where the item is physically sitting in the building. Sold items wait on the shelf until they ship. */
export const PRESENT = ["in_stock", "processing", "listed", "reserved", "sold", "returned"] as const;

const CODE = /^[A-Z0-9]+(-[A-Z0-9]+)*$/;
export function cleanCode(raw: string): string {
  const code = raw.trim().toUpperCase().replace(/^LOC:/, "").replace(/\s+/g, "-");
  if (!code || code.length > 20 || !CODE.test(code)) throw new UserError("Use letters, numbers and dashes for the name on the label, like A-03-02 or PHOTO (20 characters at most).");
  return code;
}
function cap(v: number | null | undefined): number | null {
  if (v === null || v === undefined || Number.isNaN(v)) return null;
  if (!Number.isInteger(v) || v < 0 || v > 100000) throw new UserError("How many items fit should be a whole number, or leave it empty.");
  return v;
}

// ---------- creating structure ----------

/** The codes a shelving unit wizard will make, without touching the database. Useful as a preview. */
export function unitCodes(unit: string, shelves: number, binsPerShelf: number): { unit: string; shelves: string[]; bins: string[] } {
  const u = unit.trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(u)) throw new UserError("Give the shelving unit one to three letters, like A or AB.");
  if (!Number.isInteger(shelves) || shelves < 1 || shelves > 99) throw new UserError("Shelves: choose a number from 1 to 99.");
  if (!Number.isInteger(binsPerShelf) || binsPerShelf < 0 || binsPerShelf > 99) throw new UserError("Bins on each shelf: choose a number from 0 to 99.");
  const s: string[] = [], b: string[] = [];
  for (let i = 1; i <= shelves; i++) { s.push(binCode(u, i)); for (let j = 1; j <= binsPerShelf; j++) b.push(binCode(u, i, j)); }
  return { unit: u, shelves: s, bins: b };
}

async function insertLoc(tx: Tx, a: { code: string; name?: string | null; kind: LocationKind; parentId?: string | null; capacity?: number | null; sort?: number; stationType?: string | null }): Promise<{ id: string; created: boolean }> {
  const made = await tx<{ id: string }[]>`
    insert into locations (code, name, kind, parent_id, capacity, sort, station_type)
    values (${a.code}, ${a.name?.trim() || null}, ${a.kind}, ${a.parentId ?? null}, ${a.capacity ?? null}, ${a.sort ?? 0}, ${a.stationType ?? null})
    on conflict (code) do nothing returning id`;
  if (made.length) return { id: made[0].id, created: true };
  const old = (await tx<{ id: string; kind: string; archived: boolean }[]>`select id, kind, archived from locations where code = ${a.code}`)[0];
  if (old.kind !== a.kind) throw new UserError(`${a.code} is already used for something else. Pick a different letter or name.`);
  if (old.archived) await tx`update locations set archived = false where id = ${old.id}`;
  return { id: old.id, created: false };
}

/**
 * "Add a shelving unit": unit A with 4 shelves of 3 bins makes A, A-01..A-04 and A-01-01..A-04-03.
 * With zero bins per shelf, items sit straight on the shelves. Safe to run again to add shelves to a unit.
 */
export async function createUnit(tx: Tx, a: { unit: string; shelves: number; binsPerShelf: number; capacity?: number | null; name?: string | null; parentId?: string | null }): Promise<{ unit: string; created: number; spots: string[] }> {
  const codes = unitCodes(a.unit, a.shelves, a.binsPerShelf);
  const capacity = cap(a.capacity);
  let created = 0;
  const unit = await insertLoc(tx, { code: codes.unit, name: a.name, kind: "unit", parentId: a.parentId });
  if (unit.created) created++;
  for (let i = 1; i <= a.shelves; i++) {
    const shelf = await insertLoc(tx, { code: binCode(codes.unit, i), kind: "shelf", parentId: unit.id, sort: i, capacity: a.binsPerShelf === 0 ? capacity : null });
    if (shelf.created) created++;
    for (let j = 1; j <= a.binsPerShelf; j++) {
      const bin = await insertLoc(tx, { code: binCode(codes.unit, i, j), kind: "bin", parentId: shelf.id, sort: j, capacity });
      if (bin.created) created++;
    }
  }
  return { unit: codes.unit, created, spots: a.binsPerShelf === 0 ? codes.shelves : codes.bins };
}

/** A garment rack with numbered hanging positions: rack R with 6 positions makes R and R-01..R-06. */
export async function createRack(tx: Tx, a: { code: string; positions: number; capacity?: number | null; name?: string | null; parentId?: string | null }): Promise<{ rack: string; created: number; spots: string[] }> {
  const code = a.code.trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(code)) throw new UserError("Give the rack one to three letters, like R or RA.");
  if (!Number.isInteger(a.positions) || a.positions < 1 || a.positions > 99) throw new UserError("Hanging sections: choose a number from 1 to 99.");
  const capacity = cap(a.capacity);
  let created = 0;
  const rack = await insertLoc(tx, { code, name: a.name, kind: "rack", parentId: a.parentId });
  if (rack.created) created++;
  const spots: string[] = [];
  for (let i = 1; i <= a.positions; i++) {
    const spot = await insertLoc(tx, { code: binCode(code, i), kind: "hanging", parentId: rack.id, sort: i, capacity });
    if (spot.created) created++;
    spots.push(binCode(code, i));
  }
  return { rack: code, created, spots };
}

/** One place on its own: a room, a zone, a work station, or a single bin. */
export async function createPlace(tx: Tx, a: { code: string; name?: string | null; kind: "room" | "zone" | "station" | "bin"; stationType?: string | null; capacity?: number | null; parentId?: string | null }): Promise<{ id: string; code: string }> {
  const code = cleanCode(a.code);
  if (!["room", "zone", "station", "bin"].includes(a.kind)) throw new UserError("Choose what kind of place this is.");
  const stationType = a.kind === "station" ? a.stationType : null;
  if (a.kind === "station" && !["processing", "photography", "fulfillment"].includes(stationType ?? "")) throw new UserError("Choose what the station is for.");
  const existing = (await tx`select 1 from locations where code = ${code} and not archived`).length;
  if (existing) throw new UserError(`${code} already exists.`);
  const r = await insertLoc(tx, { code, name: a.name, kind: a.kind, stationType, capacity: cap(a.capacity), parentId: a.parentId });
  return { id: r.id, code };
}

// ---------- the map ----------

export type Fullness = { level: "empty" | "some" | "nearly" | "full" | "over" | "open"; label: string; pct: number | null };
/** Words and a level for how full a spot is. The words always appear next to the color. */
export function fullness(count: number, capacity: number | null): Fullness {
  if (capacity === null) return { level: count ? "open" : "empty", label: count ? "No limit set" : "Empty", pct: null };
  if (count === 0) return { level: "empty", label: "Empty", pct: 0 };
  if (count > capacity) return { level: "over", label: `Over by ${count - capacity}`, pct: 100 };
  if (count === capacity) return { level: "full", label: "Full", pct: 100 };
  const pct = Math.round((count / capacity) * 100);
  return pct >= 80 ? { level: "nearly", label: "Nearly full", pct } : { level: "some", label: `${capacity - count} free`, pct };
}

export type Overview = {
  locations: Loc[];
  totals: { capacity: number; occupied: number; available: number; spotsWithoutLimit: number; shelved: number; unshelved: number; processing: number; awaiting: number; missing: number };
};

export type CapacityTotals = { capacity: number; occupied: number; available: number; spotsWithoutLimit: number };
type CapLoc = Pick<Loc, "id" | "parent_id" | "capacity" | "count" | "kind">;

/**
 * Add up space without counting anything twice. A limit counts at the most specific level that has one:
 * when a shelf has a limit and its bins have limits too, the bins' limits are used and the shelf's is ignored.
 * "Occupied" is items sitting in the spots whose limit counts, so the two numbers always describe the same places.
 */
export function capacityTotals(locations: CapLoc[]): CapacityTotals {
  const byId = new Map(locations.map((l) => [l.id, l]));
  // does anything underneath this spot carry a limit?
  const limitBelow = new Set<string>();
  for (const l of locations) {
    if (l.capacity === null) continue;
    let p = l.parent_id ? byId.get(l.parent_id) : undefined;
    for (let hops = 0; p && hops < 12; hops++) { limitBelow.add(p.id); p = p.parent_id ? byId.get(p.parent_id) : undefined; }
  }
  let capacity = 0, occupied = 0, available = 0, spotsWithoutLimit = 0;
  for (const l of locations) {
    if (l.capacity !== null && !limitBelow.has(l.id)) { capacity += l.capacity; occupied += l.count; available += Math.max(0, l.capacity - l.count); continue; }
    // no limit that counts here: it holds items (or is a bin or hanging section) with nothing saying how many fit
    if (l.capacity === null ? (l.count > 0 || ["bin", "hanging"].includes(l.kind)) : l.count > 0) spotsWithoutLimit++;
  }
  return { capacity, occupied, available, spotsWithoutLimit };
}

/** Space for one spot and everything inside it, by the same rule. Used on a shelf's own page so it reflects its bins too. */
export function capacityUnder(locations: CapLoc[], rootId: string): CapacityTotals & { count: number } {
  const kids = new Map<string, CapLoc[]>();
  for (const l of locations) if (l.parent_id) kids.set(l.parent_id, [...(kids.get(l.parent_id) ?? []), l]);
  const inside: CapLoc[] = [];
  const walk = (id: string, depth: number) => { const me = locations.find((l) => l.id === id); if (!me || depth > 12) return; inside.push(me); for (const k of kids.get(id) ?? []) walk(k.id, depth + 1); };
  walk(rootId, 0);
  return { ...capacityTotals(inside), count: inside.reduce((s, l) => s + l.count, 0) };
}

export async function storageOverview(tx: Tx): Promise<Overview> {
  const locations = await tx<Loc[]>`
    select l.id, l.code, l.name, l.kind, l.station_type, l.parent_id, l.capacity, l.sort,
           (select count(*)::int from items i where i.location_id = l.id and i.status in ${tx(PRESENT as unknown as string[])}) as count
    from locations l where not l.archived order by ${binOrder(tx, "l.code")}`;
  const t = (await tx<{ shelved: number; unshelved: number; processing: number; awaiting: number; missing: number }[]>`
    select count(*) filter (where status in ${tx(PRESENT as unknown as string[])} and location_id is not null)::int as shelved,
           count(*) filter (where status in ${tx(PRESENT as unknown as string[])} and location_id is null)::int as unshelved,
           count(*) filter (where status = 'processing')::int as processing,
           count(*) filter (where status = 'sold')::int as awaiting,
           count(*) filter (where status = 'missing')::int as missing
    from items`)[0];
  return { locations, totals: { ...capacityTotals(locations), ...t } };
}

export type MapUnit = { unit: Loc; rows: { shelf: Loc; spots: Loc[] }[]; count: number; capacity: number | null };
export type StorageMap = { units: MapUnit[]; racks: { rack: Loc; spots: Loc[]; count: number }[]; stations: Loc[]; areas: Loc[]; loose: Loc[] };

/** Arrange locations for the picture: units as columns, shelves as rows (top shelf last number first), bins as tiles. */
export function buildMap(locations: Loc[]): StorageMap {
  const kids = new Map<string, Loc[]>();
  for (const l of locations) if (l.parent_id) kids.set(l.parent_id, [...(kids.get(l.parent_id) ?? []), l]);
  const bySort = (a: Loc, b: Loc) => a.sort - b.sort || naturalCompare(a.code, b.code);
  const used = new Set<string>();
  const units: MapUnit[] = locations.filter((l) => l.kind === "unit").map((unit) => {
    used.add(unit.id);
    const shelves = (kids.get(unit.id) ?? []).filter((l) => l.kind === "shelf").sort(bySort);
    let count = unit.count, capTotal = 0, anyCap = false;
    const rows = shelves.map((shelf) => {
      used.add(shelf.id);
      const bins = (kids.get(shelf.id) ?? []).filter((l) => l.kind === "bin").sort(bySort);
      bins.forEach((b) => used.add(b.id));
      const spots = bins.length ? bins : [shelf];
      count += shelf.count + bins.reduce((s, b) => s + b.count, 0);
      // most specific level wins: bins with limits replace the shelf's own limit, and a shelf with a limit but unlimited bins still counts
      const binCap = bins.filter((b) => b.capacity !== null);
      if (binCap.length) { capTotal += binCap.reduce((s, b) => s + b.capacity!, 0); anyCap = true; }
      else if (shelf.capacity !== null) { capTotal += shelf.capacity; anyCap = true; }
      return { shelf, spots };
    });
    return { unit, rows: rows.reverse(), count, capacity: anyCap ? capTotal : null };
  });
  const racks = locations.filter((l) => l.kind === "rack").map((rack) => {
    used.add(rack.id);
    const spots = (kids.get(rack.id) ?? []).filter((l) => l.kind === "hanging").sort(bySort);
    spots.forEach((s) => used.add(s.id));
    return { rack, spots, count: rack.count + spots.reduce((s, x) => s + x.count, 0) };
  });
  const stations = locations.filter((l) => l.kind === "station"); stations.forEach((s) => used.add(s.id));
  const areas = locations.filter((l) => l.kind === "room" || l.kind === "zone"); areas.forEach((s) => used.add(s.id));
  return { units, racks, stations, areas, loose: locations.filter((l) => !used.has(l.id)) };
}

export type FloorItem = { id: string; item_code: string; display_name: string; size: string | null; color: string | null; status: string; photo_path: string | null; location_code: string | null };

const LISTS = {
  unshelved: "Items with no shelf yet",
  processing: "Items being processed",
  awaiting: "Sold, waiting to ship",
  missing: "Missing items",
} as const;
export type ListKey = keyof typeof LISTS;
export const LIST_TITLES: Record<ListKey, string> = LISTS;
export function isListKey(v: unknown): v is ListKey { return typeof v === "string" && v in LISTS; }

export async function listFloorItems(tx: Tx, which: ListKey, limit = 60): Promise<FloorItem[]> {
  const where = which === "unshelved" ? tx`status in ${tx(PRESENT as unknown as string[])} and location_id is null`
    : which === "processing" ? tx`status = 'processing'` : which === "awaiting" ? tx`status = 'sold'` : tx`status = 'missing'`;
  return tx<FloorItem[]>`select id, item_code, display_name, size, color, status, photo_path, location_code from v_items where ${where} order by item_seq limit ${limit}`;
}

// ---------- one location ----------

export type Movement = { item_code: string; display_name: string; from_code: string | null; to_code: string | null; reason: string; moved_at: Date; moved_by_name: string | null };

export async function locationDetail(tx: Tx, rawCode: string) {
  const code = rawCode.trim().toUpperCase();
  const loc = (await tx<(Omit<Loc, "count"> & { archived: boolean; parent_code: string | null })[]>`
    select l.id, l.code, l.name, l.kind, l.station_type, l.parent_id, l.capacity, l.sort, l.archived, p.code as parent_code
    from locations l left join locations p on p.id = l.parent_id where upper(l.code) = ${code}`)[0];
  if (!loc) return null;
  const items = await tx<(FloorItem & { last_audited_at: Date | null })[]>`
    select v.id, v.item_code, v.display_name, v.size, v.color, v.status, v.photo_path, v.location_code, i.last_audited_at
    from v_items v join items i on i.id = v.id
    where v.location_id = ${loc.id} and v.status in ${tx([...PRESENT, "missing"])} order by v.item_seq`;
  const children = await tx<Loc[]>`
    select l.id, l.code, l.name, l.kind, l.station_type, l.parent_id, l.capacity, l.sort,
           (select count(*)::int from items i where i.location_id = l.id and i.status in ${tx(PRESENT as unknown as string[])}) as count
    from locations l where l.parent_id = ${loc.id} and not l.archived order by l.sort, ${binOrder(tx, "l.code")}`;
  // this spot and everything inside it, so a shelf's page counts what is in its bins as well
  const tree = await tx<CapLoc[]>`
    with recursive t as (
      select id, parent_id, capacity, kind, 0 as depth from locations where id = ${loc.id}
      union all select l.id, l.parent_id, l.capacity, l.kind, t.depth + 1 from locations l join t on l.parent_id = t.id where not l.archived and t.depth < 12)
    select t.id, t.parent_id, t.capacity, t.kind,
           (select count(*)::int from items i where i.location_id = t.id and i.status in ${tx(PRESENT as unknown as string[])}) as count
    from t`;
  const rollup = capacityUnder([...tree], loc.id);
  const movements = await tx<Movement[]>`
    select i.item_code, coalesce(p.name, i.quick_name, 'Unidentified item') as display_name, f.code as from_code, t.code as to_code, m.reason, m.moved_at,
           (select nullif(display_name, '') from profiles pr where pr.user_id = m.moved_by) as moved_by_name
    from item_movements m join items i on i.id = m.item_id left join products p on p.id = i.product_id
    left join locations f on f.id = m.from_location_id left join locations t on t.id = m.to_location_id
    where m.from_location_id = ${loc.id} or m.to_location_id = ${loc.id}
    order by m.moved_at desc, m.id desc limit 25`;
  const lastAudit = (await tx<{ finished_at: Date | null; expected: number | null; found: number | null; missing: number | null; unexpected: number | null }[]>`
    select finished_at, expected, found, missing, unexpected from inventory_audits where location_id = ${loc.id} and finished_at is not null and expected is not null order by finished_at desc limit 1`)[0] ?? null;
  const present = items.filter((i) => i.status !== "missing");
  return { loc, items: present, missingHere: items.filter((i) => i.status === "missing"), children, movements, lastAudit, rollup };
}

export async function updateLocation(tx: Tx, id: string, a: { name: string | null; capacity: number | null }) {
  const r = await tx`update locations set name = ${a.name?.trim() || null}, capacity = ${cap(a.capacity)} where id = ${id}`;
  if (!r.count) throw new UserError("That shelf or bin wasn't found, or your account can't change it.");
}

/** Archive a spot that has nothing in it. Parts of it (shelves, bins) go with it, and they must be empty too. */
export async function archiveLocation(tx: Tx, id: string): Promise<number> {
  const ids = (await tx<{ id: string }[]>`
    with recursive tree as (select id from locations where id = ${id} union all select l.id from locations l join tree t on l.parent_id = t.id)
    select id from tree`).map((r) => r.id);
  if (!ids.length) throw new UserError("That shelf or bin wasn't found.");
  const inside = (await tx<{ n: number }[]>`select count(*)::int as n from items where location_id in ${tx(ids)} and status in ${tx(PRESENT as unknown as string[])}`)[0].n;
  if (inside) throw new UserError(`There ${inside === 1 ? "is still 1 item" : `are still ${inside} items`} here. Move everything out first, then archive it.`);
  const r = await tx`update locations set archived = true where id in ${tx(ids)} and not archived`;
  if (!r.count) throw new UserError("Your account can't archive shelves or bins.");
  return r.count;
}

/** Move everything in one spot to another in one step. Each item gets its own line in the movement history. */
export async function moveAll(tx: Tx, fromId: string, toCode: string): Promise<{ moved: number; to: string }> {
  const to = await findLocation(tx, cleanCode(toCode));
  if (!to) throw new UserError(`${toCode.trim().toUpperCase()} doesn't exist yet. Check the label, or add it first.`);
  if (to.id === fromId) throw new UserError("That's the same spot. Choose a different one.");
  const ids = (await tx<{ id: string }[]>`select id from items where location_id = ${fromId} and status in ${tx(PRESENT as unknown as string[])}`).map((r) => r.id);
  if (!ids.length) throw new UserError("There's nothing here to move.");
  const moved = await moveItems(tx, ids, to.id, "batch_move");
  return { moved, to: to.code };
}

export type ScanInResult = { item_code: string; name: string; moved: boolean; from: string | null; count: number; capacity: number | null; over: boolean; note: string | null };

/** Scan one item into a spot. Used over and over while shelving. */
export async function scanInto(tx: Tx, locationId: string, raw: string): Promise<ScanInResult> {
  const c = classifyScan(raw);
  if (c.kind === "location") throw new UserError("That's a shelf or bin label. Scan the item's own label.");
  if (c.kind !== "item") throw new UserError(`"${raw.trim()}" isn't an item label.`);
  const item = (await tx<{ id: string; item_code: string; status: string; display_name: string; location_code: string | null; location_id: string | null }[]>`
    select id, item_code, status, display_name, location_code, location_id from v_items where item_code = ${c.value}`)[0];
  if (!item) throw new UserError(`${c.value} isn't in the system yet.`);
  if (item.status === "reserved_label") throw new UserError(`${c.value} is a blank label that hasn't been attached to an item yet. Add the item first.`);
  if (["shipped", "donated", "disposed", "removed"].includes(item.status)) throw new UserError(`${c.value} is marked ${item.status}, so it shouldn't be on a shelf. Check the item before shelving it.`);
  const wasMissing = item.status === "missing";
  const moved = (await moveItems(tx, [item.id], locationId, "scan")) > 0;
  if (wasMissing && !moved) await recover(tx, [item.id]);
  if (wasMissing) await closeMissingTasks(tx, [item.id]);
  const loc = (await tx<{ capacity: number | null; count: number }[]>`
    select capacity, (select count(*)::int from items i where i.location_id = l.id and i.status in ${tx(PRESENT as unknown as string[])}) as count from locations l where id = ${locationId}`)[0];
  if (!loc) throw new UserError("That shelf or bin wasn't found.");
  return {
    item_code: item.item_code, name: item.display_name, moved, from: moved ? item.location_code : null, count: loc.count, capacity: loc.capacity,
    over: loc.capacity !== null && loc.count > loc.capacity,
    note: wasMissing ? "This one was marked missing. Found it." : !moved ? "Already here." : null,
  };
}

async function recover(tx: Tx, itemIds: string[]) {
  if (itemIds.length) await tx`update items set status = 'in_stock' where id in ${tx(itemIds)} and status = 'missing'`;
}
async function closeMissingTasks(tx: Tx, itemIds: string[]) {
  if (itemIds.length) await tx`update tasks set status = 'done', done_at = now() where kind = 'missing_item' and status = 'open' and item_id in ${tx(itemIds)}`;
}

// ---------- physical count ----------

export type AuditItem = { id: string; item_code: string; display_name: string; size: string | null; color: string | null; status: string; photo_path: string | null; location_code: string | null };
export type AuditResult = {
  auditId: string; location: { id: string; code: string };
  expected: number; found: AuditItem[]; missing: AuditItem[]; unexpected: AuditItem[];
  /** were marked missing, and turned up in this count */
  recovered: AuditItem[];
  /** scanned codes that aren't items in the system */
  unknown: string[];
};

/** What the system believes is in this spot right now. */
export async function auditExpected(tx: Tx, locationId: string): Promise<AuditItem[]> {
  return tx<AuditItem[]>`
    select id, item_code, display_name, size, color, status, photo_path, location_code from v_items
    where location_id = ${locationId} and status in ${tx(PRESENT as unknown as string[])} order by item_seq`;
}

// A count in progress is kept in the database (an inventory_audits row with no finish time and
// detail = { status: "draft", scanned: [...] }), so it survives a reload, a closed tab or a switch to another device.

export type AuditDraft = { auditId: string; location: { id: string; code: string; name: string | null }; scanned: string[]; startedAt: Date };
const DRAFT_MAX = 5000;
const cleanScans = (scanned: string[]) => [...new Set(scanned.map((s) => String(s ?? "").trim().slice(0, 80)).filter(Boolean))].slice(0, DRAFT_MAX);

/** Start counting a spot, or pick up this person's unfinished count of it. */
export async function startAuditDraft(tx: Tx, locationId: string, userId: string): Promise<AuditDraft> {
  const loc = (await tx<{ id: string; code: string; name: string | null }[]>`select id, code, name from locations where id = ${locationId} and not archived`)[0];
  if (!loc) throw new UserError("That shelf or bin wasn't found.");
  const open = (await tx<{ id: string; started_at: Date; detail: { scanned?: string[] } }[]>`
    select id, started_at, detail from inventory_audits
    where location_id = ${loc.id} and started_by = ${userId} and finished_at is null and detail ->> 'status' = 'draft'
    order by started_at desc limit 1`)[0];
  if (open) return { auditId: open.id, location: loc, scanned: cleanScans(open.detail?.scanned ?? []), startedAt: open.started_at };
  const made = (await tx<{ id: string; started_at: Date }[]>`
    insert into inventory_audits (location_id, started_by, detail) values (${loc.id}, ${userId}, ${tx.json({ status: "draft", scanned: [] })})
    returning id, started_at`)[0];
  if (!made) throw new UserError("Your account can't count shelves or bins.");
  return { auditId: made.id, location: loc, scanned: [], startedAt: made.started_at };
}

/** Save what has been scanned so far. Called after every scan; cheap and safe to repeat. */
export async function saveAuditDraft(tx: Tx, auditId: string, userId: string, scanned: string[]): Promise<number> {
  const list = cleanScans(scanned);
  const r = await tx`
    update inventory_audits set detail = ${tx.json({ status: "draft", scanned: list })}
    where id = ${auditId} and started_by = ${userId} and finished_at is null and detail ->> 'status' = 'draft'`;
  if (!r.count) throw new UserError("That count was already finished or belongs to someone else. Start it again from the bin.");
  return list.length;
}

/** This person's most recent unfinished count, if any, so the count screen can offer to carry on. */
export async function openAuditDraft(tx: Tx, userId: string, locationCode?: string | null): Promise<AuditDraft | null> {
  const code = locationCode?.trim().toUpperCase() || null;
  const r = (await tx<{ id: string; started_at: Date; detail: { scanned?: string[] }; loc_id: string; code: string; name: string | null }[]>`
    select a.id, a.started_at, a.detail, l.id as loc_id, l.code, l.name
    from inventory_audits a join locations l on l.id = a.location_id
    where a.started_by = ${userId} and a.finished_at is null and a.detail ->> 'status' = 'draft' and not l.archived
      ${code ? tx`and upper(l.code) = ${code}` : tx``}
    order by a.started_at desc limit 1`)[0];
  return r ? { auditId: r.id, location: { id: r.loc_id, code: r.code, name: r.name }, scanned: cleanScans(r.detail?.scanned ?? []), startedAt: r.started_at } : null;
}

/** Give up on an unfinished count. The row is kept, marked abandoned, so the history shows it was started. */
export async function discardAuditDraft(tx: Tx, auditId: string, userId: string): Promise<void> {
  await tx`
    update inventory_audits set finished_at = now(), detail = detail || ${tx.json({ status: "abandoned" })}
    where id = ${auditId} and started_by = ${userId} and finished_at is null and detail ->> 'status' = 'draft'`;
}

/**
 * Finish a count: compare what was scanned with what should be there and save the result.
 * Nothing is marked missing or moved here; the person decides that on the result screen.
 * With `auditId`, the saved draft of this count becomes the finished record.
 */
export async function saveAudit(tx: Tx, a: { locationId: string; scanned: string[]; userId?: string | null; startedAt?: Date | null; auditId?: string | null }): Promise<AuditResult> {
  const loc = (await tx<{ id: string; code: string }[]>`select id, code from locations where id = ${a.locationId}`)[0];
  if (!loc) throw new UserError("That shelf or bin wasn't found.");
  const codes: string[] = [], unknown: string[] = [];
  for (const raw of a.scanned) {
    const c = classifyScan(raw);
    if (c.kind === "item") { if (!codes.includes(c.value)) codes.push(c.value); }
    else if (c.kind !== "location" && raw.trim() && !unknown.includes(raw.trim())) unknown.push(raw.trim());
  }
  const expected = await auditExpected(tx, loc.id);
  const scannedRows = codes.length ? await tx<AuditItem[]>`
    select id, item_code, display_name, size, color, status, photo_path, location_code from v_items where item_code in ${tx(codes)} order by item_seq` : [];
  const known = new Set(scannedRows.map((r) => r.item_code));
  for (const c of codes) if (!known.has(c)) unknown.push(c);
  const expectedIds = new Set(expected.map((e) => e.id)), scannedIds = new Set(scannedRows.map((r) => r.id));
  const found = expected.filter((e) => scannedIds.has(e.id));
  const missing = expected.filter((e) => !scannedIds.has(e.id));
  const extra = scannedRows.filter((r) => !expectedIds.has(r.id) && r.status !== "reserved_label");
  for (const r of scannedRows) if (r.status === "reserved_label") unknown.push(`${r.item_code} (blank label, not attached to an item yet)`);
  // an item marked missing that is sitting right here is simply found again
  const recovered = extra.filter((r) => r.status === "missing" && r.location_code === loc.code);
  const unexpected = extra.filter((r) => !recovered.includes(r));
  await recover(tx, recovered.map((r) => r.id));
  await closeMissingTasks(tx, recovered.map((r) => r.id));
  const seen = [...found, ...extra].map((r) => r.id);
  if (seen.length) await tx`update items set last_audited_at = now() where id in ${tx(seen)}`;
  const slim = (xs: AuditItem[]) => xs.map((x) => x.item_code);
  const detail = { status: "finished", found: slim(found), missing: slim(missing), unexpected: slim(unexpected), recovered: slim(recovered), unknown };
  let audit: { id: string } | undefined;
  if (a.auditId) {
    audit = (await tx<{ id: string }[]>`
      update inventory_audits set finished_at = now(), expected = ${expected.length}, found = ${found.length + recovered.length}, missing = ${missing.length},
                                  unexpected = ${unexpected.length}, detail = ${tx.json(detail)}
      where id = ${a.auditId} and location_id = ${loc.id} and finished_at is null returning id`)[0];
  }
  audit ??= (await tx<{ id: string }[]>`
    insert into inventory_audits (location_id, started_by, started_at, finished_at, expected, found, missing, unexpected, detail)
    values (${loc.id}, ${a.userId ?? null}, ${a.startedAt ?? new Date()}, now(), ${expected.length}, ${found.length + recovered.length}, ${missing.length}, ${unexpected.length}, ${tx.json(detail)})
    returning id`)[0];
  return { auditId: audit.id, location: loc, expected: expected.length, found, missing, unexpected, recovered, unknown };
}

/** Mark items missing after a count. Each gets a to-do and a heads-up so someone looks for it; nothing is deleted. */
export async function markMissing(tx: Tx, itemIds: string[], opts: { locationCode?: string | null } = {}): Promise<number> {
  const ids = [...new Set(itemIds)].filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 2000);
  if (!ids.length) return 0;
  // app.report_missing (migration 0230) does the whole job for one item and is open to every floor role, including
  // people who pick, pack and photograph. It changes nothing except that item, its "find it" to-do and one heads-up.
  const rows = await tx<{ ok: boolean }[]>`select app.report_missing(x, ${opts.locationCode ?? null}) as ok from unnest(${ids}::uuid[]) as x`;
  return rows.filter((r) => r.ok).length;
}

/** Items that turned up in a spot they weren't recorded in: record them here. */
export async function moveHere(tx: Tx, itemIds: string[], locationId: string): Promise<number> {
  const n = await moveItems(tx, itemIds, locationId, "audit");
  await closeMissingTasks(tx, itemIds);
  return n;
}

export async function recentAudits(tx: Tx, limit = 8) {
  return tx<{ id: string; code: string | null; finished_at: Date | null; expected: number | null; found: number | null; missing: number | null; unexpected: number | null }[]>`
    select a.id, l.code, a.finished_at, a.expected, a.found, a.missing, a.unexpected
    from inventory_audits a left join locations l on l.id = a.location_id where a.finished_at is not null and a.expected is not null order by a.finished_at desc limit ${limit}`;
}

/** Spots to pick from in menus: anything that can hold items. */
export async function holdingSpots(tx: Tx) {
  return tx<{ id: string; code: string; name: string | null; kind: string }[]>`select id, code, name, kind from locations where not archived order by ${binOrder(tx)}`;
}

/** The label-worthy spots inside a unit, rack or room (its bins, hanging sections and bare shelves), or the spot itself. */
export async function spotCodesUnder(tx: Tx, rawCode: string): Promise<string[]> {
  const code = rawCode.trim().toUpperCase();
  const rows = await tx<{ code: string; kind: string; kids: number; depth: number }[]>`
    with recursive tree as (
      select id, code, kind, 0 as depth from locations where upper(code) = ${code} and not archived
      union all select l.id, l.code, l.kind, t.depth + 1 from locations l join tree t on l.parent_id = t.id where not l.archived)
    select t.code, t.kind, t.depth, (select count(*)::int from locations c where c.parent_id = t.id and not c.archived) as kids from tree t order by app.natural_key(t.code) collate "C"`;
  if (!rows.length) throw new UserError(`${code} isn't in the system yet.`);
  const leaves = rows.filter((r) => r.kids === 0).map((r) => r.code);
  return leaves.length ? leaves : [rows[0].code];
}
