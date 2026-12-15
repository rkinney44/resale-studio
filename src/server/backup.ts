// Full backups: the database AND every stored file, in parts small enough to download, with checksums for everything,
// plus the check that proves a restored copy matches. No Next.js imports here: the command-line tools in tools/backup
// and the tests call these directly.
//
// A backup run is: part 0 (the database: every table in "public" as one JSON line per row, the sign-in id to email map,
// the list of stored files, the orphan report, association checks and the report figures at that moment), then one or
// more file parts (photos, receipts, invoices, shipping labels: every stored object), then the finished files manifest.
//
// These functions read with the server's privileged connection, after the caller has checked that the request comes
// from the owner or carries the backup token. A backup must be complete, so it must not depend on what row level
// security happens to show one account.
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { Zip, ZipDeflate, ZipPassThrough, strToU8 } from "fflate";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Tx } from "@/lib/db";
import { setTz } from "@/lib/time";
import { UserError } from "@/server/core";
import { summary, tzDayStart, tzToday, type Summary } from "@/server/reports";
import { bufferSource, fileSource, openZip } from "../../tools/backup/lib/zip.mjs";

export type DbRunner = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
export const sha256Hex = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

// =====================================================================================================================
// Stored files: one small interface over the local folder (development) and the Supabase bucket (production).
// Listing is what makes an orphan report possible.
// =====================================================================================================================

export type StoredFile = { path: string; bytes: number | null };
export type BackupStore = {
  kind: "local" | "supabase";
  describe: string;
  /** every file under the prefix, however deep */
  list(prefix?: string): Promise<StoredFile[]>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array, mime?: string): Promise<void>;
  remove(paths: string[]): Promise<void>;
};

function safeKey(p: string) {
  const clean = path.posix.normalize(p);
  if (!clean || clean.startsWith("/") || clean.startsWith("..") || clean.includes("/../") || clean.includes("\0")) throw new Error(`bad storage path: ${p}`);
  return clean;
}

export function localStore(dir: string): BackupStore {
  const root = path.resolve(dir);
  async function walk(rel: string, out: StoredFile[]) {
    let names: import("fs").Dirent[];
    try { names = await fs.readdir(path.join(root, rel), { withFileTypes: true }); } catch (e) { if ((e as { code?: string }).code === "ENOENT") return; throw e; }
    for (const d of names.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const child = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) await walk(child, out);
      else if (d.isFile()) out.push({ path: child, bytes: (await fs.stat(path.join(root, child))).size });
    }
  }
  return {
    kind: "local", describe: `folder ${root}`,
    async list(prefix = "") { const out: StoredFile[] = []; await walk(prefix.replace(/\/+$/, ""), out); return out; },
    async read(p) { return fs.readFile(path.join(root, safeKey(p))); },
    async write(p, data) { const full = path.join(root, safeKey(p)); await fs.mkdir(path.dirname(full), { recursive: true }); await fs.writeFile(full, data); },
    async remove(paths) { for (const p of paths) await fs.rm(path.join(root, safeKey(p)), { force: true }); },
  };
}

/**
 * The private Supabase bucket, through the Storage API with the server's secret key.
 * Listing uses `list(folder, { limit, offset })`, which returns one folder level at a time: folders come back with a
 * null id and are walked in turn. Built from the supabase-js documentation; never run against a real project here.
 */
export function supabaseStore(url: string, secretKey: string, bucket: string, client?: SupabaseClient): BackupStore {
  const admin = client ?? createClient(url, secretKey, { auth: { persistSession: false } });
  const b = () => admin.storage.from(bucket);
  async function walk(folder: string, out: StoredFile[]) {
    const PAGE = 1000;
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await b().list(folder, { limit: PAGE, offset, sortBy: { column: "name", order: "asc" } });
      if (error) throw new Error(`could not list stored files in "${folder || "/"}": ${error.message}`);
      for (const o of data ?? []) {
        const child = folder ? `${folder}/${o.name}` : o.name;
        if (o.id === null || o.id === undefined) await walk(child, out);           // a folder
        else out.push({ path: child, bytes: typeof o.metadata?.size === "number" ? o.metadata.size : null });
      }
      if (!data || data.length < PAGE) break;
    }
  }
  return {
    kind: "supabase", describe: `Supabase bucket "${bucket}" at ${url}`,
    async list(prefix = "") { const out: StoredFile[] = []; await walk(prefix.replace(/\/+$/, ""), out); return out.sort((x, y) => (x.path < y.path ? -1 : 1)); },
    async read(p) {
      const { data, error } = await b().download(safeKey(p));
      if (error || !data) throw new Error(`download failed: ${error?.message ?? "no data"}`);
      return new Uint8Array(await data.arrayBuffer());
    },
    async write(p, data, mime) {
      const { error } = await b().upload(safeKey(p), data, { contentType: mime ?? "application/octet-stream", upsert: true });
      if (error) throw new Error(`upload failed for ${p}: ${error.message}`);
    },
    async remove(paths) {
      for (let i = 0; i < paths.length; i += 100) {
        const { error } = await b().remove(paths.slice(i, i + 100).map(safeKey));
        if (error) throw new Error(`delete failed: ${error.message}`);
      }
    },
  };
}

// The app's own storage (for the routes and the Import & Export screen) is appStore() in src/server/app-store.ts, built
// on src/lib/storage.ts. localStore and supabaseStore above are for the command-line tools, which run outside Next.js.

const MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic", heif: "image/heif", pdf: "application/pdf", csv: "text/csv", txt: "text/plain", zpl: "text/plain" };
export function mimeFor(p: string, known?: string | null): string { return known || MIME[(p.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? "").toLowerCase()] || "application/octet-stream"; }

// =====================================================================================================================
// What the database says about stored files
// =====================================================================================================================

export type FileRef = { table: string; id: string | null; column: string; derived?: boolean };
export type FileEntry = { path: string; bytes: number | null; sha256?: string | null; part?: number; refs: FileRef[]; orphan?: boolean; mime?: string | null; missing?: boolean };
export type OrphanReport = {
  /** stored files that no row points to (they are still included in the backup) */
  files_without_rows: { path: string; bytes: number | null }[];
  /** rows that point to a file that is not in storage */
  rows_without_files: { table: string; id: string | null; column: string; path: string }[];
  /** short-lived upload and system-check files, left out of the backup on purpose */
  temporary: number;
};

/** Short-lived files the app writes while an upload is in flight. Never part of a backup, never counted as orphans. */
const TEMPORARY = /^(uploads\/tmp\/|tmp\/)/;

type TableInfo = { name: string; columns: { name: string; type: string; generated: boolean }[]; pk: { name: string; type: string }[] };

async function listTables(tx: Tx): Promise<TableInfo[]> {
  const cols = await tx<{ table_name: string; column_name: string; data_type: string; is_generated: string }[]>`
    select c.table_name, c.column_name, c.data_type, c.is_generated
    from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE' order by c.table_name, c.ordinal_position`;
  const pks = await tx<{ table_name: string; column_name: string; data_type: string }[]>`
    select c.relname as table_name, a.attname as column_name, format_type(a.atttypid, null) as data_type
    from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
    join lateral unnest(i.indkey) with ordinality as k(attnum, ord) on true
    join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
    where i.indisprimary and n.nspname = 'public' order by c.relname, k.ord`;
  const out = new Map<string, TableInfo>();
  for (const c of cols) {
    if (!out.has(c.table_name)) out.set(c.table_name, { name: c.table_name, columns: [], pk: [] });
    out.get(c.table_name)!.columns.push({ name: c.column_name, type: c.data_type, generated: c.is_generated === "ALWAYS" });
  }
  for (const p of pks) out.get(p.table_name)?.pk.push({ name: p.column_name, type: p.data_type });
  return [...out.values()];
}

