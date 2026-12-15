#!/usr/bin/env node
// Check an environment against a backup folder. Changes nothing. The same check runs at the end of every restore,
// and in the app under Import & Export, "Check my backup".
//
//   node tools/backup/verify.mjs --backup <folder> --database-url <url> --storage-dir <folder>
//   SUPABASE_SECRET_KEY=... node tools/backup/verify.mjs --backup <folder> --database-url <url> --supabase-url https://<ref>.supabase.co
//
// It compares: every table's row count and checksum; every photo, receipt and label row's file (present, same SHA-256);
// every item's photos, shelf, product, size, purchase and cost status; every sale's item, order, refunds and profit;
// the report totals recorded at backup time (all time and the last three calendar months); the change history's size
// and its oldest and newest entries; settings; and the counters. Exit codes: 0 pass, 2 differences found, 1 could not run.
import { args, describeTarget, loadLib, safeUrl } from "./lib/cli.mjs";

const a = args(process.argv.slice(2));
async function main() {
  if (a.help || !a.backup) { const { readFileSync } = await import("node:fs"); console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n")); return a.help ? 0 : 1; }
  const lib = await loadLib();
  const t = describeTarget(a, lib);
  console.log(`Backup:  ${a.backup}`);
  console.log(`Target:  ${safeUrl(t.databaseUrl)} with ${t.store.describe}`);
  const sql = lib.connect(t.databaseUrl);
  const reader = await lib.folderReader(String(a.backup));
  const started = Date.now();
  try {
    const folder = await lib.checkBackupFolder(reader, { manifest_sha256: reader.info.manifest_sha256 });
    if (!folder.ok) {
      console.log(`Backup folder check: FAIL\n  - ${folder.problems.join("\n  - ")}`);
      console.log("The backup folder itself is damaged, so comparing an environment against it would mean nothing.");
      return 2;
    }
    console.log(`Backup folder check: pass (${folder.tables} tables, ${folder.files} files, ${folder.bytes.toLocaleString("en-US")} bytes match their checksums)`);
    const report = await lib.verifyEnvironment({ sql, store: t.store }, reader);
    console.log(lib.reportText(report, "Environment check"));
    console.log(`Checked in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    return report.ok ? 0 : 2;
  } catch (e) { console.error(`COULD NOT RUN THE CHECK: ${e?.message ?? e}`); return 1; } finally { reader.close(); await sql.end({ timeout: 5 }); }
}
main().then((code) => { process.exitCode = code; });
