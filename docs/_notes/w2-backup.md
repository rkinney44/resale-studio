# Wave 2: backup, recovery and imports

Written 2026-12-15. Labels used here: **Tested** = run on this machine against real local Postgres databases and real files on disk. **Built, not yet run** = needs a real service or a browser. **Not built**.

Nothing in this note was run against Supabase, Vercel or GitHub. No page was opened in a browser (no dev server is allowed in this wave).

## Verdict

| Deliverable | Status |
|---|---|
| Full backup of database and every stored file, in parts, with checksums | Tested locally, over real HTTP through the app's own route handlers |
| A real restore into a completely separate environment, with an automated association check | Tested locally: succeeded, zero differences, three times in the automated test and once by hand |
| Corruption caught (one file, one row) | Tested, both in a copy of the backup and in the restored environment |
| Restore into a real Supabase development project | Built, not yet run. Exact commands are in `docs/09-backup-and-recovery.md`. |
| Scheduled off-site pull (launchd, Task Scheduler, GitHub Actions) | Tool tested locally. Schedules and the workflow: Built, not yet run. |
| The token reaching `/api/backup` on the deployed site | Built, not yet run, and **blocked** until `src/proxy.ts` lets that path through (request 1 below) |
| Full backup card, token controls, "Check my backup", the changed import wizard on screen | Built, not yet run. Type-checked and linted only. |
| Import changes (rollback, review queue, look-alike rows, large files, item-number race) | Tested (`tests/imports.test.ts`, 29 tests) |

## Files

New:

- `src/server/backup.ts`: storage listing for both modes, file inventory and orphan report, run planning, database part, file parts, finish, token, `backupStatus(tx)`, backup readers, folder check, verify.
- `tools/backup/lib/restore.ts`: restore logic (shared by the command-line tool and the test).
- `tools/backup/lib/zip.mjs`: small zip reader with no dependencies. `tools/backup/lib/cli.mjs`: argument handling.
- `tools/backup/pull.mjs`, `tools/backup/restore.mjs`, `tools/backup/verify.mjs`.
- `tools/backup/local-serve.ts`: serves the real `/api/backup` handlers over HTTP without the app, for practice runs and the test. Token sign-in only.
- `tools/backup/github-workflow-backup.yml`: scheduled workflow with encrypted artifacts. Not installed.
- `src/app/api/backup/_lib.ts`, `runs/route.ts`, `runs/[id]/route.ts`, `runs/[id]/parts/[part]/route.ts`, `runs/[id]/files-manifest/route.ts`.
- `src/app/api/data/stream.ts`: the streaming helper, moved out of `_lib.ts` so the backup routes load no sign-in code. `_lib.ts` re-exports it.
- `src/app/(app)/data/_ui/full-backup.tsx`.
- `supabase/migrations/0260_backup.sql`.
- `tests/backup.test.ts` (17 tests).

Changed: `src/server/imports.ts`, `src/server/exports.ts`, `src/app/(app)/data/page.tsx`, `actions.ts`, `import/[kind]/wizard.tsx`, `imports/[id]/page.tsx`, `src/app/api/data/_lib.ts`, `src/app/api/data/export/complete/route.ts`, `tests/imports.test.ts`, `tests/exports.test.ts`, `docs/09-backup-and-recovery.md`, `docs/06-data-import-export.md`.

## Migration `0260_backup.sql`

Additive, safe to run twice (run twice on a scratch database before saving). Applied to `resale_dev`.

- `backup_runs`, `backup_run_parts`, `backup_files`. Row level security on. Read: owner only. Written only by the server's privileged connection.
- `app.last_full_backup()`: one date, for any active team member, so Home can show it.
- Trigger `settings_backup_guard`: only the owner (or the server itself) may write the settings keys `backup_token` and `environment`. Settings are otherwise writable by partners, and one of these keys grants read access to everything.
- `app.claim_item_number(bigint)`: claims a hand-written item number without ever moving the counter backwards.

**The file was edited once after it was first saved** (to add `app.claim_item_number`). The migration runner refuses a file whose checksum changed after it ran. `resale_dev` had no `schema_migrations` table when I applied it by hand with `psql`, so nothing recorded the old checksum there. If any other database recorded the first version, it needs `--baseline` for that file. I know of none.

## Design decisions