/** Columns that hold a stored file's path: any text column called storage_path, path or ending in _path. The backup's own bookkeeping is skipped. */
function fileColumns(tables: TableInfo[]): { table: TableInfo; column: string }[] {
  const out: { table: TableInfo; column: string }[] = [];
  for (const t of tables) {
    if (t.name.startsWith("backup_")) continue;
    for (const c of t.columns) if (c.type === "text" && !c.generated && /(^|_)path$/.test(c.name)) out.push({ table: t, column: c.name });
  }
  return out;
}

/** Every stored file a row points to, straight from the database. */
export async function fileRefs(tx: Tx): Promise<{ path: string; ref: FileRef; mime: string | null }[]> {
  const tables = await listTables(tx);
  const out: { path: string; ref: FileRef; mime: string | null }[] = [];
  for (const { table, column } of fileColumns(tables)) {
    const idCol = table.pk.length === 1 ? table.pk[0].name : table.columns.some((c) => c.name === "id") ? "id" : null;
    const hasMime = table.columns.some((c) => c.name === "mime");
    const rows = await tx.unsafe(`select ${idCol ? `${ident(idCol)}::text` : "null"} as id, ${ident(column)} as path, ${hasMime ? "mime" : "null"} as mime from public.${ident(table.name)} where ${ident(column)} is not null and ${ident(column)} <> ''`) as unknown as { id: string | null; path: string; mime: string | null }[];
    for (const r of rows) out.push({ path: r.path, ref: { table: table.name, id: r.id, column }, mime: r.mime });
  }
  return out;
}

/** photos/ITM-000001/abc.jpg and photos/ITM-000001/abc.ai.jpg share the stem photos/ITM-000001/abc: the second is a copy made from the first. */
const stem = (p: string) => { const slash = p.lastIndexOf("/"); const dot = p.indexOf(".", slash + 1); return dot < 0 ? p : p.slice(0, dot); };

/**
 * Put the database's view of files next to what is really in storage. Every stored file lands in exactly one place:
 * referenced by a row, a copy made from a referenced file (the small AI copy, a display copy), temporary, or an orphan.
 * Orphans are still backed up: keeping a file nobody points to costs little, losing a photo is permanent.
 */
export async function inventoryFiles(tx: Tx, store: BackupStore): Promise<{ files: FileEntry[]; orphans: OrphanReport }> {
  const refs = await fileRefs(tx);
  const stored = await store.list("");
  const byPath = new Map<string, FileEntry>();
  const stems = new Map<string, FileRef>();
  for (const r of refs) { if (!stems.has(stem(r.path))) stems.set(stem(r.path), r.ref); }
  const inStorage = new Set<string>();
  const orphans: OrphanReport = { files_without_rows: [], rows_without_files: [], temporary: 0 };
  for (const f of stored) {
    if (TEMPORARY.test(f.path)) { orphans.temporary++; continue; }
    inStorage.add(f.path);
    byPath.set(f.path, { path: f.path, bytes: f.bytes, refs: [] });
  }
  for (const r of refs) {
    const e = byPath.get(r.path);
    if (!e) { orphans.rows_without_files.push({ ...r.ref, path: r.path }); continue; }
    e.refs.push(r.ref);
    if (r.mime && !e.mime) e.mime = r.mime;
  }
  for (const e of byPath.values()) {
    if (e.refs.length) continue;
    const parent = stems.get(stem(e.path));
    if (parent) e.refs.push({ ...parent, derived: true });
    else { e.orphan = true; orphans.files_without_rows.push({ path: e.path, bytes: e.bytes }); }
  }
  return { files: [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), orphans };
}

// =====================================================================================================================
// Planning a run
// =====================================================================================================================

export type PartInfo = { part: number; kind: "database" | "files"; file_count: number; bytes: number; served_at: Date | null; served_bytes: number | null; got_at: Date | null; missing: number };
export type RunInfo = {
  id: string; status: "started" | "complete" | "abandoned"; started_at: Date; finished_at: Date | null; via: string; started_by: string | null;
  parts: number; file_count: number; file_bytes: number; db_rows: number | null; db_bytes: number | null;
  manifest_sha256: string | null; files_manifest_sha256: string | null; problems: Record<string, unknown>; part_list: PartInfo[];
};

export const PART_MAX_BYTES = 100_000_000;
export const PART_MAX_FILES = 300;
const GUESS_BYTES = 3_000_000; // only for a file whose size storage would not say

/**
 * Start a backup run: look at every stored file, split them into parts, and record the plan. Nothing is downloaded yet.
 * Each part stays under ~100 MB or 300 files so one request can finish inside the host's time limit, and so the zip
 * never has to be held in memory (files are passed through one at a time).
 */
export async function startBackup(tx: Tx, store: BackupStore, a: { userId?: string | null; via?: "owner" | "token"; maxBytes?: number; maxFiles?: number } = {}): Promise<RunInfo> {
  // BACKUP_PART_MAX_BYTES / BACKUP_PART_MAX_FILES let the part size be lowered on the host without a code change, if parts ever time out there
  const envNum = (k: string) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? Math.floor(n) : null; };
  const maxBytes = a.maxBytes ?? envNum("BACKUP_PART_MAX_BYTES") ?? PART_MAX_BYTES, maxFiles = a.maxFiles ?? envNum("BACKUP_PART_MAX_FILES") ?? PART_MAX_FILES;
  await tx`update backup_runs set status = 'abandoned' where status = 'started' and started_at < now() - interval '2 days'`;
  const { files, orphans } = await inventoryFiles(tx, store);
  const parts: FileEntry[][] = [];
  let cur: FileEntry[] = [], curBytes = 0;
  for (const f of files) {
    const size = f.bytes ?? GUESS_BYTES;
    if (cur.length && (curBytes + size > maxBytes || cur.length >= maxFiles)) { parts.push(cur); cur = []; curBytes = 0; }
    cur.push(f); curBytes += size;
  }
  if (cur.length) parts.push(cur);
  const totalBytes = files.reduce((s, f) => s + (f.bytes ?? 0), 0);
  const run = (await tx`
    insert into backup_runs (started_by, via, parts, file_count, file_bytes, problems)
    values (${a.userId ?? null}, ${a.via ?? "owner"}, ${parts.length + 1}, ${files.length}, ${totalBytes},
            ${tx.json({ files_without_rows: orphans.files_without_rows.length, rows_without_files: orphans.rows_without_files.length, temporary: orphans.temporary, rows_without_files_list: orphans.rows_without_files.slice(0, 200) } as never)})
    returning id`)[0];
  await tx`insert into backup_run_parts (run_id, part, kind) values (${run.id}, 0, 'database')`;
  for (let i = 0; i < parts.length; i++) {
    const list = parts[i].map((f) => ({ path: f.path, bytes: f.bytes, refs: f.refs, ...(f.orphan ? { orphan: true } : {}), ...(f.mime ? { mime: f.mime } : {}) }));
    await tx`insert into backup_run_parts (run_id, part, kind, files, file_count, bytes) values (${run.id}, ${i + 1}, 'files', ${tx.json(list as never)}, ${list.length}, ${parts[i].reduce((s, f) => s + (f.bytes ?? GUESS_BYTES), 0)})`;
  }
  // the detailed file lists of old runs are no longer needed once newer runs exist; the run rows themselves are kept as history
  await tx`update backup_run_parts set files = '[]', result = null where run_id in (select id from backup_runs order by started_at desc offset 5) and (files <> '[]' or result is not null)`;
  return (await getRun(tx, run.id))!;
}

