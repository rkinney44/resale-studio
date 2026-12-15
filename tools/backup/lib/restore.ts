// Restore a verified backup folder into a target environment (a database plus file storage), then check the result.
// Used by tools/backup/restore.mjs and by tests/backup.test.ts, so the practice restore in the tests is this same code.
//
// Order of work, chosen so the last destructive step is a single database transaction:
//   1. check the backup folder against its own checksums            (nothing touched)
//   2. look at the target: schema, emptiness, production flag        (nothing touched)
//   3. upload every stored file                                      (safe to repeat)
//   4. load every table inside one transaction, history-writing triggers off, then set the counters
//   5. re-create sign-ins by id and email (no passwords)
//   6. verify the target against the backup
import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync } from "fs";
import path from "path";
import postgres from "postgres";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  checkBackupFolder, ENVIRONMENT_TABLES, mimeFor, reportText, splitLines, summarize, verifyBackup,
  type BackupManifest, type BackupReader, type BackupStore, type FileEntry, type VerifyReport,
} from "../../../src/server/backup";
import type { Tx } from "../../../src/lib/db";

export type Sql = ReturnType<typeof postgres>;
export type AuthTarget = { mode: "local" } | { mode: "supabase"; url: string; secretKey: string; client?: SupabaseClient };
export type Target = { sql: Sql; store: BackupStore; auth: AuthTarget; /** what the operator must type to confirm: the Supabase project ref, or the database name for a local target */ ref: string };
export type RestoreOptions = {
  /** what this target is. Written to the settings key "environment" after the restore. Required: there is no default. */
  environment: "development" | "production";
  /** allow replacing data in a target that already has some. Never honored for a target flagged production. */
  wipeDevelopment?: boolean;
  /** what the operator typed when asked for the project ref */
  typedRef?: string | null;
  /** auto: try session_replication_role, fall back to ALTER TABLE ... DISABLE TRIGGER USER. The other two force one path. */
  triggerMode?: "auto" | "replica" | "alter";
  /** the caller has already run checkBackupFolder on this reader and it passed (the command-line tool does, before preparing the target) */
  folderChecked?: boolean;
  log?: (line: string) => void;
};
export type RestoreResult = {
  report: VerifyReport; triggerMode: "replica" | "alter"; tables: number; rows: number; files: number; fileBytes: number; filesSkipped: number; filesRemoved: number;
  signIns: { created: string[]; existing: string[]; skipped: string[] }; ms: { check: number; files: number; database: number; signIns: number; verify: number; total: number };
};
export class RestoreRefused extends Error { constructor(message: string) { super(message); this.name = "RestoreRefused"; } }

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
/** The same connection settings the app uses, so numbers and dates come back the same way. */
export function connect(url: string): Sql {
  return postgres(url, { max: 2, prepare: false, idle_timeout: 5, onnotice: () => {}, types: { bigint: { to: 20, from: [20], serialize: (x: number | bigint) => String(x), parse: (x: string) => Number(x) } } });
}

/** Tables whose rows mean "this environment holds a business". Seed rows that migrations insert (settings, marketplaces) do not count. */
const BUSINESS_TABLES = ["profiles", "items", "purchase_lots", "sales", "orders", "documents", "photos", "listings", "expenses"];
const TEMPORARY = /^(uploads\/tmp\/|tmp\/)/;

