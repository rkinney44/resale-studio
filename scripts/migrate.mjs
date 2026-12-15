#!/usr/bin/env node
// Applies database migrations, in file name order, and remembers which ones ran.
//
//   DATABASE_URL=... node scripts/migrate.mjs                apply everything that has not run yet
//   DATABASE_URL=... node scripts/migrate.mjs --status       list applied, pending and changed files; changes nothing
//   DATABASE_URL=... node scripts/migrate.mjs --dry-run      say what would run; changes nothing
//   DATABASE_URL=... node scripts/migrate.mjs --baseline     mark every current file as applied WITHOUT running it
//                                                            (only for a database where they were all applied by hand)
//   ... --baseline-through 0910_integration.sql              same, but only files up to and including that one
//
// How it works:
//   - public.schema_migrations(filename primary key, checksum, applied_at) is the record.
//   - Each file runs inside its own transaction together with its record row: a file either fully applies or not at all.
//   - A file that already ran must never change. If its checksum differs, this stops before touching anything and names it.
//   - After the migrations: supabase/post-migrate.sql (permission hardening, safe to repeat), 0900_rls_performance.sql again
//     when new files were applied (it is written to be repeatable and covers policies added by the new files), and
//     supabase/storage.sql when the database has a "storage" schema (a Supabase project; a plain local Postgres has none).
//
// Use the DIRECT connection or the SESSION pooler (port 5432) for this, not the transaction pooler (port 6543).
// The connection string is read from DATABASE_URL only and is never printed.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import postgres from "postgres";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Files that are written to be run again and are re-run after any new migration. */
export const REPEATABLE = ["0900_rls_performance.sql"];
const LOCK_KEY = 4071220; // arbitrary constant: one migration at a time per database

/** Same bytes on every machine: line endings are normalised before hashing so a Windows checkout does not look "changed". */
export function checksum(text) {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
}

/** Every .sql file in the folder, in file name order, with its checksum. */
export function readMigrations(dir) {
  return readdirSync(dir).filter((f) => f.endsWith(".sql")).sort().map((filename) => {
    const sql = readFileSync(path.join(dir, filename), "utf8");
    return { filename, sql, checksum: checksum(sql) };
  });
}

async function ensureTable(sql) {
  await sql.unsafe(`
    create table if not exists public.schema_migrations (
      filename text primary key,
      checksum text not null,
      applied_at timestamptz not null default now()
    );
    alter table public.schema_migrations enable row level security;
    do $$ begin
      if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on public.schema_migrations from anon; end if;
      if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on public.schema_migrations from authenticated; end if;
    end $$;`);
}

async function tableExists(sql) {
  return (await sql`select to_regclass('public.schema_migrations') is not null as ok`)[0].ok;
}

/** Compare the folder with the database. Reads only. */
export async function plan(sql, files) {
  const applied = (await tableExists(sql)) ? await sql`select filename, checksum, applied_at from public.schema_migrations order by filename` : [];
  const byName = new Map(applied.map((r) => [r.filename, r]));
  const changed = files.filter((f) => byName.has(f.filename) && byName.get(f.filename).checksum !== f.checksum).map((f) => f.filename);
  const pending = files.filter((f) => !byName.has(f.filename));
  const missing = applied.filter((r) => !files.some((f) => f.filename === r.filename)).map((r) => r.filename);
  const lastApplied = applied.length ? applied[applied.length - 1].filename : null;
  const outOfOrder = lastApplied ? pending.filter((f) => f.filename < lastApplied).map((f) => f.filename) : [];
  return { applied, pending, changed, missing, outOfOrder };
}

/**
 * The whole job. Returns a report; throws an Error whose message is safe to print when it must stop.
 * `log` receives progress lines.
 */