1. **Backups read with the privileged connection (`asService`), after an owner or token check.** CONVENTIONS.md reserves `asService` for sign-in plumbing, invitations and scheduled jobs. I extended it to backups on purpose. Other modules added tables whose rows belong to one person each (`push_subscriptions`, `idempotency_keys`, audience-scoped `notifications`), which even the owner's sign-in cannot read in full. A backup made under row level security would be silently incomplete. This also broke the older "Download all my data" for the owner (its manifest said `complete: false`), so the owner's download of that zip now uses the same privileged path. Everyone else still gets only what their own sign-in can read.
2. **One JSON line per row, written by Postgres (`to_jsonb`), in primary key order, times in UTC.** The same rows give the same bytes on any server, so a per-table SHA-256 means something, and verify can re-dump a restored table and compare checksums.
3. **Stored files never change once written**, so `backup_files` remembers each path's checksum. A later backup that finds different bytes at the same path says so (Tested).
4. **Orphan files are backed up and flagged.** Upload scratch files (`uploads/tmp/`, `tmp/`) are left out.
5. **File columns are found by name**: any text column called `storage_path`, `path` or ending in `_path`. That picked up `photos.display_path`, added by another agent mid-wave, with no change here. A file referenced some other way is still backed up, as an orphan.
6. **Sign-ins are re-created with their original ids**, so every `created_by` and `user_id` stays valid. The older written procedure changed `profiles.user_id` to a new id, which would have detached everything else that person had touched.
7. **`schema_migrations` is in the backup but is never restored or compared.** It records which migration files ran in that database. Loading the source's record into a target would make the runner believe the wrong files had run. The same table is now left out of the older data download, whose `restore.sql` would have overwritten it.
8. **The backup's own bookkeeping tables are restored but not compared.** They change while the parts are being downloaded, after the snapshot. Otherwise "Check my backup" straight after a backup would always report a difference about the backup itself.
9. **A restored copy is given its own identity.** `environment` is set to what the operator states (required, no default), and a development target loses the backup token, so a copy of production does not accept production's token. Verify reports these two settings as expected differences.
10. **Large imports run in steps, each its own transaction, not one long transaction.** Reason: a 25,000 row import took 202 s here on local Postgres. On the host every query crosses a network and one request is time-limited, so a single long transaction could be cut off with nothing to show for it. Each step (up to 2,500 rows, or 40 s) lands whole or not at all and records where it stopped. "All or nothing per import" is kept by the existing rollback: an unfinished import shows as "Not finished" and can be finished (import the same file again) or rolled back as one. The cost: rows from finished steps are visible before the last step runs.

## Research

Read 2026-12-15:

- https://supabase.com/docs/guides/platform/backups : daily backups for Pro, Team and Enterprise (7, 14, up to 30 days of retention as listed there); the page does not say Free projects get them and recommends regular exports; PITR is a paid add-on with 7, 14 or 28 day retention options and replaces daily backups when enabled; the project is inaccessible during a restore; database backups do not include Storage objects; deleting a project removes its backups. Plan-dependent, so the docs say "check current terms".
- https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore : Supabase's own restore command runs `SET session_replication_role = replica` over the project's connection string, and says this disables triggers during the migration. So the setting is documented as usable there. It also says storage objects are not copied by a database restore.
- https://docs.pgedge.com/supautils/v3-2-2/features/ (a mirror of the supautils extension's documentation): `session_replication_role` is normally superuser-only, and supautils can allow a privileged role to set it through `supautils.privileged_role_allowed_configs`.

I found no Supabase page that states, in so many words, that the hosted `postgres` role may set it on every project. The tool therefore tries it and falls back automatically to `alter table ... disable trigger user`. Both paths are tested, including the fallback as a role with no superuser rights that Postgres really refused the setting for.

## THE PRACTICE RESTORE

### By the automated test

`RS_TEST_DB_SUFFIX=_w2b npx vitest run tests/backup.test.ts`

```
 Test Files  1 passed (1)
      Tests  17 passed (17)
   Duration  17.83s
```

What it does: builds a studio with the app's own functions (a purchase with landed cost allocated across 100 items, 133 items in all, 6 shelves, 30 photos saved through `savePhoto` including one of 3.4 MB, AI copies, a HEIC photo with a display copy, a receipt and an invoice through `putFile` and `registerDocument`, 12 sales, a partial refund, a full refund with restock, a write-off, single listings and a listing covering three items, an order with a shipping label through `attachLabel`, an inventory import, settings changes, a stored file with no record, a record with no file, an upload in flight). It starts an HTTP server on the real route handlers, runs `node tools/backup/pull.mjs` as a child process, restores into a second database and a second storage folder, and verifies.

Timings and sizes from that run:

```
pull (backup over HTTP + checksum check): 0.8 s
backup size on disk: 4.86 MB in 5 parts (812 database rows, 42 stored files, 4.78 MB of files)
restore into a fresh database and folder: 0.4 s (check backup 10 ms, files 92 ms, database 166 ms, sign-ins 3 ms, verify 151 ms); 793 rows in 57 tables, 42 files, 4.78 MB
second restore (wipe-development, ALTER TABLE ... DISABLE TRIGGER USER path): 0.4 s
third restore (non-superuser role, automatic fallback to ALTER TABLE): 0.5 s
```

The restore log and report from that run (real output, written by the test to a file):