/** A local Postgres has no Supabase roles or auth schema. Create the same stand-ins scripts/localdb.sh does. Never needed on Supabase. */
export async function ensureLocalAuth(sql: Sql): Promise<void> {
  await sql.unsafe(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    end $$;
    create schema if not exists auth;
    create table if not exists auth.users (id uuid primary key default gen_random_uuid(), email text unique, encrypted_password text, created_at timestamptz default now());`);
}

/**
 * Bring the target's schema up to date before any data goes in. If the project has a migration runner
 * (scripts/migrate.mjs) it is used, because it knows what has been applied. Otherwise the files in
 * supabase/migrations are applied in name order, and only to a database that has no app tables yet.
 */
export async function applyMigrations(sql: Sql, a: { root: string; databaseUrl: string; log?: (l: string) => void }): Promise<{ how: "runner" | "files" | "already"; applied: string[] }> {
  const log = a.log ?? (() => {});
  const runner = path.join(a.root, "scripts", "migrate.mjs");
  if (existsSync(runner)) {
    log(`Applying migrations with scripts/migrate.mjs`);
    const r = spawnSync(process.execPath, [runner], { cwd: a.root, env: { ...process.env, DATABASE_URL: a.databaseUrl }, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`scripts/migrate.mjs failed:\n${r.stdout}\n${r.stderr}`);
    return { how: "runner", applied: [] };
  }
  const has = (await sql`select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`)[0].n as number;
  if (has > 0) { log(`The target already has ${has} app tables; migrations were not re-applied (there is no migration runner to say which are missing).`); return { how: "already", applied: [] }; }
  const dir = path.join(a.root, "supabase", "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) { await sql.unsafe(readFileSync(path.join(dir, f), "utf8")); }
  log(`Applied ${files.length} migration files in name order (${files[0]} to ${files[files.length - 1]}).`);
  return { how: "files", applied: files };
}

export type TargetState = { tables: Map<string, { columns: Set<string>; generated: Set<string> }>; businessRows: Record<string, number>; environment: string | null; storedFiles: { path: string; bytes: number | null }[] };

export async function inspectTarget(target: Target): Promise<TargetState> {
  const cols = await target.sql<{ table_name: string; column_name: string; is_generated: string }[]>`
    select c.table_name, c.column_name, c.is_generated from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'`;
  const tables: TargetState["tables"] = new Map();
  for (const c of cols) {
    if (!tables.has(c.table_name)) tables.set(c.table_name, { columns: new Set(), generated: new Set() });
    tables.get(c.table_name)!.columns.add(c.column_name);
    if (c.is_generated === "ALWAYS") tables.get(c.table_name)!.generated.add(c.column_name);
  }
  const businessRows: Record<string, number> = {};
  for (const t of BUSINESS_TABLES) if (tables.has(t)) {
    const n = (await target.sql.unsafe(`select count(*)::int as n from public.${ident(t)}`))[0].n as number;
    if (n) businessRows[t] = n;
  }
  let environment: string | null = null;
  if (tables.has("settings")) {
    const v = (await target.sql`select value from settings where key = 'environment'`)[0]?.value as unknown;
    environment = typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string" ? (v as { name: string }).name : null;
  }
  const storedFiles = (await target.store.list("")).filter((f) => !TEMPORARY.test(f.path));
  return { tables, businessRows, environment, storedFiles };
}

type Fk = { table: string; ref: string; columns: string[]; nullable: boolean };

/**
 * An order in which tables can be loaded so that every row's parent is already there. Where tables point at each other
 * in a circle (an order points to its shipping label document; a document can point to another document), the columns
 * that close the circle are left empty on the first pass and filled in afterwards.
 */
export function loadOrder(tables: string[], fks: Fk[]): { order: string[]; deferred: Map<string, Set<string>> } {
  const deferred = new Map<string, Set<string>>();
  const defer = (fk: Fk) => {
    if (!fk.nullable) throw new Error(`Cannot order the tables for loading: ${fk.table}(${fk.columns.join(", ")}) is part of a circular reference and may not be left empty.`);
    if (!deferred.has(fk.table)) deferred.set(fk.table, new Set());
    for (const c of fk.columns) deferred.get(fk.table)!.add(c);
  };
  const live = fks.filter((f) => tables.includes(f.table) && tables.includes(f.ref));
  for (const f of live) if (f.table === f.ref) defer(f);
  let edges = live.filter((f) => f.table !== f.ref);
  const order: string[] = [];
  const left = new Set(tables);
  while (left.size) {
    const ready = [...left].filter((t) => !edges.some((e) => e.table === t && left.has(e.ref))).sort();
    if (ready.length) { for (const t of ready) { order.push(t); left.delete(t); } continue; }
    // a circle: free the table with the fewest unmet parents by deferring those columns
    const stuck = [...left].sort((a, b) => edges.filter((e) => e.table === a && left.has(e.ref)).length - edges.filter((e) => e.table === b && left.has(e.ref)).length || (a < b ? -1 : 1));
    const pick = stuck.find((t) => edges.filter((e) => e.table === t && left.has(e.ref)).every((e) => e.nullable)) ?? stuck[0];
    for (const e of edges.filter((x) => x.table === pick && left.has(x.ref))) defer(e);
    edges = edges.filter((e) => !(e.table === pick && left.has(e.ref)));
  }
  return { order, deferred };
}

async function foreignKeys(tx: Tx): Promise<Fk[]> {
  const rows = await tx<{ tbl: string; ref: string; columns: string[]; nullable: boolean }[]>`
    select r.relname as tbl, f.relname as ref,
           (select array_agg(a.attname order by k.ord) from unnest(c.conkey) with ordinality as k(attnum, ord) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) as columns,
           (select bool_and(not a.attnotnull) from unnest(c.conkey) as k(attnum) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) as nullable
    from pg_constraint c join pg_class r on r.oid = c.conrelid join pg_class f on f.oid = c.confrelid join pg_namespace n on n.oid = r.relnamespace
    where c.contype = 'f' and n.nspname = 'public' and f.relnamespace = n.oid`;
  return rows.map((r) => ({ table: r.tbl, ref: r.ref, columns: r.columns, nullable: r.nullable }));
}

/**
 * Stop triggers that would rewrite history (audit entries, "updated at" stamps, the automatic cost row, movement rows)
 * while rows are loaded exactly as they were.
 *
 * First choice: `set local session_replication_role = replica`, which is what Supabase's own restore instructions use
 * (https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore, read 2026-12-15) and lasts only
 * for this transaction. If the connected role may not set it, fall back to `alter table ... disable trigger user` on
 * each table, which only needs table ownership, and switch them back on before the transaction commits.
 */
async function quietTriggers(tx: Tx, tables: string[], mode: "auto" | "replica" | "alter", log: (l: string) => void): Promise<{ used: "replica" | "alter"; restore: () => Promise<void> }> {
  if (mode !== "alter") {
    try {
      await tx.savepoint((sp) => sp`set local session_replication_role = replica`);
      await tx`set local session_replication_role = replica`;
      return { used: "replica", restore: async () => { await tx`set local session_replication_role = origin`; } };
    } catch (e) {
      if (mode === "replica") throw new Error(`This database role may not set session_replication_role (${(e as Error).message}). Run again with --trigger-mode=alter.`);
      log(`session_replication_role is not allowed for this role (${(e as Error).message}); using ALTER TABLE ... DISABLE TRIGGER USER instead.`);
    }
  }
  for (const t of tables) await tx.unsafe(`alter table public.${ident(t)} disable trigger user`);
  return { used: "alter", restore: async () => { for (const t of tables) await tx.unsafe(`alter table public.${ident(t)} enable trigger user`); } };
}

async function loadTable(tx: Tx, reader: BackupReader, t: BackupManifest["tables"][number], cols: string[], deferredCols: Set<string>): Promise<number> {
  const lines = splitLines(await reader.entry(t.file));
  if (!lines.length) return 0;
  const list = cols.map(ident).join(", ");
  const select = cols.map((c) => (deferredCols.has(c) ? `null` : `r.${ident(c)}`)).join(", ");
  const stmt = `insert into public.${ident(t.name)} (${list}) overriding system value select ${select} from jsonb_populate_recordset(null::public.${ident(t.name)}, $1::text::jsonb) r`;
  let batch: string[] = [], size = 0, n = 0;
  const flush = async () => { if (!batch.length) return; await tx.unsafe(stmt, [`[${batch.join(",")}]`]); n += batch.length; batch = []; size = 0; };
  for (const l of lines) { batch.push(l); size += l.length; if (batch.length >= 500 || size > 2_000_000) await flush(); }
  await flush();
  return n;
}

async function fillDeferred(tx: Tx, reader: BackupReader, t: BackupManifest["tables"][number], deferredCols: Set<string>): Promise<void> {
  if (!t.primary_key.length) throw new Error(`${t.name} has a circular reference but no primary key to match rows by.`);
  const cols = [...deferredCols];
  const lines = splitLines(await reader.entry(t.file)).filter((l) => { const o = JSON.parse(l) as Record<string, unknown>; return cols.some((c) => o[c] !== null && o[c] !== undefined); });
  const stmt = `update public.${ident(t.name)} x set ${cols.map((c) => `${ident(c)} = r.${ident(c)}`).join(", ")} from jsonb_populate_recordset(null::public.${ident(t.name)}, $1::text::jsonb) r where ${t.primary_key.map((c) => `x.${ident(c)} = r.${ident(c)}`).join(" and ")}`;
  for (let i = 0; i < lines.length; i += 500) await tx.unsafe(stmt, [`[${lines.slice(i, i + 500).join(",")}]`]);
}

/** Counters continue from wherever is further along: where the backup left them, or the highest number actually restored. */
async function restoreSequences(tx: Tx, m: BackupManifest): Promise<string[]> {
  const out: string[] = [];
  for (const s of m.sequences) {
    if (!(await tx`select 1 from pg_sequences where schemaname = 'public' and sequencename = ${s.name}`).length) continue;
    const users = await tx<{ tbl: string; col: string }[]>`
      select c.relname as tbl, a.attname as col from pg_attrdef d join pg_class c on c.oid = d.adrelid join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
      where n.nspname = 'public' and pg_get_expr(d.adbin, d.adrelid) ~ ('nextval\\(''(public\\.)?"?' || ${s.name} || '"?''')
      union
      select c.relname, a.attname from pg_depend dep join pg_class c on c.oid = dep.refobjid join pg_attribute a on a.attrelid = dep.refobjid and a.attnum = dep.refobjsubid
      where dep.objid = ('public.' || quote_ident(${s.name}))::regclass and dep.classid = 'pg_class'::regclass and dep.deptype in ('a', 'i') and dep.refobjsubid > 0`;
    let top = s.last_value ?? 0;
    for (const u of users) top = Math.max(top, Number((await tx.unsafe(`select coalesce(max(${ident(u.col)}), 0)::bigint as n from public.${ident(u.tbl)}`))[0].n));
    if (top > 0) { await tx.unsafe(`select setval('public.${ident(s.name)}', ${Math.floor(top)}, true)`); out.push(`${s.name} -> ${top}`); }
  }
  return out;
}

async function restoreSignIns(target: Target, reader: BackupReader, log: (l: string) => void): Promise<RestoreResult["signIns"]> {
  const users = JSON.parse((await reader.entry("auth_users.json")).toString("utf8")) as { id: string; email: string | null; role: string; active: boolean }[];
  const out: RestoreResult["signIns"] = { created: [], existing: [], skipped: [] };
  const wanted = users.filter((u) => { if (!u.email || !u.active) { out.skipped.push(`${u.email ?? u.id} (${!u.email ? "no email" : "turned off"})`); return false; } return true; });
  if (target.auth.mode === "local") {
    for (const u of wanted) {
      const hit = (await target.sql`select id from auth.users where lower(email) = lower(${u.email})`)[0];
      if (hit && hit.id !== u.id) throw new Error(`A sign-in for ${u.email} already exists in the target with a different id. Remove it (or use an empty target) and run the restore again.`);
      if (hit) { out.existing.push(u.email!); continue; }
      await target.sql`insert into auth.users (id, email) values (${u.id}, ${u.email})`;
      out.created.push(u.email!);
    }
    return out;
  }
  const admin = (target.auth.client ?? createClient(target.auth.url, target.auth.secretKey, { auth: { persistSession: false, autoRefreshToken: false } })).auth.admin;
  const have = new Map<string, string>();
  for (let page = 1; ; page++) {
    const { data, error } = await admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`Could not list sign-ins in the target project: ${error.message}`);
    for (const u of data.users) if (u.email) have.set(u.email.toLowerCase(), u.id);
    if (data.users.length < 1000) break;
  }
  for (const u of wanted) {
    const hit = have.get(u.email!.toLowerCase());
    if (hit && hit !== u.id) throw new Error(`A sign-in for ${u.email} already exists in the target project with a different id (${hit}). Delete that user under Authentication, Users and run the restore again, so the person's records stay attached to them.`);
    if (hit) { out.existing.push(u.email!); continue; }
    // no password is set: the person receives a reset link instead (see the operator instructions printed at the end)
    const { data, error } = await admin.createUser({ id: u.id, email: u.email!, email_confirm: true });
    if (error) throw new Error(`Could not create a sign-in for ${u.email}: ${error.message}`);
    if (data.user?.id !== u.id) throw new Error(`The sign-in system gave ${u.email} a new id (${data.user?.id}) instead of the one in the backup (${u.id}). Stop here and get help: their records would not be attached to them.`);
    out.created.push(u.email!);
    log(`  created a sign-in for ${u.email} (no password yet)`);
  }
  return out;
}