export async function migrate(sql, opts = {}) {
  const dir = opts.dir ?? path.join(ROOT, "supabase", "migrations");
  const log = opts.log ?? (() => {});
  const files = readMigrations(dir);
  if (!files.length) throw new Error(`No .sql files found in ${dir}`);
  const before = await plan(sql, files);

  if (before.changed.length) {
    throw new Error(
      `Stopped: ${before.changed.length === 1 ? "a migration that already ran has" : "migrations that already ran have"} been edited since:\n` +
      before.changed.map((f) => `  ${f}`).join("\n") +
      `\nNothing was changed. An applied file must never be edited: restore it from git and put the change in a new, higher-numbered file.`);
  }

  if (opts.status || opts.dryRun) {
    return { mode: opts.status ? "status" : "dry-run", applied: before.applied.map((r) => r.filename), pending: before.pending.map((f) => f.filename), changed: [], missing: before.missing, outOfOrder: before.outOfOrder, ran: [] };
  }

  await ensureTable(sql);

  if (opts.baseline || opts.baselineThrough) {
    const through = opts.baselineThrough ?? null;
    if (through && !files.some((f) => f.filename === through)) throw new Error(`--baseline-through: no file named ${through} in ${dir}`);
    const marked = [];
    await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${LOCK_KEY})`;
      for (const f of files) {
        if (through && f.filename > through) continue;
        const r = await tx`insert into public.schema_migrations (filename, checksum) values (${f.filename}, ${f.checksum}) on conflict (filename) do nothing returning filename`;
        if (r.length) marked.push(f.filename);
      }
    });
    marked.forEach((f) => log(`marked as applied (not run): ${f}`));
    return { mode: "baseline", applied: [...before.applied.map((r) => r.filename), ...marked].sort(), pending: [], changed: [], missing: before.missing, outOfOrder: [], ran: [], marked };
  }

  before.outOfOrder.forEach((f) => log(`note: ${f} sorts before files that already ran; applying it now`));
  const ran = [];
  for (const f of before.pending) {
    const did = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${LOCK_KEY})`;
      // someone else may have applied it while we waited for the lock
      if ((await tx`select 1 from public.schema_migrations where filename = ${f.filename}`).length) return false;
      try { await tx.unsafe(f.sql); }
      catch (e) { throw new Error(`${f.filename} failed and was rolled back: ${e.message}${e.position ? ` (at character ${e.position})` : ""}\nEarlier files stay applied. Later files were not run.`); }
      await tx`insert into public.schema_migrations (filename, checksum) values (${f.filename}, ${f.checksum})`;
      return true;
    });
    if (did) { ran.push(f.filename); log(`applied ${f.filename}`); }
  }

  // Repeatable files: run again when something new was applied after them (they cover policies added by the new files).
  const repeated = [];
  for (const name of REPEATABLE) {
    const f = files.find((x) => x.filename === name);
    if (!f || ran.includes(name) || !ran.length) continue;
    await sql.begin(async (tx) => { await tx`select pg_advisory_xact_lock(${LOCK_KEY})`; await tx.unsafe(f.sql); });
    repeated.push(name); log(`re-ran ${name} (repeatable)`);
  }

  const extras = [];
  const post = opts.postFile === undefined ? path.join(ROOT, "supabase", "post-migrate.sql") : opts.postFile;
  if (post && existsSync(post)) {
    await sql.begin((tx) => tx.unsafe(readFileSync(post, "utf8")));
    extras.push(path.basename(post)); log(`ran ${path.basename(post)}`);
  }
  const storage = opts.storageFile === undefined ? path.join(ROOT, "supabase", "storage.sql") : opts.storageFile;
  if (storage && existsSync(storage)) {
    if ((await sql`select 1 from information_schema.schemata where schema_name = 'storage'`).length) {
      await sql.begin((tx) => tx.unsafe(readFileSync(storage, "utf8")));
      extras.push(path.basename(storage)); log(`ran ${path.basename(storage)} (private file bucket)`);
    } else log(`skipped ${path.basename(storage)}: this database has no "storage" schema (not a Supabase project)`);
  }
  return { mode: "apply", applied: [...before.applied.map((r) => r.filename), ...ran].sort(), pending: [], changed: [], missing: before.missing, outOfOrder: before.outOfOrder, ran, repeated, extras };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--status") o.status = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--baseline") o.baseline = true;
    else if (a === "--baseline-through") o.baselineThrough = argv[++i];
    else if (a === "--dir") o.dir = path.resolve(argv[++i]);
    else if (a === "--quiet") o.quiet = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`Unknown option ${a}. Try --help.`);
  }
  return o;
}

async function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (o.help) { console.log("Usage: DATABASE_URL=... node scripts/migrate.mjs [--status | --dry-run | --baseline | --baseline-through <file>] [--dir <folder>] [--quiet]"); return; }
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("DATABASE_URL is not set. Put the direct (or session pooler) connection string in the environment; do not pass it as an argument."); process.exit(2); }
  if (/:6543(\/|\?|$)/.test(url)) console.error("Warning: port 6543 is Supabase's transaction pooler. Migrations should use the direct connection or the session pooler (port 5432).");
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {}, connect_timeout: 20 });
  try {
    const r = await migrate(sql, { ...o, log: o.quiet ? () => {} : (m) => console.log(m) });
    if (r.mode === "status" || r.mode === "dry-run") {
      console.log(`${r.applied.length} applied, ${r.pending.length} pending.`);
      r.pending.forEach((f) => console.log(`${r.mode === "dry-run" ? "would apply" : "pending"}: ${f}`));
      r.outOfOrder.forEach((f) => console.log(`note: ${f} sorts before files that already ran`));
      r.missing.forEach((f) => console.log(`note: ${f} is recorded as applied but is not in the folder`));
      if (r.mode === "dry-run") console.log("Dry run: nothing was changed.");
    } else if (r.mode === "baseline") {
      console.log(`Baseline: ${r.marked.length} file(s) marked as applied without running. ${r.applied.length} recorded in total.`);
    } else if (!o.quiet) {
      console.log(r.ran.length ? `Done: ${r.ran.length} migration(s) applied. ${r.applied.length} recorded in total.` : `Up to date: nothing to apply. ${r.applied.length} recorded.`);
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
