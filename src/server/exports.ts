// Exports and backups. Every function takes a transaction running as the signed-in user, so row level security decides
// what comes out: a person who can't see costs gets no costs, whatever they ask for. No Next.js imports here.
import { Zip, ZipDeflate, ZipPassThrough, strToU8 } from "fflate";
import type { Tx } from "@/lib/db";
import { fmtCents } from "@/lib/money";
import { UserError } from "@/server/core";

// ---------- CSV writing ----------

type Cell = string | number | boolean | null | undefined | Date;
const needsQuotes = /[",\r\n]|^\s|\s$|^\\/;
function quote(s: string) { return `"${s.replace(/"/g, '""')}"`; }

/** A spreadsheet would run a cell that starts with = + or @ as a formula. Text cells that do get a leading apostrophe. */
function safeText(s: string): string { return /^[=+@\t]/.test(s) || (/^-/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) ? `'${s}` : s; }

function line(cells: Cell[], guard: boolean): string {
  return cells.map((c) => {
    if (c === null || c === undefined) return "";
    if (c instanceof Date) return c.toISOString();
    const s = typeof c === "string" ? (guard ? safeText(c) : c) : String(c);
    return needsQuotes.test(s) ? quote(s) : s;
  }).join(",") + "\r\n";
}
/** A CSV for people to open in a spreadsheet. */
export function toCsv(headers: string[], rows: Cell[][]): string {
  return "﻿" + line(headers, false) + rows.map((r) => line(r, true)).join("");
}
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const dollars = (c: number | null) => (c === null || c === undefined ? null : fmtCents(c).replace(/[$,]/g, ""));

// ---------- item filters shared by the inventory and label exports ----------

export type ItemFilter = { status?: string | null; shelf?: string | null; purchase?: string | null; from?: number | null; to?: number | null };
const ON_HAND = ["in_stock", "processing", "listed", "reserved", "returned"];
const STATUSES = ["reserved_label", "in_stock", "processing", "listed", "reserved", "sold", "shipped", "returned", "missing", "donated", "disposed", "removed"];

export function readItemFilter(q: URLSearchParams): ItemFilter {
  const n = (k: string) => { const m = (q.get(k) ?? "").match(/(\d{1,9})\s*$/); return m ? Number(m[1]) : null; };
  return { status: q.get("status") || null, shelf: q.get("shelf")?.trim() || null, purchase: q.get("purchase")?.trim() || null, from: n("from"), to: n("to") };
}
function where(tx: Tx, f: ItemFilter, dflt: "all" | "on_hand") {
  const status = f.status || dflt;
  if (status !== "all" && status !== "on_hand" && !STATUSES.includes(status)) throw new UserError("That isn't a status we know.");
  const list = status === "on_hand" ? ON_HAND : [status];
  const purchase = f.purchase ? f.purchase.toUpperCase().replace(/^(?:LOT-?)?0*(\d+)$/, (_, n) => `LOT-${String(n).padStart(6, "0")}`) : null;
  return tx`
    ${status === "all" ? tx`true` : tx`v.status in ${tx(list)}`}
    ${f.shelf ? tx`and upper(v.location_code) = upper(${f.shelf})` : tx``}
    ${purchase ? tx`and v.lot_id = (select id from lot_labels where lot_code = ${purchase})` : tx``}
    ${f.from ? tx`and v.item_seq >= ${f.from}` : tx``}
    ${f.to ? tx`and v.item_seq <= ${f.to}` : tx``}`;
}

// ---------- everyday exports ----------

/** Every item with its product, size, shelf, status and dates. Cost columns are only queried and written for people who may see costs. */
export async function inventoryCsv(tx: Tx, a: { canFin: boolean; filter?: ItemFilter }): Promise<{ csv: string; rows: number }> {
  const cond = where(tx, a.filter ?? {}, "all");
  const rows = a.canFin
    ? await tx`select v.*, i.last_audited_at, ll.lot_code, c.cost_cents, c.cost_status from v_items v join items i on i.id = v.id left join lot_labels ll on ll.id = v.lot_id left join item_costs c on c.item_id = v.id where ${cond} order by v.item_seq`
    : await tx`select v.*, i.last_audited_at, ll.lot_code from v_items v join items i on i.id = v.id left join lot_labels ll on ll.id = v.lot_id where ${cond} order by v.item_seq`;
  const headers = ["item_number", "status", "product", "brand", "style_or_model", "category", "subcategory", "upc", "size", "color", "condition", "flaws", "shelf", "purchase_number",
    "received", "processed", "listed", "sold", "last_checked", "added", "days_in_stock", "photos", "notes", ...(a.canFin ? ["cost", "cost_is"] : [])];
  const data = rows.map((r) => [r.item_code, r.status, r.display_name, r.brand, r.model, r.category, r.subcategory, r.upc, r.size, r.color, r.condition, r.defects, r.location_code, r.lot_code,
    day(r.received_at), day(r.processed_at), day(r.listed_at), day(r.sold_at), day(r.last_audited_at), day(r.created_at), r.age_days, r.photo_count, r.notes,
    ...(a.canFin ? [dollars(r.cost_cents), r.cost_status === "unknown" ? "not known" : r.cost_status] : [])] as Cell[]);
  return { csv: toCsv(headers, data), rows: rows.length };
}

/** For label software: one row per item. The barcode value is the item number itself, which is what the app's scanner reads. */
export async function labelsCsv(tx: Tx, filter: ItemFilter = {}): Promise<{ csv: string; rows: number }> {
  const rows = await tx`select v.item_code, v.display_name, v.size, v.color from v_items v where ${where(tx, filter, "on_hand")} order by v.item_seq`;
  return { csv: toCsv(["item_number", "barcode_value", "name", "size", "color"], rows.map((r) => [r.item_code, r.item_code, r.display_name, r.size, r.color])), rows: rows.length };
}

export type AuditKind = "shelves" | "missing" | "movements";
/** Shelf check exports: what should be on each shelf and when it was last checked, what is missing, and the full movement history. */
export async function auditCsv(tx: Tx, kind: AuditKind): Promise<{ csv: string; rows: number }> {
  if (kind === "shelves") {
    const rows = await tx`
      select v.location_code, v.item_code, v.display_name, v.brand, v.size, v.color, v.status, i.last_audited_at,
             (select max(m.moved_at) from item_movements m where m.item_id = v.id) as last_moved
      from v_items v join items i on i.id = v.id where v.status in ${tx(ON_HAND)} order by v.location_code nulls last, v.item_seq`;
    return { rows: rows.length, csv: toCsv(["shelf", "item_number", "name", "brand", "size", "color", "status", "last_checked", "last_moved"],
      rows.map((r) => [r.location_code ?? "(no shelf yet)", r.item_code, r.display_name, r.brand, r.size, r.color, r.status, day(r.last_audited_at), day(r.last_moved)])) };
  }
  if (kind === "missing") {
    const rows = await tx`
      select v.item_code, v.display_name, v.brand, v.size, v.color, v.location_code, i.last_audited_at, v.updated_at,
             (select l.code from item_movements m join locations l on l.id = coalesce(m.to_location_id, m.from_location_id) where m.item_id = v.id order by m.moved_at desc, m.id desc limit 1) as last_shelf
      from v_items v join items i on i.id = v.id where v.status = 'missing' order by v.item_seq`;
    return { rows: rows.length, csv: toCsv(["item_number", "name", "brand", "size", "color", "last_known_shelf", "last_checked", "marked_missing"],
      rows.map((r) => [r.item_code, r.display_name, r.brand, r.size, r.color, r.location_code ?? r.last_shelf, day(r.last_audited_at), day(r.updated_at)])) };
  }
  if (kind === "movements") {
    const rows = await tx`
      select m.moved_at, v.item_code, v.display_name, f.code as from_code, t.code as to_code, m.reason,
             (select coalesce(nullif(p.display_name, ''), p.email) from profiles p where p.user_id = m.moved_by) as who
      from item_movements m join v_items v on v.id = m.item_id left join locations f on f.id = m.from_location_id left join locations t on t.id = m.to_location_id
      order by m.moved_at, m.id`;
    return { rows: rows.length, csv: toCsv(["when", "item_number", "name", "from_shelf", "to_shelf", "why", "moved_by"],
      rows.map((r) => [r.moved_at, r.item_code, r.display_name, r.from_code, r.to_code, r.reason, r.who])) };
  }
  throw new UserError("That export doesn't exist.");
}

// ---------- complete business data export ----------

export type Manifest = {
  app: "resale-studio"; format: 1; exported_at: string; exported_by: string | null;
  /** false when this account could not see everything, so the zip is not a full backup */
  complete: boolean;
  tables: { name: string; file: string; rows: number; columns: string[]; generated_columns: string[]; sees: "all" | "some" }[];
  skipped: { name: string; reason: string }[];
  sequences: { name: string; last_value: number | null; table: string | null; column: string | null }[];
  notes: string[];
};

/** How a database value is written so that Postgres COPY (and so restore.sql) reads back exactly the same value. */
function copyCell(v: unknown, type: string): string {
  if (v === null || v === undefined) return "";                    // empty, unquoted = NULL
  let s: string;
  if (type === "ARRAY" && Array.isArray(v)) s = `{${v.map((x) => (x === null ? "NULL" : `"${String(x instanceof Date ? x.toISOString() : x).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)).join(",")}}`;
  else if (v instanceof Date) s = type === "date" ? v.toISOString().slice(0, 10) : v.toISOString();
  else if (v instanceof Uint8Array) s = `\\x${Buffer.from(v).toString("hex")}`;
  else if (typeof v === "object") s = JSON.stringify(v);
  else s = String(v);
  if (s === "") return '""';                                       // quoted empty = empty text, not NULL
  return needsQuotes.test(s) ? quote(s) : s;
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

type TableInfo = { name: string; columns: { name: string; type: string; generated: boolean }[] };
/**
 * Tables that describe the database itself, not the business: the migration runner's record of applied files.
 * They are left out of the data download, because loading one database's record into another (restore.sql truncates
 * and reloads every table it holds) would make the runner believe the wrong migrations had run there.
 */
const ENVIRONMENT_TABLES = ["schema_migrations"];

async function listTables(tx: Tx): Promise<TableInfo[]> {
  const cols = await tx<{ table_name: string; column_name: string; data_type: string; is_generated: string }[]>`
    select c.table_name, c.column_name, c.data_type, c.is_generated
    from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.table_name <> all(${ENVIRONMENT_TABLES}::text[]) order by c.table_name, c.ordinal_position`;
  const out = new Map<string, TableInfo>();
  for (const c of cols) {
    if (!out.has(c.table_name)) out.set(c.table_name, { name: c.table_name, columns: [] });
    out.get(c.table_name)!.columns.push({ name: c.column_name, type: c.data_type, generated: c.is_generated === "ALWAYS" });
  }
  return [...out.values()];
}

/**
 * Can this person read this table? Asked of the database itself: each read policy on the table is evaluated for the current user.
 * "all" = a policy lets them read every row, "some" = only row-by-row rules apply (they see their share), "none" = no policy lets them in.
 */
async function visibility(tx: Tx): Promise<Map<string, "all" | "some" | "none">> {
  const tables = await tx<{ name: string; rls: boolean }[]>`select c.relname as name, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'`;
  const policies = await tx<{ tablename: string; qual: string | null }[]>`
    select tablename, qual from pg_policies where schemaname = 'public' and cmd in ('SELECT', 'ALL') and (roles && array['authenticated', 'public']::name[])`;
  const out = new Map<string, "all" | "some" | "none">();
  const cache = new Map<string, "true" | "false" | "row">();
  for (const t of tables) {
    if (!t.rls) { out.set(t.name, "all"); continue; }
    let best: "all" | "some" | "none" = "none";
    for (const p of policies.filter((x) => x.tablename === t.name)) {
      const qual = p.qual ?? "true";
      if (!cache.has(qual)) {
        try {
          const ok = (await tx.savepoint((sp) => sp.unsafe(`select coalesce((${qual})::boolean, false) as ok`))) as unknown as { ok: boolean }[];
          cache.set(qual, ok[0].ok ? "true" : "false");
        } catch { cache.set(qual, "row"); } // the rule mentions the row's own columns, so it can't be answered without a row
      }
      let r: string = cache.get(qual)!;
      if (r === "row") {
        // Ask again against an empty (all-null) row: if the rule still says yes, it doesn't depend on the row for this person.
        try {
          const ok = (await tx.savepoint((sp) => sp.unsafe(`select coalesce((${qual})::boolean, false) as ok from (select (null::public.${ident(t.name)}).*) as ${ident(t.name)}`))) as unknown as { ok: boolean }[];
          if (ok[0].ok) r = "true";
        } catch { /* stays row-dependent */ }
      }
      if (r === "true") { best = "all"; break; }
      if (r === "row") best = "some";
    }
    out.set(t.name, best);
  }
  return out;
}

/**
 * Write the whole business as a zip: one CSV per table, a manifest with row counts, and a restore script.
 * Schema-driven: tables are discovered from the database, so tables added later are included without changing this code.
 * Bytes are handed to `sink` as they are produced, so the zip never sits in memory whole.
 */
export async function completeExport(tx: Tx, sink: (chunk: Uint8Array) => void, a: { userId?: string | null; drain?: () => Promise<void>; everything?: boolean } = {}): Promise<Manifest> {
  const zip = new Zip((err, chunk) => { if (err) throw err; sink(chunk); });
  const tables = await listTables(tx);
  // `everything` is for the owner's download, which the route runs on the server's privileged connection: some tables
  // hold rows that belong to one person each (their own phone's notification settings, their own work sessions), which
  // even the owner's sign-in does not read, so an owner download made under row level security could never be complete.
  const sees = a.everything ? new Map(tables.map((t) => [t.name, "all" as const])) : await visibility(tx);
  const manifest: Manifest = { app: "resale-studio", format: 1, exported_at: new Date().toISOString(), exported_by: a.userId ?? null, complete: true, tables: [], skipped: [], sequences: [], notes: [] };
  for (const t of tables) {
    const v = sees.get(t.name) ?? "none";
    if (v === "none") { manifest.skipped.push({ name: t.name, reason: "This account isn't allowed to see this table." }); continue; }
    const file = new ZipDeflate(`${t.name}.csv`, { level: 6 });
    zip.add(file);
    file.push(strToU8(t.columns.map((c) => copyCell(c.name, "text")).join(",") + "\n"));
    let rows = 0;
    for await (const batch of tx<Record<string, unknown>[]>`select * from ${tx(t.name)}`.cursor(500)) {
      let text = "";
      for (const r of batch) text += t.columns.map((c) => copyCell(r[c.name], c.type)).join(",") + "\n";
      rows += batch.length;
      file.push(strToU8(text));
      if (a.drain) await a.drain();
    }
    file.push(new Uint8Array(0), true);
    manifest.tables.push({ name: t.name, file: `${t.name}.csv`, rows, columns: t.columns.map((c) => c.name), generated_columns: t.columns.filter((c) => c.generated).map((c) => c.name), sees: v });
  }
  manifest.sequences = (await tx<{ name: string; last_value: number | null; table: string | null; column: string | null }[]>`
    select s.sequencename as name, s.last_value, dt.relname as table, da.attname as column
    from pg_sequences s
    join pg_class sc on sc.relname = s.sequencename and sc.relnamespace = 'public'::regnamespace
    left join pg_depend d on d.objid = sc.oid and d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
    left join pg_class dt on dt.oid = d.refobjid
    left join pg_attribute da on da.attrelid = d.refobjid and da.attnum = d.refobjsubid
    where s.schemaname = 'public' order by 1`).map((s) => ({ ...s, last_value: s.last_value === null ? null : Number(s.last_value) }));
  manifest.complete = manifest.skipped.length === 0 && manifest.tables.every((t) => t.sees === "all");
  manifest.notes = [
    "Amounts are whole cents. An empty cell means not known; a 0 means zero.",
    "Photos and receipt files are not in this zip. Download them from the photo backup on the same page.",
    "Sign-in accounts (passwords) are kept by the sign-in system and are not in this zip.",
    ...(manifest.complete ? [] : ["This export was made by an account that can't see everything, so it is NOT a full backup. Ask the owner to make one."]),
  ];
  const add = (name: string, text: string) => { const f = new ZipDeflate(name, { level: 6 }); zip.add(f); f.push(strToU8(text), true); };
  add("restore.sql", restoreSql(manifest));
  add("manifest.json", JSON.stringify(manifest, null, 2));
  zip.end();
  return manifest;
}

/** The psql script that loads a complete export into a new, empty database that already has the app's migrations applied. */
export function restoreSql(m: Manifest): string {
  const out: string[] = [
    "-- Resale Studio restore script. Made by the complete data export.",
    `-- Exported ${m.exported_at}. ${m.complete ? "Full export." : "WARNING: partial export (the account that made it could not see everything). Do not use as a full restore."}`,
    "-- Use ONLY on a new, empty database that already has the app's migrations applied.",
    "-- Run from inside the unzipped folder:  psql \"<connection string>\" -f restore.sql",
    "\\set ON_ERROR_STOP on",
    "begin;",
    "do $$ begin",
    "  if exists (select 1 from public.items) or exists (select 1 from public.profiles) then",
    "    raise exception 'This database already has data in it. Restore only into a new, empty database.';",
    "  end if;",
    "end $$;",
    "-- load rows exactly as exported: no triggers (they would write a second audit trail) and no ordering worries",
    "set local session_replication_role = replica;",
    `truncate table ${m.tables.map((t) => `public.${ident(t.name)}`).join(", ")} cascade;`,
  ];
  for (const t of m.tables) {
    const all = t.columns.map(ident).join(", ");
    if (!t.generated_columns.length) { out.push(`\\copy public.${ident(t.name)} (${all}) from '${t.file}' with (format csv, header true)`); continue; }
    // The file also holds columns the database works out itself (such as the printed item number). Load the file as it is
    // into a scratch table, then copy across only the stored columns.
    const cols = t.columns.filter((c) => !t.generated_columns.includes(c)).map(ident).join(", ");
    out.push(`create temp table _restore (like public.${ident(t.name)}) on commit drop;`,
      `\\copy _restore (${all}) from '${t.file}' with (format csv, header true)`,
      `insert into public.${ident(t.name)} (${cols}) overriding system value select ${cols} from _restore;`,
      "drop table _restore;");
  }
  out.push("-- counters continue from where they were, so item numbers are never reused");
  for (const s of m.sequences) {
    const fromData = s.table && s.column && m.tables.some((t) => t.name === s.table) ? `(select coalesce(max(${ident(s.column)}), 0) from public.${ident(s.table)})` : null;
    if (s.last_value === null && !fromData) { out.push(`-- ${s.name}: value not visible to the exporting account; check it by hand`); continue; }
    const value = [s.last_value !== null ? String(s.last_value) : null, fromData].filter(Boolean).join(", ");
    out.push(`select setval('public.${ident(s.name)}', greatest(${value}, 1)::bigint, true);`);
  }
  out.push("commit;", "");
  return out.join("\n");
}

// ---------- photo backup ----------

export type PhotoScope = "items" | "products";
export type PhotoChunk = { scope: PhotoScope; from: number; to: number; things: number; photos: number; bytes: number; sizeEstimated: boolean };
const GUESS_BYTES = 3_000_000; // used only when a photo's size was never recorded

/**
 * Split the photo library into downloads small enough for one request each, by item number range.
 * One zip of everything would run out of time or memory on the hosting service once the library grows.
 */
export async function photoChunks(tx: Tx, a: { maxBytes?: number; maxPhotos?: number } = {}): Promise<PhotoChunk[]> {
  const maxBytes = a.maxBytes ?? 150_000_000, maxPhotos = a.maxPhotos ?? 250;
  const out: PhotoChunk[] = [];
  for (const scope of ["items", "products"] as PhotoScope[]) {
    const rows = scope === "items"
      ? await tx<{ seq: number; n: number; bytes: number; unknown: number }[]>`
          select i.item_seq as seq, count(*)::int as n, coalesce(sum(p.bytes), 0)::bigint as bytes, count(*) filter (where p.bytes is null)::int as unknown
          from photos p join items i on i.id = p.item_id where p.is_original group by i.item_seq order by i.item_seq`
      : await tx<{ seq: number; n: number; bytes: number; unknown: number }[]>`
          select pr.product_seq as seq, count(*)::int as n, coalesce(sum(p.bytes), 0)::bigint as bytes, count(*) filter (where p.bytes is null)::int as unknown
          from photos p join products pr on pr.id = p.product_id where p.is_original and p.item_id is null group by pr.product_seq order by pr.product_seq`;
    let cur: PhotoChunk | null = null;
    for (const r of rows) {
      const bytes = Number(r.bytes) + r.unknown * GUESS_BYTES;
      if (cur && (cur.bytes + bytes > maxBytes || cur.photos + r.n > maxPhotos)) { out.push(cur); cur = null; }
      cur ??= { scope, from: Number(r.seq), to: Number(r.seq), things: 0, photos: 0, bytes: 0, sizeEstimated: false };
      cur.to = Number(r.seq); cur.things++; cur.photos += r.n; cur.bytes += bytes; cur.sizeEstimated ||= r.unknown > 0;
    }
    if (cur) out.push(cur);
  }
  return out;
}

export type PhotoFile = { code: string; shot: string; path: string; file: string };
/** The photos in one chunk, with the name each will have inside the zip. */
export async function photoList(tx: Tx, a: { scope: PhotoScope; from: number; to: number }): Promise<PhotoFile[]> {
  if (!(a.from >= 1) || !(a.to >= a.from)) throw new UserError("That range isn't valid.");
  const rows = a.scope === "items"
    ? await tx<{ code: string; shot: string; path: string }[]>`
        select i.item_code as code, p.shot_type as shot, p.storage_path as path from photos p join items i on i.id = p.item_id
        where p.is_original and i.item_seq between ${a.from} and ${a.to} order by i.item_seq, p.sort, p.created_at, p.id`
    : await tx<{ code: string; shot: string; path: string }[]>`
        select pr.product_code as code, p.shot_type as shot, p.storage_path as path from photos p join products pr on pr.id = p.product_id
        where p.is_original and p.item_id is null and pr.product_seq between ${a.from} and ${a.to} order by pr.product_seq, p.sort, p.created_at, p.id`;
  const n = new Map<string, number>();
  return rows.map((r) => {
    const i = (n.get(r.code) ?? 0) + 1; n.set(r.code, i);
    const ext = (r.path.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? "jpg").toLowerCase();
    return { ...r, file: `${r.code}/${String(i).padStart(2, "0")}-${r.shot.replace(/[^a-z0-9_-]+/gi, "_")}.${ext}` };
  });
}

/**
 * Zip one chunk of original photos, untouched, with a photos.csv index. Photos are read one at a time and passed through
 * without recompressing, so memory use stays around the size of a single photo. A file that can't be read is noted in the
 * index rather than stopping the backup.
 */
export async function photoZip(files: PhotoFile[], read: (path: string) => Promise<Uint8Array>, sink: (chunk: Uint8Array) => void, drain?: () => Promise<void>): Promise<{ written: number; missing: number }> {
  const zip = new Zip((err, chunk) => { if (err) throw err; sink(chunk); });
  const index: Cell[][] = [];
  let written = 0, missing = 0;
  for (const f of files) {
    try {
      const data = await read(f.path);
      const entry = new ZipPassThrough(f.file);
      zip.add(entry);
      entry.push(data, true);
      index.push([f.code, f.shot, f.file, ""]); written++;
    } catch {
      index.push([f.code, f.shot, "", "This file could not be read from storage."]); missing++;
    }
    if (drain) await drain();
  }
  const idx = new ZipDeflate("photos.csv", { level: 6 });
  zip.add(idx);
  idx.push(strToU8(toCsv(["item_number", "shot", "file", "problem"], index)), true);
  zip.end();
  return { written, missing };
}
