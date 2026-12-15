#!/usr/bin/env node
// Off-site backup: download a complete Resale Studio backup (database and every stored file), check every checksum,
// and keep a set of dated copies. Needs Node 18 or newer and nothing else: no npm install.
//
//   node tools/backup/pull.mjs --url https://your-app.example --token-file ~/.resale-backup-token --dest ~/ResaleBackups
//
// Options (environment variable in brackets):
//   --url <address>         the app's address                      [RESALE_BACKUP_URL]
//   --token <token>         the backup token from Import & Export   [RESALE_BACKUP_TOKEN]
//   --token-file <path>     read the token from a file instead (safer: it stays out of the process list)
//   --dest <folder>         where dated backup folders are kept     [RESALE_BACKUP_DEST]
//   --keep-daily 7  --keep-weekly 5  --keep-monthly 12              how many dated copies to keep
//   --no-prune              keep everything
//   --check <folder>        do not download: re-check an existing backup folder against its checksums
//
// Exit codes: 0 complete and verified. 1 failed (nothing was pruned). 3 complete, but some stored files could not be
// read on the server and are therefore not in the backup (listed in the output).
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileSource, openZip } from "./lib/zip.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const mb = (n) => `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)} MB`;
const expand = (p) => (p && p.startsWith("~") ? path.join(homedir(), p.slice(1)) : p);

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const [k, v] = a.slice(2).split("=", 2);
    if (v !== undefined) out[k] = v;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out[k] = argv[++i];
    else out[k] = true;
  }
  return out;
}

/** Check a backup folder against its own manifests. Returns the problems found (empty when everything matches). */
export function checkFolder(dir, log = () => {}) {
  const problems = [], warnings = [];
  const info = JSON.parse(readFileSync(path.join(dir, "backup.json"), "utf8"));
  let files = 0, fileBytes = 0, rows = 0;
  const filesText = readFileSync(path.join(dir, "files-manifest.ndjson"), "utf8");
  if (info.files_manifest_sha256 && sha256(filesText) !== info.files_manifest_sha256) problems.push("files-manifest.ndjson does not match its recorded checksum");
  const list = filesText.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const byPart = new Map();
  for (const f of list) { if (!byPart.has(f.part)) byPart.set(f.part, []); byPart.get(f.part).push(f); }
  for (const p of info.parts) {
    const file = path.join(dir, p.file);
    if (!existsSync(file)) { problems.push(`${p.file} is missing`); continue; }
    if (statSync(file).size !== p.bytes) { problems.push(`${p.file} is ${statSync(file).size} bytes, expected ${p.bytes}`); continue; }
    let zip;
    const before = problems.length;
    const verdict = () => (problems.length === before ? "checksums match" : `${problems.length - before} PROBLEM(S), listed below`);
    try { zip = openZip(fileSource(file)); } catch (e) { problems.push(`${p.file}: ${e.message}`); continue; }
    try {
      if (p.kind === "database") {
        const text = zip.read("manifest.json").toString("utf8");
        if (info.manifest_sha256 && sha256(text) !== info.manifest_sha256) problems.push("manifest.json does not match the checksum the server recorded for this backup");
        const m = JSON.parse(text);
        for (const t of m.tables) {
          const buf = zip.read(t.file);
          if (sha256(buf) !== t.sha256) problems.push(`${t.file}: contents do not match the manifest checksum`);
          rows += t.rows;
        }
        for (const c of [m.checks.items, m.checks.sales]) if (sha256(zip.read(c.file)) !== c.sha256) problems.push(`${c.file}: contents do not match the manifest checksum`);
        const planned = zip.read(m.files.file).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
        const have = new Set(list.map((f) => f.path));
        for (const f of planned) if (!have.has(f.path)) problems.push(`${f.path}: planned for this backup but not in the files manifest`);
        if (m.orphans.rows_without_files) warnings.push(`${m.orphans.rows_without_files} record(s) point to a file that was already missing from storage (see orphans.json in the database part)`);
        log(`  ${p.file}: ${m.tables.length} tables, ${rows.toLocaleString("en-US")} rows, ${verdict()}`);
      } else {
        const sent = new Map(JSON.parse(zip.read("part.json").toString("utf8")).map((r) => [r.path, r]));
        let n = 0;
        for (const f of byPart.get(p.part) ?? []) {
          if (f.missing) { warnings.push(`${f.path}: could not be read from storage on the server, so it is NOT in this backup`); continue; }
          if (!zip.has(`files/${f.path}`)) { problems.push(`${f.path}: missing from ${p.file}`); continue; }
          const data = zip.read(`files/${f.path}`);
          if (sha256(data) !== f.sha256) problems.push(`${f.path}: contents do not match the files manifest checksum`);
          else if (sent.get(f.path)?.sha256 !== f.sha256) problems.push(`${f.path}: the part's own list disagrees with the files manifest`);
          if (f.changed_from) warnings.push(`${f.path}: its contents changed since an earlier backup (stored files should never change)`);
          n++; files++; fileBytes += data.length;
        }
        log(`  ${p.file}: ${n} files, ${verdict()}`);
      }
    } catch (e) { problems.push(`${p.file}: ${e.message}`); } finally { zip.close(); }
  }
  for (const part of byPart.keys()) if (!info.parts.some((p) => p.part === part)) problems.push(`the files manifest refers to part ${part}, which was not downloaded`);
  return { problems, warnings, files, fileBytes, rows, info };
}