/** Restore a backup into a target and verify it. Throws RestoreRefused (having changed nothing) when the target must not be touched. */
export async function restoreBackup(reader: BackupReader, target: Target, opts: RestoreOptions): Promise<RestoreResult> {
  const log = opts.log ?? (() => {});
  const t0 = Date.now();
  if (opts.environment !== "development" && opts.environment !== "production") throw new RestoreRefused("Say what the target is: --environment development or --environment production.");

  // 1. the backup itself
  if (!opts.folderChecked) {
    log(`Checking ${reader.describe} against its checksums...`);
    const info = (reader as { info?: { manifest_sha256?: string } }).info;
    const folder = await checkBackupFolder(reader, { manifest_sha256: info?.manifest_sha256 });
    if (!folder.ok) throw new RestoreRefused(`This backup did not pass its own checks, so nothing was restored:\n  - ${folder.problems.slice(0, 20).join("\n  - ")}`);
    log(`  ok: ${folder.tables} tables, ${folder.files} files, ${folder.bytes.toLocaleString("en-US")} bytes of stored files`);
  }
  const m = await reader.manifest();
  const files = await reader.files();
  const tCheck = Date.now();

  // 2. the target
  const state = await inspectTarget(target);
  const schemaProblems: string[] = [];
  const plan: { t: BackupManifest["tables"][number]; cols: string[] }[] = [];
  for (const t of m.tables) {
    if (ENVIRONMENT_TABLES.has(t.name)) continue; // the target keeps its own record of applied migrations
    const have = state.tables.get(t.name);
    if (!have) { schemaProblems.push(`table ${t.name} (${t.rows} rows in the backup) does not exist in the target`); continue; }
    const missing = t.columns.filter((c) => !have.columns.has(c));
    if (missing.length) schemaProblems.push(`table ${t.name}: the target has no column ${missing.join(", ")}`);
    plan.push({ t, cols: t.columns.filter((c) => have.columns.has(c) && !have.generated.has(c)) });
  }
  if (schemaProblems.length) throw new RestoreRefused(`The target's database layout is older than the backup. Apply the app's migrations first. Nothing was restored:\n  - ${schemaProblems.join("\n  - ")}`);
  const inBackup = new Map(files.map((f) => [f.path, f]));
  const extras = state.storedFiles.filter((f) => !inBackup.has(f.path) || (f.bytes !== null && inBackup.get(f.path)!.bytes !== null && f.bytes !== inBackup.get(f.path)!.bytes));
  const occupied = Object.keys(state.businessRows).length > 0 || extras.length > 0;
  if (state.environment === "production" && occupied) throw new RestoreRefused(`The target is flagged as production (settings key "environment") and holds data. This tool never replaces a production database. Nothing was changed.`);
  if (occupied) {
    const what = [...Object.entries(state.businessRows).map(([k, v]) => `${k}: ${v} rows`), ...(extras.length ? [`${extras.length} stored files that are not from this backup`] : [])].join(", ");
    if (!opts.wipeDevelopment) throw new RestoreRefused(`The target is not empty (${what}). Restoring would replace it. If this is a development environment and that is what you want, run again with --wipe-development. Nothing was changed.`);
    if (opts.environment !== "development") throw new RestoreRefused("--wipe-development only works together with --environment development. Nothing was changed.");
    if ((opts.typedRef ?? "") !== target.ref) throw new RestoreRefused(`To replace the data in this target, type its project ref exactly (${target.ref.length} characters). What was typed did not match. Nothing was changed.`);
    log(`The target holds data (${what}) and will be replaced, as confirmed.`);
  }

  // 3. stored files
  log(`Uploading ${files.filter((f) => !f.missing).length} stored files to ${target.store.describe}...`);
  const present = new Map(state.storedFiles.map((f) => [f.path, f.bytes]));
  let uploaded = 0, skipped = 0, bytes = 0;
  for (const f of files) {
    if (f.missing) continue;
    if (present.has(f.path) && present.get(f.path) === f.bytes && !opts.wipeDevelopment) { skipped++; continue; } // already there from an interrupted run; verify still reads every byte
    const data = await reader.file(f.path);
    if (!data) throw new Error(`${f.path} is listed in the backup but its bytes could not be read from the backup folder.`);
    await target.store.write(f.path, data, mimeFor(f.path, f.mime));
    uploaded++; bytes += data.length;
  }
  let removed = 0;
  if (opts.wipeDevelopment) {
    const stale = state.storedFiles.filter((f) => !inBackup.has(f.path)).map((f) => f.path);
    if (stale.length) { await target.store.remove(stale); removed = stale.length; }
  }
  log(`  ${uploaded} uploaded (${bytes.toLocaleString("en-US")} bytes)${skipped ? `, ${skipped} already in place` : ""}${removed ? `, ${removed} files from the old contents removed` : ""}`);
  const tFiles = Date.now();

  // 4. the database, in one transaction
  let used: "replica" | "alter" = "replica", rows = 0;
  await target.sql.begin(async (raw) => {
    const tx = raw as unknown as Tx;
    const names = plan.map((p) => p.t.name);
    const { order, deferred } = loadOrder(names, await foreignKeys(tx));
    const quiet = await quietTriggers(tx, names, opts.triggerMode ?? "auto", log);
    used = quiet.used;
    log(`Loading ${names.length} tables (history-writing triggers off using ${used === "replica" ? "session_replication_role = replica" : "ALTER TABLE ... DISABLE TRIGGER USER"})...`);
    await tx.unsafe(`truncate table ${names.map((n) => `public.${ident(n)}`).join(", ")} cascade`);
    for (const name of order) {
      const p = plan.find((x) => x.t.name === name)!;
      rows += await loadTable(tx, reader, p.t, p.cols, deferred.get(name) ?? new Set());
    }
    for (const [name, cols] of deferred) await fillDeferred(tx, reader, plan.find((x) => x.t.name === name)!.t, cols);
    const seqs = await restoreSequences(tx, m);
    log(`  ${rows.toLocaleString("en-US")} rows loaded; counters set: ${seqs.join(", ") || "none needed"}`);
    // the target's own identity, not the source's: a copy of production must not think it is production, or accept production's backup token
    await tx`insert into settings (key, value) values ('environment', ${tx.json(opts.environment as never)}) on conflict (key) do update set value = excluded.value`;
    if (opts.environment !== "production") await tx`delete from settings where key = 'backup_token'`;
    await quiet.restore();
  });
  const tDb = Date.now();

  // 5. sign-ins
  const signIns = await restoreSignIns(target, reader, log);
  log(`Sign-ins: ${signIns.created.length} created, ${signIns.existing.length} already there${signIns.skipped.length ? `, ${signIns.skipped.length} not re-created (${signIns.skipped.join("; ")})` : ""}`);
  const tAuth = Date.now();

  // 6. verify
  log("Verifying the restored environment against the backup...");
  const report = await verifyEnvironment(target, reader);
  const tEnd = Date.now();
  return { report, triggerMode: used, tables: plan.length, rows, files: uploaded, fileBytes: bytes, filesSkipped: skipped, filesRemoved: removed, signIns,
    ms: { check: tCheck - t0, files: tFiles - tCheck, database: tDb - tFiles, signIns: tAuth - tDb, verify: tEnd - tAuth, total: tEnd - t0 } };
}

/** Compare a target with a backup: every table, every association, every figure and every stored file. Read-only. */
export async function verifyEnvironment(target: Pick<Target, "sql" | "store">, reader: BackupReader): Promise<VerifyReport> {
  return target.sql.begin(async (raw) => {
    const tx = raw as unknown as Tx;
    await tx`set transaction isolation level repeatable read, read only`;
    return verifyBackup(tx, target.store, reader);
  }) as Promise<VerifyReport>;
}

export { reportText, summarize };
export type { FileEntry };