```
Checking backup folder /tmp/rs-backup-test-backup/pulled/2026-12-15_194349_cc4048cd against its checksums...
  ok: 58 tables, 42 files, 4,778,893 bytes of stored files
Uploading 42 stored files to folder /tmp/rs-backup-test-backup/target-storage...
  42 uploaded (4,778,893 bytes)
Loading 57 tables (history-writing triggers off using session_replication_role = replica)...
  793 rows loaded; counters set: audit_log_id_seq -> 309, import_batch_entities_id_seq -> 5, item_movements_id_seq -> 92, item_seq -> 133, lot_seq -> 1, product_seq -> 3
Sign-ins: 3 created, 0 already there, 1 not re-created (inventory_assistant-4xxs2c@example.test (turned off))
Verifying the restored environment against the backup...

Restore check: PASS
  [pass] Every table has the same rows (54 tables, 787 rows compared by count and SHA-256; the backup's own bookkeeping and the migration record are not compared)
  [pass] Every item keeps its photos, shelf, product, size, purchase and cost status (133 items compared)
  [pass] Every sale keeps its item, order, refunds and computed profit (12 sales compared, profit taken from v_sale_profit)
  [pass] Report totals match the figures recorded at backup time (all time, December 2026, November 2026, October 2026)
  [pass] Change history is complete (309 entries, oldest and newest compared)
  [pass] Settings match (expected differences (these describe the environment, not the business): setting backup_token: in the backup, missing here | setting environment: value is "development", backup has "production")
  [pass] Counters continue after the highest restored number (11 counters; next item number will be 134)
  [pass] Every photo, receipt and label row points to its file (35 rows that point to files, 42 stored files, 1 already without a file when the backup was made (unchanged))
  [pass] Every stored file has exactly the bytes in the backup (42 files, 4,778,893 bytes read and checked by SHA-256)
No differences found.
```

The test also checks the associations independently of the verify tool (SHA-256 of the restored 3.4 MB photo, receipt and label; the photo's item, cost and sale; the receipt's purchase and its items' costs adding up; the label's order and sale; the take-down to-do; the audit log row count and highest id equal to the source; movement history equal). It then signs in as the owner in the restored copy under row level security, creates items and a sale, and confirms the next item number is one past the highest restored number.

Corruption, from the same run. One bit of the 3.4 MB photo flipped in the restored storage, and one sale's price changed without an audit entry:

```
Environment check: FAIL
  [FAIL] Every table has the same rows (54 tables, 787 rows compared by count and SHA-256; the backup's own bookkeeping and the migration record are not compared)
         - sales row ddb665b1-1e4b-44d7-bd22-3673c281f8b6: gross_cents is 3500, backup has 3400
  [pass] Every item keeps its photos, shelf, product, size, purchase and cost status (133 items compared)
  [FAIL] Every sale keeps its item, order, refunds and computed profit (12 sales compared, profit taken from v_sale_profit)
         - sale ddb665b1-1e4b-44d7-bd22-3673c281f8b6: profit.gross_cents is 3500, backup has 3400; profit.profit_cents is 2223, backup has 2123; profit.net_revenue_cents is 4099, backup has 3999
  [FAIL] Report totals match the figures recorded at backup time (all time, December 2026, November 2026, October 2026)
         - all time: grossSalesCents is 63600, backup has 63500
         - all time: revenueCents is 63692, backup has 63592
         - all time: grossProfitCents is 51322, backup has 51222
         - all time: contributionCents is 41141, backup has 41041
         - all time: operatingProfitCents is 33712, backup has 33612
         - October 2026: grossSalesCents is 10900, backup has 10800
         - October 2026: revenueCents is 12197, backup has 12097
         - October 2026: grossProfitCents is 9407, backup has 9307
         - October 2026: contributionCents is 6503, backup has 6403
         - October 2026: operatingProfitCents is 6503, backup has 6403
  [pass] Change history is complete (309 entries, oldest and newest compared)
  [pass] Settings match (expected differences (these describe the environment, not the business): setting backup_token: in the backup, missing here | setting environment: value is "development", backup has "production")
  [pass] Counters continue after the highest restored number (11 counters; next item number will be 134)
  [pass] Every photo, receipt and label row points to its file (35 rows that point to files, 42 stored files, 1 already without a file when the backup was made (unchanged))
  [FAIL] Every stored file has exactly the bytes in the backup (42 files, 4,778,893 bytes read and checked by SHA-256)
         - photos/ITM-000101/cc8ecf50-8791-469b-86f0-b48cf8d388d8.jpg: the stored file's contents differ from the backup (3400000 bytes here, 3400000 in the backup)
13 differences listed above.
```

Also proven in the test: one byte flipped inside a file part of a copy of the backup (named by the folder check, restore refuses, target untouched); one sale row edited inside a rebuilt, valid database zip (caught by the table checksum); the same edit with the manifest's checksum also rewritten (caught by the manifest checksum the server recorded).

### By hand, with the command-line tools

Source: a scratch database of my own, seeded with `e2e/seed.ts`, with its own storage folder. I added a receipt, a shipping label and one 4.2 MB photo by hand (files written into the storage folder, rows inserted with `psql`) so every kind of stored file was present, and marked it `environment = production`. Target: a new database with no tables, and a storage folder that did not exist.

The backup was pulled over HTTP from `tools/backup/local-serve.ts`, which mounts the app's real route handlers. It is not the Next.js server and not Vercel: the request gate (`src/proxy.ts`) and the host's streaming were not involved.