export async function getRun(tx: Tx, id: string): Promise<RunInfo | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const run = (await tx`select id, status, started_at, finished_at, via, started_by, parts, file_count, file_bytes, db_rows, db_bytes, manifest_sha256, files_manifest_sha256, problems from backup_runs where id = ${id}`)[0];
  if (!run) return null;
  const parts = await tx<PartInfo[]>`
    select part, kind, file_count, bytes, served_at, served_bytes, got_at,
           (select count(*)::int from jsonb_array_elements(coalesce(result, '[]'::jsonb)) r where (r ->> 'missing')::boolean) as missing
    from backup_run_parts where run_id = ${id} order by part`;
  return { ...(run as unknown as RunInfo), file_bytes: Number(run.file_bytes), db_rows: run.db_rows === null ? null : Number(run.db_rows), db_bytes: run.db_bytes === null ? null : Number(run.db_bytes), part_list: parts.map((p) => ({ ...p, bytes: Number(p.bytes), served_bytes: p.served_bytes === null ? null : Number(p.served_bytes) })) };
}

export async function listRuns(tx: Tx, limit = 10, offset = 0): Promise<RunInfo[]> {
  const ids = await tx<{ id: string }[]>`select id from backup_runs order by started_at desc limit ${limit} offset ${offset}`;
  const out: RunInfo[] = [];
  for (const r of ids) { const run = await getRun(tx, r.id); if (run) out.push(run); }
  return out;
}

export type BackupStatus = { lastCompleteAt: Date | null; daysAgo: number | null; nudge: boolean; message: string };
/**
 * For Home and Heads Up: "Last full backup: N days ago", with a gentle nudge once it is more than a week old.
 * Works for any signed-in team member (it reads one date through app.last_full_backup()); show the nudge to the owner.
 */
export async function backupStatus(tx: Tx, now: Date = new Date()): Promise<BackupStatus> {
  const last = ((await tx`select app.last_full_backup() as at`)[0]?.at ?? null) as Date | null;
  if (!last) return { lastCompleteAt: null, daysAgo: null, nudge: true, message: "No full backup yet. It takes a few minutes from Import & Export." };
  const daysAgo = Math.max(0, Math.floor((now.getTime() - new Date(last).getTime()) / 86_400_000));
  const when = daysAgo === 0 ? "today" : daysAgo === 1 ? "yesterday" : `${daysAgo} days ago`;
  return { lastCompleteAt: new Date(last), daysAgo, nudge: daysAgo > 7, message: daysAgo > 7 ? `Last full backup: ${when}. A fresh one would be a good idea when you have a few minutes.` : `Last full backup: ${when}.` };
}

// =====================================================================================================================
// The backup token (for the scheduled off-site pull)
// =====================================================================================================================

const TOKEN_KEY = "backup_token";
export type TokenInfo = { exists: boolean; created_at: string | null; hint: string | null };

/** Make a new token, replacing any earlier one. The token is returned once and only its SHA-256 is stored. */
export async function createBackupToken(tx: Tx, userId: string | null): Promise<{ token: string; info: TokenInfo }> {
  const token = `rsb_${randomBytes(32).toString("base64url")}`;
  const value = { sha256: sha256Hex(token), created_at: new Date().toISOString(), created_by: userId, hint: token.slice(-4) };
  await tx`insert into settings (key, value) values (${TOKEN_KEY}, ${tx.json(value as never)}) on conflict (key) do update set value = excluded.value, updated_at = now()`;
  return { token, info: { exists: true, created_at: value.created_at, hint: value.hint } };
}
export async function revokeBackupToken(tx: Tx): Promise<void> { await tx`delete from settings where key = ${TOKEN_KEY}`; }
export async function backupTokenInfo(tx: Tx): Promise<TokenInfo> {
  const v = (await tx`select value from settings where key = ${TOKEN_KEY}`)[0]?.value as { created_at?: string; hint?: string } | undefined;
  return { exists: !!v, created_at: v?.created_at ?? null, hint: v?.hint ?? null };
}
/** True only for the exact current token. Compared in constant time on the hashes. */
export async function checkBackupToken(tx: Tx, presented: string | null | undefined): Promise<boolean> {
  if (!presented || !/^rsb_[A-Za-z0-9_-]{40,}$/.test(presented)) return false;
  const v = (await tx`select value from settings where key = ${TOKEN_KEY}`)[0]?.value as { sha256?: string } | undefined;
  if (!v?.sha256 || !/^[0-9a-f]{64}$/.test(v.sha256)) return false;
  return timingSafeEqual(Buffer.from(sha256Hex(presented), "hex"), Buffer.from(v.sha256, "hex"));
}

// =====================================================================================================================
// Part 0: the database
// =====================================================================================================================

export type BackupManifest = {
  app: "resale-studio"; kind: "full-backup"; format: 2;
  run_id: string | null; created_at: string;
  tables: { name: string; file: string; rows: number; sha256: string; columns: string[]; generated_columns: string[]; primary_key: string[] }[];
  sequences: { name: string; last_value: number | null; is_called: boolean }[];
  auth_users: { file: string; count: number };
  files: { file: string; count: number; bytes: number; parts: number; sha256: string };
  orphans: { file: string; files_without_rows: number; rows_without_files: number; temporary: number };
  checks: { items: { file: string; rows: number; sha256: string }; sales: { file: string; rows: number; sha256: string } };
  /** what the reports said at backup time; a restored copy must say exactly the same */
  figures: { timezone: string; periods: { label: string; from: string; to: string; summary: Summary }[] };
  audit: { rows: number; oldest: string | null; newest: string | null };
  settings_sha256: string;
  notes: string[];
};

/** One line per item: what it is, where it is, which purchase it came from, what its cost status is, and its photos. */
const ITEMS_CHECK = `
  select to_jsonb(q)::text as j from (
    select i.item_code, i.status, i.condition, p.product_code, p.name as product, p.brand, v.size, v.color, l.code as location, pl.lot_code as purchase,
           c.cost_cents, c.cost_status, c.method as cost_method,
           (select coalesce(jsonb_agg(jsonb_build_array(ph.storage_path, ph.shot_type, ph.is_original, ph.sort) order by ph.storage_path), '[]'::jsonb) from photos ph where ph.item_id = i.id) as photos,
           (select coalesce(jsonb_agg(jsonb_build_array(ls.id, ls.status) order by ls.id), '[]'::jsonb) from listings ls where ls.item_id = i.id) as listings,
           (select coalesce(jsonb_agg(li.listing_id order by li.listing_id), '[]'::jsonb) from listing_items li where li.item_id = i.id) as shared_listings
    from items i
    left join products p on p.id = i.product_id left join variants v on v.id = i.variant_id
    left join locations l on l.id = i.location_id left join purchase_lots pl on pl.id = i.lot_id
    left join item_costs c on c.item_id = i.id
    order by i.item_seq) q`;