/** Which dated folders to keep: the newest of each of the last N days, weeks and months that have a backup. */
export function retention(folders, keep) {
  // folder names start with YYYY-MM-DD_HHMMSS, so they sort by time
  const sorted = [...folders].sort().reverse();
  const keepSet = new Set();
  const pick = (keyOf, n) => { const seen = new Set(); for (const f of sorted) { const k = keyOf(f); if (seen.has(k)) continue; if (seen.size >= n) break; seen.add(k); keepSet.add(f); } };
  const day = (f) => f.slice(0, 10);
  const week = (f) => { // ISO week
    const d = new Date(`${f.slice(0, 10)}T12:00:00Z`); const dow = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - dow + 3);
    const first = new Date(Date.UTC(d.getUTCFullYear(), 0, 4)); return `${d.getUTCFullYear()}-W${1 + Math.round(((d - first) / 86400000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7)}`;
  };
  pick(day, keep.daily); pick(week, keep.weekly); pick((f) => f.slice(0, 7), keep.monthly);
  if (sorted[0]) keepSet.add(sorted[0]);
  return { keep: sorted.filter((f) => keepSet.has(f)), remove: sorted.filter((f) => !keepSet.has(f)) };
}

async function main() {
  const a = args(process.argv.slice(2));
  const log = (...x) => console.log(...x);
  if (a.help || a.h) { log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n")); return 0; }

  if (a.check) {
    const dir = expand(String(a.check));
    log(`Checking ${dir}`);
    const r = checkFolder(dir, log);
    for (const w of r.warnings) log(`WARNING: ${w}`);
    for (const p of r.problems) log(`PROBLEM: ${p}`);
    log(r.problems.length ? `FAIL: ${r.problems.length} problem(s). Do not rely on this copy.` : `PASS: ${r.rows.toLocaleString("en-US")} rows and ${r.files} stored files (${mb(r.fileBytes)}) match their checksums.`);
    return r.problems.length ? 1 : r.warnings.some((w) => w.includes("NOT in this backup")) ? 3 : 0;
  }

  const url = String(a.url ?? process.env.RESALE_BACKUP_URL ?? "").replace(/\/+$/, "");
  const token = (a["token-file"] ? readFileSync(expand(String(a["token-file"])), "utf8") : String(a.token ?? process.env.RESALE_BACKUP_TOKEN ?? "")).trim();
  const dest = expand(String(a.dest ?? process.env.RESALE_BACKUP_DEST ?? ""));
  if (!url || !token || !dest) { console.error("Needs --url, --token (or --token-file) and --dest. Run with --help for details."); return 1; }
  const keep = { daily: Number(a["keep-daily"] ?? 7), weekly: Number(a["keep-weekly"] ?? 5), monthly: Number(a["keep-monthly"] ?? 12) };
  if (Object.values(keep).some((n) => !Number.isInteger(n) || n < 0)) { console.error("The --keep numbers must be whole numbers, 0 or more."); return 1; }
  const started = Date.now();

  const call = async (p, init = {}) => {
    const res = await fetch(`${url}${p}`, { ...init, redirect: "manual", headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
    if (res.status >= 300 && res.status < 400) throw new Error(`${p} answered with a redirect to ${res.headers.get("location")}. The site is sending this request to the sign-in page: /api/backup must be let through the sign-in gate (see docs/09-backup-and-recovery.md).`);
    if (!res.ok) throw new Error(`${p} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  };

  mkdirSync(dest, { recursive: true });
  log(`Starting a backup run on ${url}`);
  const run = (await (await call("/api/backup/runs", { method: "POST" })).json()).run;
  log(`Run ${run.id}: ${run.parts} part(s), ${run.file_count} stored file(s), about ${mb(run.file_bytes)} of files`);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/^(\d{4})(\d{2})(\d{2})T(\d{6}).*$/, "$1-$2-$3_$4");
  const work = path.join(dest, `.incoming-${stamp}-${run.id.slice(0, 8)}`);
  mkdirSync(work, { recursive: true });
  const parts = [];
  try {
    for (const p of run.part_list) {
      const file = `part-${String(p.part).padStart(3, "0")}-${p.kind}.zip`;
      const res = await call(`/api/backup/runs/${run.id}/parts/${p.part}`);
      const hash = createHash("sha256"); let bytes = 0;
      const out = createWriteStream(path.join(work, file));
      // written to disk as it arrives: a part is never held in memory
      for await (const chunk of res.body) { hash.update(chunk); bytes += chunk.length; if (!out.write(chunk)) await new Promise((r) => out.once("drain", r)); }
      await new Promise((resolve, reject) => { out.on("error", reject); out.end(resolve); });
      parts.push({ part: p.part, kind: p.kind, file, bytes, sha256: hash.digest("hex") });
      log(`  downloaded ${file} (${mb(bytes)})`);
    }
    const fm = await call(`/api/backup/runs/${run.id}/files-manifest`);
    const filesText = await fm.text();
    const filesSha = fm.headers.get("x-backup-files-manifest-sha256") ?? "";
    if (sha256(filesText) !== filesSha) throw new Error("the files manifest arrived damaged (its checksum does not match). Run again.");
    writeFileSync(path.join(work, "files-manifest.ndjson"), filesText);
    const final = (await (await call(`/api/backup/runs/${run.id}`)).json()).run;
    if (final.status !== "complete") throw new Error(`the server reports this run as ${final.status}, not complete`);
    const info = { run_id: run.id, pulled_at: new Date().toISOString(), app_url: url, manifest_sha256: final.manifest_sha256, files_manifest_sha256: filesSha, parts, verified: false };
    writeFileSync(path.join(work, "backup.json"), JSON.stringify(info, null, 1));

    log("Checking every checksum...");
    const r = checkFolder(work, log);
    for (const w of r.warnings) log(`WARNING: ${w}`);
    if (r.problems.length) { for (const p of r.problems) console.error(`PROBLEM: ${p}`); throw new Error(`${r.problems.length} checksum problem(s). This download was not kept as a good backup, and no older backup was removed.`); }
    writeFileSync(path.join(work, "backup.json"), JSON.stringify({ ...info, verified: true, verified_at: new Date().toISOString(), rows: r.rows, files: r.files, file_bytes: r.fileBytes, warnings: r.warnings }, null, 1));
    const name = `${stamp}_${run.id.slice(0, 8)}`;
    renameSync(work, path.join(dest, name));
    const total = parts.reduce((s, p) => s + p.bytes, 0) + Buffer.byteLength(filesText);
    log(`Backup complete and verified: ${path.join(dest, name)}`);
    log(`  ${r.rows.toLocaleString("en-US")} database rows, ${r.files} stored files, ${mb(total)} on disk, ${((Date.now() - started) / 1000).toFixed(1)} s`);

    if (!a["no-prune"]) {
      const folders = readdirSync(dest).filter((f) => /^\d{4}-\d{2}-\d{2}_\d{6}_[0-9a-f]{8}$/.test(f) && existsSync(path.join(dest, f, "backup.json")));
      const plan = retention(folders, keep);
      for (const f of plan.remove) { rmSync(path.join(dest, f), { recursive: true, force: true }); log(`  removed older copy ${f}`); }
      log(`  keeping ${plan.keep.length} dated cop${plan.keep.length === 1 ? "y" : "ies"} (daily ${keep.daily}, weekly ${keep.weekly}, monthly ${keep.monthly})`);
    }
    return r.warnings.some((w) => w.includes("NOT in this backup")) ? 3 : 0;
  } catch (e) {
    console.error(`BACKUP FAILED: ${e.message}`);
    console.error(`The partial download is in ${work} (safe to delete). Older backups were left alone.`);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("pull.mjs")) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`BACKUP FAILED: ${e.message}`); process.exitCode = 1; });
}