```
$ scripts/localdb.sh rs_scratch_backup_src   # fresh database, migrations applied
postgres://postgres@127.0.0.1:54329/rs_scratch_backup_src
$ scripts/dev-user.sh owner@example.test devpass rs_scratch_backup_src
NOTICE:  made the owner (no owner existed)
$ DATABASE_URL=.../rs_scratch_backup_src LOCAL_STORAGE_DIR=/tmp/w2b/handrun/source-files npx tsx e2e/seed.ts
{"show":"778ef47c-3d64-4531-8efa-865f57344342","lot":"b6b3ee93-d612-433e-8739-51310dad4bc9","dress":"46c1c800-a4a1-4a33-
```

```
$ DATABASE_URL=postgres://postgres@127.0.0.1:54329/rs_scratch_backup_src STORAGE_MODE=local LOCAL_STORAGE_DIR=/tmp/w2b/handrun/source-files npx tsx tools/backup/local-serve.ts --port 4011 --new-token &
$ time node tools/backup/pull.mjs --url http://127.0.0.1:4011 --token-file /tmp/w2b/handrun/token.txt --dest /tmp/w2b/handrun/backups
Starting a backup run on http://127.0.0.1:4011
Run 30a11b54-df5f-48db-a256-992e2084b2dd: 2 part(s), 18 stored file(s), about 4.86 MB of files
  downloaded part-000-database.zip (0.05 MB)
  downloaded part-001-files.zip (4.86 MB)
Checking every checksum...
  part-000-database.zip: 58 tables, 545 rows, checksums match
  part-001-files.zip: 18 files, checksums match
Backup complete and verified: /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54
  545 database rows, 18 stored files, 4.92 MB on disk, 0.8 s
  keeping 1 dated copy (daily 7, weekly 5, monthly 12)

real	0m0.815s
user	0m0.193s
sys	0m0.034s
exit code: 0
$ ls -l /tmp/w2b/handrun/backups/*/
819 backup.json
4352 files-manifest.ndjson
51075 part-000-database.zip
4861084 part-001-files.zip
```

Restore into the separate environment:

```
$ psql -d postgres -c "create database rs_scratch_backup_dst"     # new and completely empty: no tables yet. /tmp/w2b/handrun/target-files does not exist yet.
$ time node tools/backup/restore.mjs --backup /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54 --database-url postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst --storage-dir /tmp/w2b/handrun/target-files --environment development
Backup:  /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54
Target:  postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst with folder /tmp/w2b/handrun/target-files
Checking backup folder /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54 against its checksums...
  ok: 58 tables, 18 files, 4,857,479 bytes of stored files
Applying migrations with scripts/migrate.mjs
Uploading 18 stored files to folder /tmp/w2b/handrun/target-files...
  18 uploaded (4,857,479 bytes)
Loading 57 tables (history-writing triggers off using session_replication_role = replica)...
  526 rows loaded; counters set: audit_log_id_seq -> 197, item_movements_id_seq -> 47, item_seq -> 77, lot_seq -> 1, product_seq -> 2
Sign-ins: 1 created, 0 already there
Verifying the restored environment against the backup...

Restore check: PASS
  [pass] Every table has the same rows (54 tables, 499 rows compared by count and SHA-256; the backup's own bookkeeping and the migration record are not compared)
  [pass] Every item keeps its photos, shelf, product, size, purchase and cost status (77 items compared)
  [pass] Every sale keeps its item, order, refunds and computed profit (8 sales compared, profit taken from v_sale_profit)
  [pass] Report totals match the figures recorded at backup time (all time, December 2026, November 2026, October 2026)
  [pass] Change history is complete (197 entries, oldest and newest compared)
  [pass] Settings match (expected differences (these describe the environment, not the business): setting backup_token: in the backup, missing here | setting environment: value is "development", backup has "production")
  [pass] Counters continue after the highest restored number (11 counters; next item number will be 78)
  [pass] Every photo, receipt and label row points to its file (18 rows that point to files, 18 stored files)
  [pass] Every stored file has exactly the bytes in the backup (18 files, 4,857,479 bytes read and checked by SHA-256)
No differences found.

Restored 57 tables (526 rows) and 18 files (4,857,479 bytes) in 0.8 s
  timing: check backup 0.0 s, files 0.1 s, database 0.4 s, sign-ins 0.0 s, verify 0.3 s
  triggers were switched off with: session_replication_role = replica

NEXT STEP: 1 sign-in(s) were created without a password: owner@example.test
  Local target: set a password with scripts/dev-user.sh, or sign-in will not work.

real	0m2.551s
user	0m1.041s
sys	0m0.153s
exit code: 0
```

Verify on its own:

```
$ time node tools/backup/verify.mjs --backup /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54 --database-url postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst --storage-dir /tmp/w2b/handrun/target-files
Backup:  /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54
Target:  postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst with folder /tmp/w2b/handrun/target-files
Backup folder check: pass (58 tables, 18 files, 4,857,479 bytes match their checksums)
Environment check: PASS
  [pass] Every table has the same rows (54 tables, 499 rows compared by count and SHA-256; the backup's own bookkeeping and the migration record are not compared)
  [pass] Every item keeps its photos, shelf, product, size, purchase and cost status (77 items compared)
  [pass] Every sale keeps its item, order, refunds and computed profit (8 sales compared, profit taken from v_sale_profit)
  [pass] Report totals match the figures recorded at backup time (all time, December 2026, November 2026, October 2026)
  [pass] Change history is complete (197 entries, oldest and newest compared)
  [pass] Settings match (expected differences (these describe the environment, not the business): setting backup_token: in the backup, missing here | setting environment: value is "development", backup has "production")
  [pass] Counters continue after the highest restored number (11 counters; next item number will be 78)
  [pass] Every photo, receipt and label row points to its file (18 rows that point to files, 18 stored files)
  [pass] Every stored file has exactly the bytes in the backup (18 files, 4,857,479 bytes read and checked by SHA-256)
No differences found.
Checked in 0.4 s

real	0m1.983s
user	0m0.704s
sys	0m0.079s
exit code: 0
```

Damage in the restored environment is caught:

```
# damage one stored file (one byte) and change one sale row in the RESTORED environment, then verify
$ printf '\x00' | dd of=/tmp/w2b/handrun/target-files/documents/2026/11111111-1111-4111-8111-111111111111.pdf bs=1 seek=1000 conv=notrunc
$ psql -d rs_scratch_backup_dst -c "set session_replication_role = replica; update sales set shipping_cost_cents = shipping_cost_cents + 1 where id = (select id from sales order by id limit 1)"
$ node tools/backup/verify.mjs --backup /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54 --database-url postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst --storage-dir /tmp/w2b/handrun/target-files
Backup:  /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54
Target:  postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst with folder /tmp/w2b/handrun/target-files
Backup folder check: pass (58 tables, 18 files, 4,857,479 bytes match their checksums)
Environment check: FAIL
  [FAIL] Every table has the same rows (54 tables, 499 rows compared by count and SHA-256; the backup's own bookkeeping and the migration record are not compared)
         - sales row 084d4684-b7da-4871-8c9c-895028cd0ebb: shipping_cost_cents is 481, backup has 480
  [pass] Every item keeps its photos, shelf, product, size, purchase and cost status (77 items compared)
  [FAIL] Every sale keeps its item, order, refunds and computed profit (8 sales compared, profit taken from v_sale_profit)
         - sale 084d4684-b7da-4871-8c9c-895028cd0ebb: profit.profit_cents is 2190, backup has 2191; profit.shipping_cost_cents is 481, backup has 480
  [FAIL] Report totals match the figures recorded at backup time (all time, December 2026, November 2026, October 2026)
         - all time: shippingCostCents is 3401, backup has 3400
         - all time: contributionCents is 20368, backup has 20369
         - all time: operatingProfitCents is 13869, backup has 13870
         - December 2026: shippingCostCents is 2441, backup has 2440
         - December 2026: contributionCents is 17234, backup has 17235
         - December 2026: operatingProfitCents is 10735, backup has 10736
  [pass] Change history is complete (197 entries, oldest and newest compared)
  [pass] Settings match (expected differences (these describe the environment, not the business): setting backup_token: in the backup, missing here | setting environment: value is "development", backup has "production")
  [pass] Counters continue after the highest restored number (11 counters; next item number will be 78)
  [pass] Every photo, receipt and label row points to its file (18 rows that point to files, 18 stored files)
  [FAIL] Every stored file has exactly the bytes in the backup (18 files, 4,857,479 bytes read and checked by SHA-256)
         - documents/2026/11111111-1111-4111-8111-111111111111.pdf: the stored file's contents differ from the backup (250000 bytes here, 250000 in the backup)
9 differences listed above.
Checked in 0.3 s
exit code: 2
```

Safety refusals, then a second restore over the damaged target using the trigger path that needs no special privilege:

```
# a second restore over the (damaged) target: refused without the flag, refused with the wrong name, refused when flagged production, done with flag + name
$ node tools/backup/restore.mjs --backup $B $T --environment development
REFUSED: The target is not empty (profiles 1, items 77, purchase_lots 1, sales 8, orders 7, documents 2, photos 16, listings 2, expenses 2; 18 stored files). Restoring would replace it. If this is a development environment and that is what you want, run again with --wipe-development. Nothing was changed.
exit code: 1
$ echo not-the-name | node tools/backup/restore.mjs --backup $B $T --environment development --wipe-development
This will REPLACE everything in the target. Type the target's database name to go ahead: 
REFUSED: What was typed does not match the target's database name. Nothing was changed.
exit code: 1
$ psql -d rs_scratch_backup_dst -c "update settings set value = '\"production\"' where key = 'environment'"
$ echo rs_scratch_backup_dst | node tools/backup/restore.mjs --backup $B $T --environment development --wipe-development
REFUSED: the target is flagged as production (settings key "environment") and holds data. This tool never replaces a production database. Nothing was changed.
exit code: 1
$ psql -d rs_scratch_backup_dst -c "update settings set value = '\"development\"' where key = 'environment'"
$ time ( echo rs_scratch_backup_dst | node tools/backup/restore.mjs --backup $B $T --environment development --wipe-development --trigger-mode alter )
Backup:  /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54
Target:  postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst with folder /tmp/w2b/handrun/target-files
The target holds data: profiles 1, items 77, purchase_lots 1, sales 8, orders 7, documents 2, photos 16, listings 2, expenses 2; 18 stored files.
This will REPLACE everything in the target. Type the target's database name to go ahead: 
Checking backup folder /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54 against its checksums...
  ok: 58 tables, 18 files, 4,857,479 bytes of stored files
Applying migrations with scripts/migrate.mjs
The target holds data (profiles: 1 rows, items: 77 rows, purchase_lots: 1 rows, sales: 8 rows, orders: 7 rows, documents: 2 rows, photos: 16 rows, listings: 2 rows, expenses: 2 rows) and will be replaced, as confirmed.
Uploading 18 stored files to folder /tmp/w2b/handrun/target-files...
  18 uploaded (4,857,479 bytes)
Loading 57 tables (history-writing triggers off using ALTER TABLE ... DISABLE TRIGGER USER)...
  526 rows loaded; counters set: audit_log_id_seq -> 197, item_movements_id_seq -> 47, item_seq -> 77, lot_seq -> 1, product_seq -> 2
Sign-ins: 0 created, 1 already there
Verifying the restored environment against the backup...

Restore check: PASS
  [pass] Every table has the same rows (54 tables, 499 rows compared by count and SHA-256; the backup's own bookkeeping and the migration record are not compared)
  [pass] Every item keeps its photos, shelf, product, size, purchase and cost status (77 items compared)
  [pass] Every sale keeps its item, order, refunds and computed profit (8 sales compared, profit taken from v_sale_profit)
  [pass] Report totals match the figures recorded at backup time (all time, December 2026, November 2026, October 2026)
  [pass] Change history is complete (197 entries, oldest and newest compared)
  [pass] Settings match (expected differences (these describe the environment, not the business): setting backup_token: in the backup, missing here | setting environment: value is "development", backup has "production")
  [pass] Counters continue after the highest restored number (11 counters; next item number will be 78)
  [pass] Every photo, receipt and label row points to its file (18 rows that point to files, 18 stored files)
  [pass] Every stored file has exactly the bytes in the backup (18 files, 4,857,479 bytes read and checked by SHA-256)
No differences found.

Restored 57 tables (526 rows) and 18 files (4,857,479 bytes) in 0.6 s
  timing: check backup 0.0 s, files 0.1 s, database 0.3 s, sign-ins 0.0 s, verify 0.3 s
  triggers were switched off with: ALTER TABLE ... DISABLE TRIGGER USER

real	0m1.827s
user	0m0.778s
sys	0m0.110s
exit code: 0
```

A damaged backup folder is refused:

```
# a damaged copy of the backup (one byte changed inside the files part) is refused before the target is touched
$ cp -r /tmp/w2b/handrun/backups/2026-12-15_194320_30a11b54 /tmp/w2b/handrun/damaged-copy; printf '\xff' | dd of=/tmp/w2b/handrun/damaged-copy/part-001-files.zip bs=1 seek=2000000 conv=notrunc
$ node tools/backup/pull.mjs --check /tmp/w2b/handrun/damaged-copy
Checking /tmp/w2b/handrun/damaged-copy
  part-000-database.zip: 58 tables, 545 rows, checksums match
  part-001-files.zip: 18 files, 1 PROBLEM(S), listed below
PROBLEM: photos/ITM-000002/big-phone-photo.jpg: contents do not match the files manifest checksum
FAIL: 1 problem(s). Do not rely on this copy.
exit code: 1
$ node tools/backup/restore.mjs --backup /tmp/w2b/handrun/damaged-copy --database-url postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst2 --storage-dir /tmp/w2b/handrun/target2-files --environment development
Backup:  /tmp/w2b/handrun/damaged-copy
Target:  postgres://postgres@127.0.0.1:54329/rs_scratch_backup_dst2 with folder /tmp/w2b/handrun/target2-files
Checking backup folder /tmp/w2b/handrun/damaged-copy against its checksums...
REFUSED: This backup did not pass its own checks, so nothing was restored and the target was not touched:
  - photos/ITM-000002/big-phone-photo.jpg: contents do not match the checksum in the files manifest (the file is damaged or was changed).
exit code: 1
$ ls /tmp/w2b/handrun/target2-files; psql -d rs_scratch_backup_dst2 -Atc "select count(*) from information_schema.tables where table_schema = 'public'"
ls: cannot access '/tmp/w2b/handrun/target2-files': No such file or directory
0
```

Sizes on disk (`du -sh`):

```
4.8M	source-files
4.8M	backups/2026-12-15_194320_30a11b54
4.8M	target-files
```