/** One line per sale: its item, its order (and the order's shipping label file), its refunds, and its profit exactly as v_sale_profit computes it. */
const SALES_CHECK = `
  select to_jsonb(q)::text as j from (
    select s.id as sale_id, i.item_code, s.status, o.id as order_id, o.external_order_id, o.status as order_status, d.storage_path as label_file,
           (select coalesce(jsonb_agg(jsonb_build_array(r.id, r.amount_cents, r.fee_refund_cents, r.return_shipping_cents, r.item_returned, r.restocked) order by r.id), '[]'::jsonb) from refunds r where r.sale_id = s.id) as refunds,
           (select to_jsonb(vp) from v_sale_profit vp where vp.sale_id = s.id) as profit
    from sales s join items i on i.id = s.item_id
    left join orders o on o.id = s.order_id left join documents d on d.id = o.label_document_id
    order by s.id) q`;

const orderBy = (t: { pk: { name: string; type: string }[] }) =>
  t.pk.length ? t.pk.map((c) => `${ident(c.name)}${/^(text|character|name|citext)/.test(c.type) ? ' collate "C"' : ""}`).join(", ") : `to_jsonb(t)::text collate "C"`;

/**
 * Stream a table as one JSON line per row, written by Postgres itself (to_jsonb), in primary key order.
 * The same rows always produce the same bytes, on any server, which is what makes a per-table checksum meaningful.
 */
async function* tableLines(tx: Tx, t: TableInfo): AsyncGenerator<string[]> {
  const q = tx.unsafe(`select to_jsonb(t)::text as j from public.${ident(t.name)} t order by ${orderBy(t)}`) as unknown as { cursor: (n: number) => AsyncIterable<{ j: string }[]> };
  for await (const batch of q.cursor(500)) yield batch.map((r) => r.j);
}
async function* queryLines(tx: Tx, sqlText: string): AsyncGenerator<string[]> {
  const q = tx.unsafe(sqlText) as unknown as { cursor: (n: number) => AsyncIterable<{ j: string }[]> };
  for await (const batch of q.cursor(500)) yield batch.map((r) => r.j);
}

async function sequenceValues(tx: Tx) {
  return (await tx<{ name: string; last_value: number | null }[]>`select sequencename as name, last_value from pg_sequences where schemaname = 'public' order by 1`)
    .map((s) => ({ name: s.name, last_value: s.last_value === null ? null : Number(s.last_value), is_called: s.last_value !== null }));
}

