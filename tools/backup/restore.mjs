#!/usr/bin/env node
// Restore a verified Resale Studio backup folder into a target environment, then check the result.
//
//   Local practice target:
//     node tools/backup/restore.mjs --backup ~/ResaleBackups/2026-12-15_101500_ab12cd34 \
//       --database-url postgres://postgres@127.0.0.1:54329/restore_practice --storage-dir /tmp/restore-practice-files \
//       --environment development
//
//   Supabase development project:
//     SUPABASE_SECRET_KEY=... node tools/backup/restore.mjs --backup <folder> \
//       --database-url "postgresql://postgres:<password>@db.<ref>.supabase.co:5432/postgres" \
//       --supabase-url https://<ref>.supabase.co --environment development
//
// Flags:
//   --backup <folder>            a folder made by pull.mjs (it is re-checked against its checksums first)
//   --database-url <url>         the target database, direct or session connection (port 5432)   [DATABASE_URL]
//   --storage-dir <folder>       local file storage, OR
//   --supabase-url <url>         the target project, with --supabase-secret-key <key>            [SUPABASE_URL, SUPABASE_SECRET_KEY]
//   --bucket <name>              storage bucket (default: private)
//   --environment development|production    what the target is. Required. Written to the target's settings.
//   --wipe-development           replace the data in a target that is not empty. Refused for a target flagged production.
//                                You are asked to type the target's project ref (for a local target: the database name).
//   --trigger-mode auto|replica|alter       how history-writing triggers are switched off while loading (default auto)
//   --skip-migrations            do not apply migrations first
//
// Exit codes: 0 restored and verified with no differences. 1 refused or failed. 2 restored, but verify found differences.
import { createInterface } from "node:readline";
import { args, describeTarget, loadLib, root, safeUrl } from "./lib/cli.mjs";

const a = args(process.argv.slice(2));
const log = (line) => console.log(line);

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await new Promise((resolve) => { rl.question(question, resolve); rl.once("close", () => resolve("")); })).trim(); } finally { rl.close(); }
}

async function main() {
  if (a.help || !a.backup) { const { readFileSync } = await import("node:fs"); console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n")); return a.help ? 0 : 1; }
  const lib = await loadLib();
  const t = describeTarget(a, lib);
  const environment = String(a.environment ?? "");
  log(`Backup:  ${a.backup}`);
  log(`Target:  ${safeUrl(t.databaseUrl)} with ${t.store.describe}`);
  const sql = lib.connect(t.databaseUrl);
  const reader = await lib.folderReader(String(a.backup));
  try {
    // Look before touching anything: a target that holds data is refused (or confirmed) before migrations or any other change.
    const target = { sql, store: t.store, auth: t.auth, ref: t.ref };
    const state = await lib.inspectTarget(target);
    const holds = Object.keys(state.businessRows).length > 0;
    const described = `${Object.entries(state.businessRows).map(([k, v]) => `${k} ${v}`).join(", ") || "no business rows"}; ${state.storedFiles.length} stored files`;
    if (state.environment === "production" && (holds || state.storedFiles.length)) { console.error('REFUSED: the target is flagged as production (settings key "environment") and holds data. This tool never replaces a production database. Nothing was changed.'); return 1; }
    if (holds && !a["wipe-development"]) { console.error(`REFUSED: The target is not empty (${described}). Restoring would replace it. If this is a development environment and that is what you want, run again with --wipe-development. Nothing was changed.`); return 1; }
    if (environment !== "development" && environment !== "production") { console.error("REFUSED: Say what the target is: --environment development or --environment production. Nothing was changed."); return 1; }
    let typedRef = null;
    if (a["wipe-development"] && (holds || state.storedFiles.length)) {
      if (environment !== "development") { console.error("REFUSED: --wipe-development only works together with --environment development. Nothing was changed."); return 1; }
      log(`The target holds data: ${described}.`);
      typedRef = typeof a["confirm-ref"] === "string" ? a["confirm-ref"] : await ask(`This will REPLACE everything in the target. Type the target's ${t.local ? "database name" : "project ref"} to go ahead: `);
      if (!process.stdin.isTTY) log("");
      if (typedRef !== t.ref) { console.error(`REFUSED: What was typed does not match the target's ${t.local ? "database name" : "project ref"}. Nothing was changed.`); return 1; }
    }
    // ...and the backup itself is checked before the target is prepared in any way
    log(`Checking ${reader.describe} against its checksums...`);
    const folder = await lib.checkBackupFolder(reader, { manifest_sha256: reader.info.manifest_sha256 });
    if (!folder.ok) { console.error(`REFUSED: This backup did not pass its own checks, so nothing was restored and the target was not touched:\n  - ${folder.problems.slice(0, 20).join("\n  - ")}`); return 1; }
    log(`  ok: ${folder.tables} tables, ${folder.files} files, ${folder.bytes.toLocaleString("en-US")} bytes of stored files`);
    if (t.local) await lib.ensureLocalAuth(sql);
    if (!a["skip-migrations"]) await lib.applyMigrations(sql, { root, databaseUrl: t.databaseUrl, log });
    const r = await lib.restoreBackup(reader, target, { environment, wipeDevelopment: !!a["wipe-development"], typedRef, triggerMode: a["trigger-mode"] ? String(a["trigger-mode"]) : "auto", folderChecked: true, log });
    log("");
    log(lib.reportText(r.report, "Restore check"));
    log("");
    log(`Restored ${r.tables} tables (${r.rows.toLocaleString("en-US")} rows) and ${r.files} files (${r.fileBytes.toLocaleString("en-US")} bytes) in ${(r.ms.total / 1000).toFixed(1)} s`);
    log(`  timing: check backup ${(r.ms.check / 1000).toFixed(1)} s, files ${(r.ms.files / 1000).toFixed(1)} s, database ${(r.ms.database / 1000).toFixed(1)} s, sign-ins ${(r.ms.signIns / 1000).toFixed(1)} s, verify ${(r.ms.verify / 1000).toFixed(1)} s`);
    log(`  triggers were switched off with: ${r.triggerMode === "replica" ? "session_replication_role = replica" : "ALTER TABLE ... DISABLE TRIGGER USER"}`);
    if (r.signIns.created.length) {
      log("");
      log(`NEXT STEP: ${r.signIns.created.length} sign-in(s) were created without a password: ${r.signIns.created.join(", ")}`);
      log(t.local ? "  Local target: set a password with scripts/dev-user.sh, or sign-in will not work." : "  Send each person a password reset from Supabase (Authentication, Users, the three dots, Send password recovery), or have them use \"Forgot password\" on the sign-in page.");
    }
    return r.report.ok ? 0 : 2;
  } catch (e) {
    if (e?.name === "RestoreRefused") { console.error(`REFUSED: ${e.message}`); return 1; }
    console.error(`RESTORE FAILED: ${e?.message ?? e}`);
    console.error("If this happened while loading the database, that step is one transaction: the target's database is as it was before. Files already uploaded are harmless and are reused on the next run.");
    return 1;
  } finally { reader.close(); await sql.end({ timeout: 5 }); }
}
main().then((code) => { process.exitCode = code; });