Honest limits of this evidence: a few megabytes, one machine, local Postgres 16 as a superuser for the hand run (the non-superuser path is in the automated test only), local folders for storage. No timing here says anything about a real library on Supabase.

## Imports

`RS_TEST_DB_SUFFIX=_w2b npx vitest run tests/imports.test.ts`

```
 Test Files  1 passed (1)
      Tests  29 passed (29)
   Duration  200.84s
```

| Item | What changed | Tested how |
|---|---|---|
| B1 sales rollback | Every sale is undone with `core.cancelSale`. What the sale changed around it (the item's earlier status and sold date, every listing's earlier status, the to-dos and notifications it raised, the order's earlier state) is recorded at import time and put back. Blocked, per row with a reason, when a sale has a refund, has shipped since the import, or the item has been sold again. | Snapshot-diff helper over items, listings, listing_items, orders, tasks, notifications and live sales: empty after rollback, for single listings, a draft and a ready listing that the sale ended, a listing covering three items (two sold, then all three sold), a take-down to-do and two lower-the-quantity to-dos, and an order that already existed. Blockers tested for shipped, refunded and refunded-then-resold. A take-down she already did stays down. |
| B2 label return | A blank label the import filled in goes back to the pool, exactly as it was, unless it was printed again or counted in a shelf check after the import. | Tested: one returned and reusable, two retired. |
| B3 nothing dropped | Every failed row in a sales or purchases import is shown as "Review" in the preview and sent to the finance review list on commit through `core.raiseException`, with the row's cells, amount and order number. Deduplicated by row content. A new optional "Kind of row" column lets a mixed file mark refunds, tips and adjustments. | Tested for refund, tip, unmatched item, negative amount, unreadable row, a purchase credit. The fallback (kept in the batch flagged `needs_review`) is tested by hiding the exceptions table. |
| B4 look-alike rows | Rows with no order number that match an existing record (purchases: supplier, date, amount; sales: place, date, item, amount) need an explicit choice per row or for all. Commit refuses until every one has a choice. | Tested for purchases re-exported with different notes, and a sale re-imported after a refund with restock. |
| B5 large files | The file is sent once through `prepareUploads` / `hydrateUploads` and kept in private temporary storage. Later steps pass only an id. Limits are now 50,000 rows and 25 MB. Import runs in steps. | 25,000 rows, see below. The upload path itself (browser to storage) is Built, not yet run. |
| B6 item-number race | `app.claim_item_number` only ever moves the counter forward. A row whose automatic number collides is retried. | Tested: two sessions adding items flat out while 40 hand-written numbers are claimed. No automatic insert failed, no number used twice. |
| B7 | Dates on my screens use `src/lib/time.ts`. Import history, photo parts and backup history are paged. | Type-checked only. |

25,000 row import, real output of the test (other agents' test runs were using the machine at the time):

```
[25,000 row import] file 1.36 MB; parse 97 ms; check 3582 ms; import 10 steps of 2500 rows, slowest step 17696 ms; total 167.4 s; heap 37 MB -> peak 172 MB; rss 110 MB -> 191 MB
```

About `core.raiseException`: it existed by the time I wired it. I still call it through the guarded lookup the brief asked for (`(core as Record<string, unknown>).raiseException`), and `resolveException` the same way on rollback. **Cleanup for the integrator**: both can become plain imports.

A bug found and fixed on the way: a refund or tip row for the same order and item shared the sale's idempotency key, so once the sale existed that row would have been skipped as "already imported" and never reviewed. Non-sale rows now carry their own key.

One thing that cannot happen and is therefore not tested as written: "the item has since been sold again" while the first sale is still live. The database index `sales_one_active_per_item` forbids two live sales of one item. The reason does appear when the first sale was refunded with restock and the item resold, and that is tested.

## Existing tests changed, and why

| Test | Change | Reason |
|---|---|---|
| imports: "every downloadable template ... every column is recognized" | The optional `row_type` field is excluded from "every field is in the template" | New optional field. The sales template is not mine to edit (request 6). |
| imports: sales rollback blocked by a refund | Expects `Row 3: ITM-...` and a longer reason | The directive asks for a clear per-row explanation |
| exports: "contains every table" and "streams the complete export" | The owner's export is made as the route now makes it (privileged, `everything: true`); `schema_migrations` is excluded | See design decisions 1 and 7. Both tests were failing before my change because of tables other agents added. |
| imports, exports | Database name takes an optional `RS_TEST_DB_SUFFIX` | So two agents can run the same file at once |

## Full suite and typecheck

`npx vitest run`, started 13:43:50 on 2026-12-15 with my code final:

```
 Test Files  25 passed (25)
      Tests  546 passed (546)
   Start at  13:43:50
   Duration  221.93s (tests 100%)
```

`npx tsc --noEmit` for the whole repository, run after that: exit code 0, no output. ESLint on every file I own: no findings.

An earlier full run the same afternoon (13:37) did not pass, and not because of this work: another agent's run was using `rs_test_imports` at the same moment so my file could not create its database, `rs_test_inventory` was dropped under a running test, and two tests in `tests/listings.test.ts` (not mine) were failing while that file was being edited. A typecheck at 13:43 also showed two errors in `tests/core.test.ts` (not mine) that were gone by the final check. See request 9.

## Limitations from docs/11-limitations.md

| # | Was | Now |
|---|---|---|
| 10 | Backups unproven and incomplete | **Partly fixed.** The app's own backup is complete and a local practice restore succeeded. Still open: nothing has run on Supabase, and the Supabase plan choice is Rob's. |
| 11 | Receipt files in no export; database backups do not include files | **Fixed in code, Tested locally.** Receipts, invoices and shipping labels are in the file parts with checksums. Supabase's own backups still exclude files, which is why this exists. |
| 19 | Nothing measured on the live host | **Unchanged.** Part size can now be lowered with `BACKUP_PART_MAX_BYTES` / `BACKUP_PART_MAX_FILES` without a code change. |
| 20 | Restore steps for sign-ins and photos written, not run; `session_replication_role` may not be allowed; no tool to re-upload photos | **Fixed locally, open on Supabase.** `restore.mjs` re-uploads every file and re-creates sign-ins, with an automatic fallback when the setting is not allowed. All Tested locally; Built, not yet run on Supabase. |
| 23 | Sales rollback did not restore listings or remove to-dos | **Fixed, Tested.** |
| 24 | Spreadsheet imports limited to about 4 MB | **Fixed for inventory, purchases and sales imports: Built, not yet run in a browser.** Still open for the bank import, the Whatnot imports and order label uploads, which are not mine. |
| 41 | Stray files left by failed saves | **Unchanged**, but now visible: every backup's orphan report lists them. |
| 48 | Item-number claim race | **Fixed, Tested.** |

## Requests for the integrator

1. **`src/proxy.ts`: let `/api/backup` through the sign-in gate.** Add `|| pathname.startsWith("/api/backup")` to `isPublic`. The handlers check for the owner's session or a valid token themselves and return 401 or 403 otherwise. Without this, the scheduled pull gets a redirect to `/login` (the tool says so) and only the browser path works. `docs/03-deployment.md` already notes it as "requested but not open".
2. **`src/lib/storage.ts`: export `listFiles(prefix)`**, returning every stored path under a prefix with its size, for both modes. `backup.ts` carries its own (`localStore`, `supabaseStore`) until then. The Supabase one pages through `storage.from(bucket).list(folder, { limit, offset })` and walks folders (entries with a null id).
3. **Home or Heads Up: call `backupStatus(tx)`** from `@/server/backup` and show `message` to the owner when `nudge` is true. It returns `{ lastCompleteAt, daysAgo, nudge, message }`, works for any signed-in person, and returns "no backup yet" if the migration is missing.
4. **Production setup: mark production.** `insert into settings (key, value) values ('environment', '"production"') on conflict (key) do update set value = excluded.value;` in the production project. The restore tool never replaces a target carrying it. Worth adding to `docs/03-deployment.md` and the first-run checklist.
5. **`.github` owner: install `tools/backup/github-workflow-backup.yml`** as `.github/workflows/backup.yml` if wanted, with the three secrets named in the file.
6. **`public/templates/sales-template.csv`**: optionally add a `type` column. Not required.
7. **Replace the guarded lookups** of `raiseException` and `resolveException` in `src/server/imports.ts` with plain imports.
8. **`docs/11-limitations.md`, `README.md`, `docs/10-testing.md`**: update items 10, 11, 20, 23, 24, 48 as in the table above; "restore from backup inside the app" is still not a button, by design.
9. **Shared test databases.** Two agents running `npx vitest run` at once drop each other's databases (`scripts/localdb.sh` drops and recreates by name). I saw `rs_test_imports` held by another run and `rs_test_inventory` vanish mid-run. An optional suffix in `tests/helpers.ts` would fix it for every file.
10. **Test duration.** The 25,000 row import test adds about three and a half minutes to the suite.
11. **Crawl.** `/data`, `/data/import/[kind]` and `/data/imports/[id]` changed. `/data` now reads `backup_runs` for the owner.

## Remaining real-world verification

1. Apply `0260_backup.sql` to a Supabase project.
2. Open `/data` as the owner in a browser: start a full backup, download each part and the files list, confirm the ticks and "Last full backup: today".
3. After request 1 lands: make a token, run `pull.mjs` against the development site, confirm "Backup complete and verified".
4. Restore that folder into a scratch Supabase project with `restore.mjs` (commands in docs/09). Note which trigger path it used, that sign-ins were created with their original ids, the PASS report and the timing.
5. Send a password reset, sign in to the restored copy, open an item with photos, a purchase with its receipt, an order with its label, and Money.
6. "Check my backup" in a browser with a real database part.
7. Time a 100 MB file part on Vercel. Lower the part size if it is slow.
8. Import a file over 3 MB in a browser (the direct-to-storage path), and a file over 2,500 rows (the progress bar and steps).
9. Install the scheduled pull on one real computer and read its first log.
10. Roll back a sales import in a browser and read the blocker and summary wording.