/** The report periods recorded with every backup: all time, and each of the last three calendar months in the business time zone. */
export function figurePeriods(now: Date = new Date()): { label: string; from: string; to: string }[] {
  const { y, m } = tzToday(now);
  const out = [{ label: "all time", from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" }];
  for (let k = 0; k < 3; k++) {
    const from = tzDayStart(y, m - k, 1), to = tzDayStart(y, m - k + 1, 1);
    out.push({ label: `${new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(Date.UTC(y, m - k, 15)))}`, from: from.toISOString(), to: to.toISOString() });
  }
  return out;
}

async function auditEnds(tx: Tx) {
  const n = (await tx`select count(*)::int as n from audit_log`)[0].n as number;
  const ends = await tx.unsafe(`select (select to_jsonb(a)::text from audit_log a order by id asc limit 1) as oldest, (select to_jsonb(a)::text from audit_log a order by id desc limit 1) as newest`) as unknown as { oldest: string | null; newest: string | null }[];
  return { rows: n, oldest: ends[0].oldest, newest: ends[0].newest };
}
async function settingsLines(tx: Tx): Promise<string[]> {
  return (await tx.unsafe(`select to_jsonb(s)::text as j from settings s order by key collate "C"`) as unknown as { j: string }[]).map((r) => r.j);
}

/** Put the session in a known state so the same data always serializes the same way, and so the snapshot is one moment in time. */
export async function snapshotSession(tx: Tx): Promise<void> {
  await tx`set transaction isolation level repeatable read`;
  await tx`set local time zone 'UTC'`;
}

/**
 * Write part 0 of a backup as a zip, handing bytes to `sink` as they are produced.
 * `tx` must be a fresh privileged transaction; this makes it a single consistent snapshot (repeatable read).
 */
export async function databasePart(tx: Tx, store: BackupStore, sink: (chunk: Uint8Array) => void, a: { runId?: string | null; drain?: () => Promise<void>; now?: Date } = {}): Promise<BackupManifest> {
  await snapshotSession(tx);
  let sent = 0;
  const zip = new Zip((err, chunk) => { if (err) throw err; sent += chunk.length; sink(chunk); });
  const addText = (name: string, text: string) => { const f = new ZipDeflate(name, { level: 6 }); zip.add(f); f.push(strToU8(text), true); return { sha256: sha256Hex(text), bytes: Buffer.byteLength(text) }; };
  const addLines = async (name: string, source: AsyncGenerator<string[]>) => {
    const f = new ZipDeflate(name, { level: 6 }); zip.add(f);
    const hash = createHash("sha256"); let rows = 0;
    for await (const batch of source) {
      if (!batch.length) continue;
      const text = batch.join("\n") + "\n";
      hash.update(text); rows += batch.length;
      f.push(strToU8(text));
      if (a.drain) await a.drain();
    }
    f.push(new Uint8Array(0), true);
    return { rows, sha256: hash.digest("hex") };
  };

  const zone = ((await tx`select app.tz() as tz`)[0]?.tz as string) ?? "America/Chicago";
  setTz(zone);
  const tables = await listTables(tx);
  const manifest: BackupManifest = {
    app: "resale-studio", kind: "full-backup", format: 2, run_id: a.runId ?? null, created_at: (a.now ?? new Date()).toISOString(),
    tables: [], sequences: [], auth_users: { file: "auth_users.json", count: 0 }, files: { file: "files.ndjson", count: 0, bytes: 0, parts: 0, sha256: "" },
    orphans: { file: "orphans.json", files_without_rows: 0, rows_without_files: 0, temporary: 0 },
    checks: { items: { file: "checks/items.ndjson", rows: 0, sha256: "" }, sales: { file: "checks/sales.ndjson", rows: 0, sha256: "" } },
    figures: { timezone: zone, periods: [] }, audit: { rows: 0, oldest: null, newest: null }, settings_sha256: "", notes: [],
  };
  for (const t of tables) {
    const r = await addLines(`db/${t.name}.ndjson`, tableLines(tx, t));
    manifest.tables.push({ name: t.name, file: `db/${t.name}.ndjson`, rows: r.rows, sha256: r.sha256, columns: t.columns.map((c) => c.name), generated_columns: t.columns.filter((c) => c.generated).map((c) => c.name), primary_key: t.pk.map((c) => c.name) });
  }
  manifest.sequences = await sequenceValues(tx);

  // who can sign in: ids and emails only. Passwords stay with the sign-in system and are never read.
  const users = await tx<{ id: string; email: string | null; role: string; active: boolean }[]>`
    select p.user_id as id, coalesce(u.email, p.email) as email, p.role, p.active from profiles p left join auth.users u on u.id = p.user_id order by p.user_id`;
  addText("auth_users.json", JSON.stringify(users, null, 1));
  manifest.auth_users.count = users.length;

  // stored files: the plan recorded when the run started, or a fresh look when there is no run (tests, ad hoc use)
  let files: FileEntry[];
  const inv = await inventoryFiles(tx, store);
  const orphans: OrphanReport = inv.orphans;
  if (a.runId) {
    const parts = await tx<{ part: number; files: FileEntry[] }[]>`select part, files from backup_run_parts where run_id = ${a.runId} and kind = 'files' order by part`;
    files = parts.flatMap((p) => p.files.map((f) => ({ ...f, part: p.part })));
    manifest.files.parts = parts.length;
  } else files = inv.files;
  const known = new Map((await tx<{ path: string; sha256: string }[]>`select path, sha256 from backup_files`).map((k) => [k.path, k.sha256]));
  const fileText = files.map((f) => JSON.stringify({ path: f.path, bytes: f.bytes, sha256: known.get(f.path) ?? null, part: f.part ?? null, refs: f.refs, ...(f.orphan ? { orphan: true } : {}), ...(f.mime ? { mime: f.mime } : {}) })).join("\n") + (files.length ? "\n" : "");
  manifest.files = { ...manifest.files, count: files.length, bytes: files.reduce((s, f) => s + (f.bytes ?? 0), 0), sha256: addText("files.ndjson", fileText).sha256 };
  addText("orphans.json", JSON.stringify(orphans, null, 1));
  manifest.orphans = { file: "orphans.json", files_without_rows: orphans.files_without_rows.length, rows_without_files: orphans.rows_without_files.length, temporary: orphans.temporary };

  manifest.checks.items = { file: "checks/items.ndjson", ...(await addLines("checks/items.ndjson", queryLines(tx, ITEMS_CHECK))) };
  manifest.checks.sales = { file: "checks/sales.ndjson", ...(await addLines("checks/sales.ndjson", queryLines(tx, SALES_CHECK))) };
  for (const p of figurePeriods(a.now)) manifest.figures.periods.push({ ...p, summary: await summary(tx, p) });
  manifest.audit = await auditEnds(tx);
  manifest.settings_sha256 = sha256Hex((await settingsLines(tx)).join("\n"));
  manifest.notes = [
    "Amounts are whole cents. null means not known; 0 means zero.",
    "db/<table>.ndjson holds one JSON object per row, exactly as Postgres writes it with to_jsonb, in primary key order, with times in UTC.",
    "Stored files (photos, receipts, invoices, shipping labels) are in the file parts of this backup run. files.ndjson lists every one with the row that points to it.",
    "Sign-in passwords are not in a backup. auth_users.json holds ids and emails so sign-ins can be re-created and people sent a password reset.",
    ...(orphans.rows_without_files.length ? [`${orphans.rows_without_files.length} row(s) point to a file that is not in storage. See orphans.json.`] : []),
  ];
  const text = JSON.stringify(manifest, null, 1);
  addText("manifest.json", text);
  zip.end();
  if (a.runId) {
    const rows = manifest.tables.reduce((s, t) => s + t.rows, 0);
    await tx`update backup_runs set manifest_sha256 = ${sha256Hex(text)}, db_rows = ${rows}, db_bytes = ${sent} where id = ${a.runId}`;
    await tx`update backup_run_parts set served_at = now(), served_bytes = ${sent}, bytes = ${sent} where run_id = ${a.runId} and part = 0`;
  }
  return manifest;
}

// =====================================================================================================================
// File parts
// =====================================================================================================================

export type PartResult = { path: string; bytes: number; sha256: string; changed_from?: string } | { path: string; missing: true; error: string };

/** The files in one part of a run, as planned when the run started. */
export async function partFiles(tx: Tx, runId: string, part: number): Promise<FileEntry[] | null> {
  const row = (await tx`select files, kind from backup_run_parts where run_id = ${runId} and part = ${part}`)[0];
  if (!row || row.kind !== "files") return null;
  return row.files as FileEntry[];
}

/**
 * Zip one part of the stored files. Files are read one at a time and passed through without recompressing, so memory
 * use stays around the size of the largest single file. Each file's SHA-256 is computed on the way through and written
 * to part.json at the end of the zip. A file that cannot be read is listed there as missing; the rest still go out.
 */
export async function filesPartZip(files: FileEntry[], store: BackupStore, sink: (chunk: Uint8Array) => void, drain?: () => Promise<void>): Promise<{ results: PartResult[]; sent: number }> {
  let sent = 0;
  const zip = new Zip((err, chunk) => { if (err) throw err; sent += chunk.length; sink(chunk); });
  const results: PartResult[] = [];
  for (const f of files) {
    try {
      const data = await store.read(f.path);
      const entry = new ZipPassThrough(`files/${f.path}`);
      zip.add(entry);
      entry.push(data, true);
      results.push({ path: f.path, bytes: data.byteLength, sha256: sha256Hex(data) });
    } catch (e) {
      results.push({ path: f.path, missing: true, error: e instanceof Error ? e.message.slice(0, 200) : "could not be read" });
    }
    if (drain) await drain();
  }
  const idx = new ZipDeflate("part.json", { level: 6 });
  zip.add(idx);
  idx.push(strToU8(JSON.stringify(results, null, 1)), true);
  zip.end();
  return { results, sent };
}

/** After a part has been sent in full: remember each file's checksum, and notice any file whose bytes changed since an earlier backup. */
export async function recordPartServed(tx: Tx, runId: string, part: number, results: PartResult[], sent: number): Promise<{ changed: string[] }> {
  const ok = results.filter((r): r is Extract<PartResult, { sha256: string }> => "sha256" in r);
  const changed: string[] = [];
  if (ok.length) {
    const before = new Map((await tx<{ path: string; sha256: string }[]>`select path, sha256 from backup_files where path = any(${ok.map((r) => r.path)}::text[])`).map((k) => [k.path, k.sha256]));
    for (const r of ok) { const was = before.get(r.path); if (was && was !== r.sha256) { r.changed_from = was; changed.push(r.path); } }
    await tx`
      insert into backup_files (path, bytes, sha256, first_run)
      select p, b, s, ${runId}::uuid from unnest(${ok.map((r) => r.path)}::text[], ${ok.map((r) => r.bytes)}::bigint[], ${ok.map((r) => r.sha256)}::text[]) as t(p, b, s)
      on conflict (path) do update set bytes = excluded.bytes, sha256 = excluded.sha256, checked_at = now()`;
  }
  await tx`update backup_run_parts set served_at = now(), served_bytes = ${sent}, result = ${tx.json(results as never)} where run_id = ${runId} and part = ${part}`;
  return { changed };
}

/**
 * The finished list of every file in a run with its checksum, as one JSON line each. Available once every part has
 * been sent in full; asking for it is what marks the run complete.
 */
export async function finishBackup(tx: Tx, runId: string): Promise<{ text: string; sha256: string; run: RunInfo }> {
  const run = (await tx`select id, status from backup_runs where id = ${runId} for update`)[0];
  if (!run) throw new UserError("That backup wasn't found.");
  const parts = await tx<{ part: number; kind: string; files: FileEntry[]; result: PartResult[] | null; served_at: Date | null }[]>`select part, kind, files, result, served_at from backup_run_parts where run_id = ${runId} order by part`;
  const waiting = parts.filter((p) => !p.served_at).map((p) => p.part);
  if (waiting.length) throw new UserError(`This backup isn't finished: ${waiting.length === 1 ? "part" : "parts"} ${waiting.map((p) => p + 1).join(", ")} still ${waiting.length === 1 ? "needs" : "need"} to be downloaded.`);
  const lines: string[] = [];
  let missing = 0, changed = 0, bytes = 0;
  for (const p of parts) {
    if (p.kind !== "files") continue;
    if (!p.files.length && p.result === null) throw new UserError("This backup is too old to finish. Start a new one.");
    const got = new Map((p.result ?? []).map((r) => [r.path, r]));
    for (const f of p.files) {
      const r = got.get(f.path);
      const base = { path: f.path, part: p.part, refs: f.refs, ...(f.orphan ? { orphan: true } : {}), ...(f.mime ? { mime: f.mime } : {}) };
      if (!r || "missing" in r) { missing++; lines.push(JSON.stringify({ ...base, bytes: f.bytes, sha256: null, missing: true })); }
      else { if (r.changed_from) changed++; bytes += r.bytes; lines.push(JSON.stringify({ ...base, bytes: r.bytes, sha256: r.sha256, ...(r.changed_from ? { changed_from: r.changed_from } : {}) })); }
    }
  }
  const text = lines.join("\n") + (lines.length ? "\n" : "");
  const sha = sha256Hex(text);
  await tx`
    update backup_runs set status = 'complete', finished_at = coalesce(finished_at, now()), files_manifest_sha256 = ${sha}, file_bytes = ${bytes},
           problems = problems || ${tx.json({ unreadable_files: missing, files_changed_since_last_backup: changed } as never)}
    where id = ${runId}`;
  return { text, sha256: sha, run: (await getRun(tx, runId))! };
}

// =====================================================================================================================
// Reading a backup back
// =====================================================================================================================

export type BackupReader = {
  describe: string;
  manifest(): Promise<BackupManifest>;
  /** the raw bytes of manifest.json, for its checksum */
  manifestText(): Promise<string>;
  /** an entry of the database part, such as db/items.ndjson */
  entry(name: string): Promise<Buffer>;
  /** every stored file in the backup with its checksum */
  files(): Promise<FileEntry[]>;
  /** the bytes of one stored file, or null when this reader has no file parts (a database part on its own) */
  file(path: string): Promise<Buffer | null>;
  hasFiles: boolean;
  close(): void;
};

const parseLines = <T,>(buf: Buffer | string): T[] => buf.toString("utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
export const splitLines = (buf: Buffer | string): string[] => { const s = buf.toString("utf8"); return s ? s.replace(/\n$/, "").split("\n") : []; };

/** A database part on its own (for "Check my backup" in the app, where the stored files are checked against the manifest's checksums). */
export function databaseZipReader(bytes: Uint8Array, filesManifest?: string): BackupReader {
  const zip = openZip(bufferSource(bytes));
  let m: BackupManifest | null = null;
  return {
    describe: "an uploaded database part", hasFiles: false,
    async manifestText() { return zip.read("manifest.json").toString("utf8"); },
    async manifest() { return (m ??= JSON.parse(zip.read("manifest.json").toString("utf8")) as BackupManifest); },
    async entry(name) { return zip.read(name); },
    async files() { return parseLines<FileEntry>(filesManifest ?? zip.read("files.ndjson")); },
    async file() { return null; },
    close() { zip.close(); },
  };
}

export type PulledInfo = {
  run_id: string; pulled_at: string; app_url?: string; manifest_sha256: string; files_manifest_sha256: string;
  parts: { part: number; kind: "database" | "files"; file: string; bytes: number; sha256: string }[]; verified: boolean;
};

/** A folder written by tools/backup/pull.mjs (or by the tests): backup.json, part-000-database.zip, part-NNN-files.zip, files-manifest.ndjson. */
export async function folderReader(dir: string): Promise<BackupReader & { info: PulledInfo }> {
  const info = JSON.parse(await fs.readFile(path.join(dir, "backup.json"), "utf8")) as PulledInfo;
  const dbPart = info.parts.find((p) => p.kind === "database");
  if (!dbPart) throw new Error(`${dir}: backup.json lists no database part`);
  const db = openZip(fileSource(path.join(dir, dbPart.file)));
  const open = new Map<number, ReturnType<typeof openZip>>();
  let m: BackupManifest | null = null, list: FileEntry[] | null = null;
  const reader = {
    info, describe: `backup folder ${dir}`, hasFiles: true,
    async manifestText() { return db.read("manifest.json").toString("utf8"); },
    async manifest() { return (m ??= JSON.parse(db.read("manifest.json").toString("utf8")) as BackupManifest); },
    async entry(name: string) { return db.read(name); },
    async files() { return (list ??= parseLines<FileEntry>(await fs.readFile(path.join(dir, "files-manifest.ndjson")))); },
    async file(p: string) {
      const f = (await reader.files()).find((x) => x.path === p);
      if (!f || f.missing || f.part == null) return null;
      let z = open.get(f.part);
      if (!z) { const part = info.parts.find((x) => x.part === f.part); if (!part) return null; z = openZip(fileSource(path.join(dir, part.file))); open.set(f.part, z); }
      return z.has(`files/${p}`) ? z.read(`files/${p}`) : null;
    },
    close() { db.close(); for (const z of open.values()) z.close(); },
  };
  return reader;
}

/**
 * Check a backup folder against its own manifests, without touching any database: every table file, the association
 * check files and every stored file must have exactly the bytes their checksum says. Run before any restore.
 */
export async function checkBackupFolder(reader: BackupReader, expect?: { manifest_sha256?: string | null }): Promise<{ ok: boolean; problems: string[]; tables: number; files: number; bytes: number }> {
  const problems: string[] = [];
  const text = await reader.manifestText();
  if (expect?.manifest_sha256 && sha256Hex(text) !== expect.manifest_sha256) problems.push("manifest.json does not match the checksum recorded for this backup.");
  const m = JSON.parse(text) as BackupManifest;
  if (m.app !== "resale-studio" || m.kind !== "full-backup") problems.push("This is not a Resale Studio full backup.");
  for (const t of m.tables) {
    let buf: Buffer;
    try { buf = await reader.entry(t.file); } catch (e) { problems.push(`${t.file}: ${(e as Error).message}`); continue; }
    if (sha256Hex(buf) !== t.sha256) problems.push(`${t.file}: contents do not match the manifest checksum (the file is damaged or was changed).`);
    else if (splitLines(buf).length !== t.rows) problems.push(`${t.file}: has ${splitLines(buf).length} rows, the manifest says ${t.rows}.`);
  }
  for (const c of [m.checks.items, m.checks.sales]) {
    try { if (sha256Hex(await reader.entry(c.file)) !== c.sha256) problems.push(`${c.file}: contents do not match the manifest checksum.`); } catch (e) { problems.push(`${c.file}: ${(e as Error).message}`); }
  }
  let files = 0, bytes = 0;
  if (reader.hasFiles) {
    const list = await reader.files();
    const planned = parseLines<FileEntry>(await reader.entry(m.files.file));
    const have = new Set(list.map((f) => f.path));
    for (const p of planned) if (!have.has(p.path)) problems.push(`${p.path}: listed in the database part but absent from the files manifest.`);
    for (const f of list) {
      if (f.missing) { problems.push(`${f.path}: could not be read from storage when the backup was made, so it is not in this backup.`); continue; }
      let data: Buffer | null;
      try { data = await reader.file(f.path); } catch (e) { problems.push(`${f.path}: ${(e as Error).message}`); continue; }
      if (!data) { problems.push(`${f.path}: missing from the backup's file parts.`); continue; }
      if (sha256Hex(data) !== f.sha256) problems.push(`${f.path}: contents do not match the checksum in the files manifest (the file is damaged or was changed).`);
      files++; bytes += data.length;
    }
  }
  return { ok: problems.length === 0, problems, tables: m.tables.length, files, bytes };
}

// =====================================================================================================================
// Verifying an environment against a backup
// =====================================================================================================================

export type Check = { name: string; ok: boolean; detail: string; differences: string[] };
export type VerifyReport = { ok: boolean; checks: Check[]; differences: number; expected: string[] };
const MAX_LISTED = 25;

function check(name: string, differences: string[], detail: string): Check {
  return { name, ok: differences.length === 0, detail, differences: differences.slice(0, MAX_LISTED).concat(differences.length > MAX_LISTED ? [`...and ${differences.length - MAX_LISTED} more`] : []) };
}

/**
 * Tables that describe the environment itself rather than the business. The migration runner's record of which
 * migration files were applied belongs to each database: loading the source's record into a target would make the
 * runner believe the wrong files had run. They are kept in the backup for reference, never restored, never compared.
 */
export const ENVIRONMENT_TABLES = new Set(["schema_migrations"]);
/**
 * The backup's own bookkeeping. These rows are restored like any others, but they are not compared: they change as
 * the parts of a backup are downloaded (after the database part's snapshot was taken), so a site checked against the
 * backup it has just made would always "differ" here, about nothing but the backup itself.
 */
export const BOOKKEEPING_TABLES = new Set(["backup_runs", "backup_run_parts", "backup_files"]);
const notCompared = (name: string) => ENVIRONMENT_TABLES.has(name) || BOOKKEEPING_TABLES.has(name);

/** Settings that are expected to differ between a live site and a restored copy of it. Reported, never counted as failures. */
const ENVIRONMENT_SETTINGS = new Set(["environment", "backup_token"]);

function diffLines(expected: string[], actual: string[], keyOf: (o: Record<string, unknown>) => string, label: string): string[] {
  const out: string[] = [];
  const exp = new Map<string, string>(), act = new Map<string, string>();
  for (const l of expected) exp.set(keyOf(JSON.parse(l)), l);
  for (const l of actual) act.set(keyOf(JSON.parse(l)), l);
  for (const [k, l] of exp) {
    const a = act.get(k);
    if (a === undefined) out.push(`${label} ${k}: in the backup, missing here`);
    else if (a !== l) {
      const eo = JSON.parse(l) as Record<string, unknown>, ao = JSON.parse(a) as Record<string, unknown>;
      const fields = [...new Set([...Object.keys(eo), ...Object.keys(ao)])].filter((f) => JSON.stringify(eo[f]) !== JSON.stringify(ao[f]));
      const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
      const parts: string[] = [];
      for (const f of fields) {
        const av = ao[f], ev = eo[f];
        // one level down for values that are themselves records (a sale's computed profit), so the differing number is named
        if (isObj(av) && isObj(ev)) { for (const g of new Set([...Object.keys(ev), ...Object.keys(av)])) if (JSON.stringify(av[g]) !== JSON.stringify(ev[g])) parts.push(`${f}.${g} is ${short(av[g])}, backup has ${short(ev[g])}`); }
        else parts.push(`${f} is ${short(av)}, backup has ${short(ev)}`);
      }
      out.push(`${label} ${k}: ${parts.join("; ")}`);
    }
  }
  for (const k of act.keys()) if (!exp.has(k)) out.push(`${label} ${k}: here, but not in the backup`);
  return out;
}
const short = (v: unknown) => { const s = JSON.stringify(v) ?? "nothing"; return s.length > 80 ? s.slice(0, 77) + "..." : s; };

/**
 * Compare the database this transaction is connected to with a backup. Everything is compared, not sampled:
 * every table's row count and checksum, every item's associations, every sale's profit, the report figures,
 * the audit history's size and ends, settings, and the counters.
 */
export async function verifyDatabase(tx: Tx, reader: BackupReader): Promise<Check[]> {
  await tx`set local time zone 'UTC'`;
  const m = await reader.manifest();
  const checks: Check[] = [];
  const tables = new Map((await listTables(tx)).map((t) => [t.name, t]));

  // 1. every table: same number of rows, and the same bytes when written out the same way
  const tableDiffs: string[] = [];
  let rowsTotal = 0;
  for (const bt of m.tables) {
    const t = tables.get(bt.name);
    if (!t) { tableDiffs.push(`${bt.name}: the backup has this table (${bt.rows} rows) but this database does not`); continue; }
    if (notCompared(bt.name)) continue;
    if (bt.name === "settings") { rowsTotal += bt.rows; continue; } // compared key by key below, because two keys describe the environment itself
    const hash = createHash("sha256"); let rows = 0;
    for await (const batch of tableLines(tx, t)) { if (batch.length) { hash.update(batch.join("\n") + "\n"); rows += batch.length; } }
    rowsTotal += rows;
    if (rows !== bt.rows) tableDiffs.push(`${bt.name}: ${rows} rows here, ${bt.rows} in the backup`);
    if (hash.digest("hex") !== bt.sha256) {
      const lines: string[] = [];
      for await (const batch of tableLines(tx, t)) lines.push(...batch);
      const pk = bt.primary_key.length ? bt.primary_key : null;
      const keyOf = (o: Record<string, unknown>) => (pk ? pk.map((c) => String(o[c])).join("|") : JSON.stringify(o));
      const d = diffLines(splitLines(await reader.entry(bt.file)), lines, keyOf, `${bt.name} row`);
      tableDiffs.push(...(d.length ? d.slice(0, 10) : [`${bt.name}: same rows but in a different order or encoding (checksum differs)`]));
      if (d.length > 10) tableDiffs.push(`${bt.name}: ...and ${d.length - 10} more differing rows`);
    }
  }
  for (const t of tables.values()) {
    if (m.tables.some((b) => b.name === t.name) || notCompared(t.name)) continue;
    const n = (await tx.unsafe(`select count(*)::int as n from public.${ident(t.name)}`) as unknown as { n: number }[])[0].n;
    if (n) tableDiffs.push(`${t.name}: ${n} rows here, but this table is not in the backup`);
  }
  checks.push(check("Every table has the same rows", tableDiffs, `${m.tables.filter((t) => !notCompared(t.name)).length} tables, ${rowsTotal.toLocaleString("en-US")} rows compared by count and SHA-256; the backup's own bookkeeping and the migration record are not compared`));

  // 2. items: photos, shelf, product, size and color, purchase, cost status
  const items = (await tx.unsafe(ITEMS_CHECK) as unknown as { j: string }[]).map((r) => r.j);
  checks.push(check("Every item keeps its photos, shelf, product, size, purchase and cost status",
    diffLines(splitLines(await reader.entry(m.checks.items.file)), items, (o) => String(o.item_code), "item"), `${items.length.toLocaleString("en-US")} items compared`));

  // 3. sales: item, order, shipping label, refunds and profit as the app computes it
  const sales = (await tx.unsafe(SALES_CHECK) as unknown as { j: string }[]).map((r) => r.j);
  checks.push(check("Every sale keeps its item, order, refunds and computed profit",
    diffLines(splitLines(await reader.entry(m.checks.sales.file)), sales, (o) => String(o.sale_id), "sale"), `${sales.length.toLocaleString("en-US")} sales compared, profit taken from v_sale_profit`));

  // 4. the reports say what they said when the backup was made
  const zone = ((await tx`select app.tz() as tz`)[0]?.tz as string) ?? m.figures.timezone;
  setTz(zone);
  const figDiffs: string[] = [];
  if (zone !== m.figures.timezone) figDiffs.push(`business time zone is ${zone}, backup has ${m.figures.timezone}`);
  for (const p of m.figures.periods) {
    const now = await summary(tx, { from: p.from, to: p.to }) as unknown as Record<string, unknown>;
    const was = p.summary as unknown as Record<string, unknown>;
    for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) if (JSON.stringify(now[k]) !== JSON.stringify(was[k])) figDiffs.push(`${p.label}: ${k} is ${short(now[k])}, backup has ${short(was[k])}`);
  }
  checks.push(check("Report totals match the figures recorded at backup time", figDiffs, m.figures.periods.map((p) => p.label).join(", ")));

  // 5. audit history
  const audit = await auditEnds(tx);
  const auditDiffs: string[] = [];
  if (audit.rows !== m.audit.rows) auditDiffs.push(`${audit.rows} entries here, ${m.audit.rows} in the backup`);
  if (audit.oldest !== m.audit.oldest) auditDiffs.push("the oldest entry is different");
  if (audit.newest !== m.audit.newest) auditDiffs.push("the newest entry is different");
  checks.push(check("Change history is complete", auditDiffs, `${m.audit.rows.toLocaleString("en-US")} entries, oldest and newest compared`));

  // 6. settings, key by key
  const st = m.tables.find((t) => t.name === "settings");
  const setDiffs: string[] = [], expected: string[] = [];
  if (st) {
    for (const d of diffLines(splitLines(await reader.entry(st.file)), await settingsLines(tx), (o) => String(o.key), "setting")) {
      const key = d.match(/^setting (\S+):/)?.[1] ?? "";
      (ENVIRONMENT_SETTINGS.has(key) ? expected : setDiffs).push(d);
    }
  }
  const c = check("Settings match", setDiffs, expected.length ? `expected differences (these describe the environment, not the business): ${expected.join(" | ")}` : "every setting compared");
  checks.push(c);

  // 7. counters: the next number handed out must be past everything restored, so no item number is ever reused
  const seqDiffs: string[] = [];
  const seqNow = new Map((await sequenceValues(tx)).map((s) => [s.name, s]));
  for (const s of m.sequences) {
    const now = seqNow.get(s.name);
    if (!now) { seqDiffs.push(`${s.name}: missing here`); continue; }
    if (s.last_value !== null && (now.last_value === null || now.last_value < s.last_value)) seqDiffs.push(`${s.name}: is at ${now.last_value ?? "the start"}, the backup was at ${s.last_value} (numbers could be reused)`);
  }
  const top = (await tx`select coalesce(max(item_seq), 0)::bigint as top, app.item_seq_last()::bigint as last from items`)[0];
  if (Number(top.last) < Number(top.top)) seqDiffs.push(`the item counter (${top.last}) is behind the highest item number (${top.top})`);
  checks.push(check("Counters continue after the highest restored number", seqDiffs, `${m.sequences.length} counters; next item number will be ${Number(top.last) + 1}`));
  return checks;
}

/** Check stored files against the backup's files manifest: each one must exist with exactly the recorded bytes. */
export async function verifyFiles(store: BackupStore, entries: FileEntry[]): Promise<{ checked: number; bytes: number; differences: string[] }> {
  const differences: string[] = [];
  let checked = 0, bytes = 0;
  for (const f of entries) {
    if (f.missing) { differences.push(`${f.path}: was already unreadable when the backup was made, so the backup does not hold it`); continue; }
    let data: Uint8Array;
    try { data = await store.read(f.path); } catch { differences.push(`${f.path}: in the backup${f.refs?.[0] ? ` (${f.refs[0].table} ${f.refs[0].id ?? ""})` : ""}, missing from storage here`); continue; }
    checked++; bytes += data.byteLength;
    if (!f.sha256) { differences.push(`${f.path}: the backup has no checksum for this file`); continue; }
    if (sha256Hex(data) !== f.sha256) differences.push(`${f.path}: the stored file's contents differ from the backup (${data.byteLength} bytes here, ${f.bytes ?? "?"} in the backup)`);
  }
  return { checked, bytes, differences };
}

/** Rows here that point to a file the backup does not hold, and stored files here that the backup does not know. */
export async function verifyFileLinks(tx: Tx, store: BackupStore, entries: FileEntry[], knownMissing: OrphanReport["rows_without_files"] = []): Promise<Check> {
  const inBackup = new Map(entries.map((f) => [f.path, f]));
  const differences: string[] = [];
  const refs = await fileRefs(tx);
  // rows whose file was already gone when the backup was made: a faithful copy has exactly the same ones, no more and no fewer
  const gone = new Set(knownMissing.map((r) => `${r.table}|${r.id}|${r.column}|${r.path}`));
  const goneHere = new Set(refs.filter((r) => !inBackup.has(r.path)).map((r) => `${r.ref.table}|${r.ref.id}|${r.ref.column}|${r.path}`));
  for (const g of gone) if (!goneHere.has(g)) { const [table, id, , p] = g.split("|"); differences.push(`${table} ${id}: pointed to the missing file ${p} in the backup, does not here`); }
  const wantRefs = new Set(entries.flatMap((f) => (f.refs ?? []).filter((r) => !r.derived).map((r) => `${r.table}|${r.id}|${r.column}|${f.path}`)));
  const haveRefs = new Set(refs.map((r) => `${r.ref.table}|${r.ref.id}|${r.ref.column}|${r.path}`));
  for (const r of wantRefs) if (!haveRefs.has(r)) { const [table, id, , p] = r.split("|"); differences.push(`${table} ${id}: pointed to ${p} in the backup, does not here`); }
  for (const r of refs) if (!inBackup.has(r.path) && !gone.has(`${r.ref.table}|${r.ref.id}|${r.ref.column}|${r.path}`)) differences.push(`${r.ref.table} ${r.ref.id}: points to ${r.path}, which the backup does not hold`);
  const stored = (await store.list("")).filter((f) => !TEMPORARY.test(f.path));
  for (const f of stored) if (!inBackup.has(f.path)) differences.push(`${f.path}: stored here, but not in the backup`);
  return check("Every photo, receipt and label row points to its file", differences, `${refs.length.toLocaleString("en-US")} rows that point to files, ${stored.length.toLocaleString("en-US")} stored files${gone.size ? `, ${gone.size} already without a file when the backup was made (unchanged)` : ""}`);
}

/** The whole check: database, file links and every stored file's bytes. */
export async function verifyBackup(tx: Tx, store: BackupStore, reader: BackupReader, a: { files?: boolean } = {}): Promise<VerifyReport> {
  const checks = await verifyDatabase(tx, reader);
  const entries = await reader.files();
  checks.push(await verifyFileLinks(tx, store, entries, await knownMissingFiles(reader)));
  if (a.files !== false) {
    const r = await verifyFiles(store, entries);
    checks.push(check("Every stored file has exactly the bytes in the backup", r.differences, `${r.checked.toLocaleString("en-US")} files, ${r.bytes.toLocaleString("en-US")} bytes read and checked by SHA-256`));
  }
  return summarize(checks);
}
/** The rows the backup itself recorded as pointing to a file that was not in storage (from orphans.json). */
export async function knownMissingFiles(reader: BackupReader): Promise<OrphanReport["rows_without_files"]> {
  try { return (JSON.parse((await reader.entry("orphans.json")).toString("utf8")) as OrphanReport).rows_without_files ?? []; } catch { return []; }
}
export function summarize(checks: Check[]): VerifyReport {
  const differences = checks.reduce((s, c) => s + (c.ok ? 0 : c.differences.length), 0);
  const expected = checks.flatMap((c) => (c.detail.startsWith("expected differences") ? [c.detail] : []));
  return { ok: checks.every((c) => c.ok), checks, differences, expected };
}

/** The plain pass or fail report, as text. */
export function reportText(r: VerifyReport, title = "Backup check"): string {
  const out = [`${title}: ${r.ok ? "PASS" : "FAIL"}`];
  for (const c of r.checks) {
    out.push(`  [${c.ok ? "pass" : "FAIL"}] ${c.name} (${c.detail})`);
    for (const d of c.differences) out.push(`         - ${d}`);
  }
  out.push(r.ok ? "No differences found." : `${r.differences} difference${r.differences === 1 ? "" : "s"} listed above.`);
  return out.join("\n");
}
