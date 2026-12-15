# Backup and recovery

For Rob, with a short routine for Kaitlyn at the end.

**Read this first.** A full backup now holds the database **and** every stored file (photos, receipts, invoices, shipping labels), with a checksum for every table and every file. A complete practice restore into a separate environment has succeeded **on local Postgres with local file storage**. It has **not** been run against a real Supabase project, because none exists yet. Recovery is not finished until that run has been done once (exact commands below).

## Status

| Piece | Status |
|---|---|
| Full backup: database part + file parts + files list, downloaded in parts | **Tested** locally over real HTTP, through the app's own route handlers (`tests/backup.test.ts`, and by hand, see `docs/_notes/w2-backup.md`). Not yet clicked through in a browser. |
| Restore into a separate environment (`tools/backup/restore.mjs`) | **Tested** locally: a different database and a different storage folder, three times (fresh target; wipe of a development target; as a database role with no superuser rights). |
| Verify (`tools/backup/verify.mjs`, and "Check my backup" on the Import & Export page) | Logic **Tested** locally, including catching one damaged file and one changed row. The on-screen "Check my backup" has not been clicked in a browser. |
| The same backup, restore and verify against Supabase (database, Storage API, sign-in admin API) | **Built, not yet run** |
| Scheduled off-site pull from a home computer (`tools/backup/pull.mjs` under launchd or Task Scheduler) | The tool is **Tested** locally. The schedule itself is **Built, not yet run**. |
| GitHub Actions scheduled backup with encrypted artifacts | **Built, not yet run**. The workflow file is in `tools/backup/` and is not installed. |
| `/api/backup` reachable with the backup token on the deployed site | **Built, not yet run** on a deployed site. The request gate lets `/api/backup/` through (src/lib/env.ts); every handler refuses a request with neither the owner's session nor a valid token (**Tested**, tests/backup-routes.test.ts). |
| Restore from backup with a button inside the app | **Not built**, on purpose. Restoring replaces a whole database. It stays a command-line tool run by Rob. |
| Supabase's own backups and Point-in-Time Recovery | Not the app's code. Described below from Supabase's documentation. Never exercised here. |

"Tested" on this page means: run on this development machine against real local Postgres databases and real files on disk. It never means run on Supabase or Vercel.

## What a full backup contains

Each item on the directive's list, and where it is in a backup:

| What must be protected | Where it is in the backup | Checked how |
|---|---|---|
| Inventory records | Database part: `db/items.ndjson`, `products`, `variants`, `item_costs`, `item_movements`, `inventory_audits` and every other table | Row count and SHA-256 per table. Each item's product, size, shelf, purchase, cost status and photos compared one by one. |
| Financial records | Database part: `sales`, `refunds`, `expenses`, `payouts`, `owner_equity`, `bank_transactions`, `write_offs`, `sale_adjustments`, `finance_exceptions`, `corrections` and the rest | Same, plus the report totals (all time and each of the last three calendar months) recorded in the backup and recomputed after a restore |
| Sales records | Database part: `sales`, `orders`, `refunds` | Each sale's item, order, refunds and profit (as the app computes it, from `v_sale_profit`) compared one by one |
| Purchase records | Database part: `purchase_lots`, `suppliers`, `documents` | Row count and SHA-256 |
| Product photographs | File parts: every file under `photos/`, originals, display copies and the small AI copies | Size and SHA-256 per file, and the row that points to it |
| Receipts | File parts: `documents/...`, and the `documents` rows | Same |
| Uploaded invoices | File parts: `documents/...` | Same |
| Shipping labels | File parts: `documents/...` (kind `shipping_label`), linked from `orders.label_document_id` | Same, plus the order-to-label link in the per-sale check |
| Listing associations | Database part: `listings`, `listing_items` | Row count and SHA-256. Each item's listings compared in the per-item check. |
| Storage locations | Database part: `locations` | Row count and SHA-256. Each item's shelf compared. |
| Audit history | Database part: `audit_log` | Row count, plus the oldest and newest entries compared |
| Relevant application settings | Database part: `settings` | Compared key by key |

Also in every backup:

- **Every table in the database, found by asking the database.** A table another part of the app adds later is included without changing the backup code. Tested: the backup's table list equals the database's table list.
- **Counters**, so that after a restore the next item number continues after the highest one and no number is ever reused.
- **The sign-in map**: each team member's id, email, role and whether they are active. **No passwords and no password hashes.** Tested: the backup contains none.
- **The orphan report** (`orphans.json`): stored files that no record points to, and records that point to a file that is not in storage.
- **Import history** (`import_batches`, `import_keys`, `import_batch_entities`).

Generated label PDFs are not stored by the app (they are made fresh each time), so there is nothing to back up for them.

### How it is put together

| Part | Contents | Size |
|---|---|---|
| Part 1: the database | One file per table (`db/<table>.ndjson`, one JSON object per row, written by Postgres itself), `manifest.json`, `auth_users.json`, `files.ndjson`, `orphans.json`, the per-item and per-sale check files | Small. 0.05 MB for the sample studio. |
| Parts 2 to N: stored files | The files themselves, untouched, plus `part.json` listing each file's size and SHA-256 as sent | Up to about 100 MB or 300 files per part |
| The files list | `files-manifest.ndjson`: every stored file with its size, SHA-256, part number and the record that points to it | Small |

Why parts: one request on the host has a time limit, and the app must never hold a whole backup in memory. Files are read from storage one at a time and passed straight through into the download. If parts ever time out on the live site, set `BACKUP_PART_MAX_BYTES` and `BACKUP_PART_MAX_FILES` in Vercel to smaller numbers. No code change is needed. Download time on the live host has not been measured.

A stored file with no record pointing to it is still backed up, and flagged as an orphan. Keeping a stray file costs little. Losing a photo is permanent.

Upload scratch files (`uploads/tmp/`, `tmp/`) are left out on purpose. They exist only while an upload or import is in progress.

### Who can make one

Only the **owner**. The backup is read with the server's privileged database connection after the owner check passes. A backup has to be complete, and some tables hold rows that belong to one person each, which even the owner's own sign-in does not read.

## Making a full backup by hand

For Kaitlyn. **More, Import & Export, Full backup.**

1. Tap **Start a full backup**. The app looks through the files and lists the parts.
2. Download each part. A tick appears next to a part once the server has sent all of it. Reload the page to see the ticks.
3. Download the **files list** (the last step). That marks the backup complete, and the card shows "Last full backup: today".
4. Keep all the files together in one folder, somewhere that is itself backed up.

The card always shows when the last complete backup was. After 7 days it adds a gentle suggestion to make a fresh one. Nothing is blocked.

## Automatic off-site backups

`tools/backup/pull.mjs` downloads a full backup, checks every checksum, and keeps dated copies. It needs Node 18 or newer and nothing else. No `npm install`.

It signs in with a **backup token**:

- The owner makes it under Full backup, "Automatic off-site backups". It is shown once. Only its SHA-256 is stored.
- It opens `/api/backup` and nothing else. It can start a backup run and download its parts. It cannot change or delete any business record.
- It can be replaced or turned off at any time, and stops working at once (Tested).
- Anyone holding it can download a full copy of the business's data. Treat it like a password.

Copy these two files to the computer that will run it: `tools/backup/pull.mjs` and `tools/backup/lib/zip.mjs` (keep the `lib` folder next to `pull.mjs`).

```bash
node pull.mjs --url https://<your site> --token-file ~/.resale-backup-token --dest ~/ResaleBackups
```

Each run creates a folder named by date and time (UTC), such as `2026-12-15_193406_ca8a6c19`, holding `part-000-database.zip`, the file parts, `files-manifest.ndjson` and `backup.json`.

Exit codes: `0` complete and verified. `1` failed, nothing was pruned and older copies are untouched. `3` complete, but some stored file could not be read on the server and is therefore not in the backup (each is listed).

To re-check a folder at any time, with no network: `node pull.mjs --check <folder>`.

### How many copies it keeps

Default: the newest copy from each of the last **7 days**, **5 weeks** and **12 months** that have one. That is at most 24 folders.

Why these numbers, as a starting point:

| Kept | Reason |
|---|---|
| 7 daily | A bad import or a mistaken bulk change is usually noticed within days. This lets you go back to the day before. |
| 5 weekly | Covers a problem noticed at month-end, when the books are checked. |
| 12 monthly | A full year of month-ends, which is what tax time and an accountant's questions reach back to. |

Change them with `--keep-daily`, `--keep-weekly`, `--keep-monthly`, or keep everything with `--no-prune`.

Disk space: every folder is a complete copy, photos included. 24 copies of a 20 GB photo library is 480 GB. If space is short, lower the numbers. Fewer, verified copies are better than a full disk. A failed run never removes an older copy (Tested).

### On a Mac (launchd)

Not run here. Steps:

1. Install Node from nodejs.org. Check with `node --version` (18 or newer).
2. Put `pull.mjs` and `lib/zip.mjs` in a folder, for example `~/resale-backup/`.
3. Save the token to a file only you can read:

   ```bash
   printf '%s' 'PASTE-THE-TOKEN' > ~/.resale-backup-token && chmod 600 ~/.resale-backup-token
   ```

4. Create `~/Library/LaunchAgents/com.resalestudio.backup.plist` (replace `YOU` and the site address; use the path `which node` prints):

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0"><dict>
     <key>Label</key><string>com.resalestudio.backup</string>
     <key>ProgramArguments</key><array>
       <string>/usr/local/bin/node</string>
       <string>/Users/YOU/resale-backup/pull.mjs</string>
       <string>--url</string><string>https://YOUR-SITE</string>
       <string>--token-file</string><string>/Users/YOU/.resale-backup-token</string>
       <string>--dest</string><string>/Users/YOU/ResaleBackups</string>
     </array>
     <key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>30</integer></dict>
     <key>StandardOutPath</key><string>/Users/YOU/ResaleBackups/last-run.log</string>
     <key>StandardErrorPath</key><string>/Users/YOU/ResaleBackups/last-run.log</string>
   </dict></plist>
   ```

5. Load it: `launchctl load ~/Library/LaunchAgents/com.resalestudio.backup.plist`
6. Try it once now: `launchctl start com.resalestudio.backup`, then read `~/ResaleBackups/last-run.log`. It should end with "Backup complete and verified".

A Mac that is asleep at 3:30 runs the job when it next wakes. A Mac that is switched off does not.

### On Windows (Task Scheduler)

Not run here. Steps:

1. Install Node from nodejs.org. Check in PowerShell with `node --version`.
2. Put `pull.mjs` and `lib\zip.mjs` in a folder, for example `C:\resale-backup\`.
3. Save the token in `C:\resale-backup\token.txt`. Right-click the file, Properties, Security, and remove every account except your own.
4. In PowerShell (replace the site address):

   ```powershell
   schtasks /Create /TN "Resale Studio backup" /SC DAILY /ST 03:30 /TR "cmd /c node C:\resale-backup\pull.mjs --url https://YOUR-SITE --token-file C:\resale-backup\token.txt --dest C:\ResaleBackups > C:\ResaleBackups\last-run.log 2>&1"
   ```

5. Open Task Scheduler, find the task, Properties. On Settings, tick "Run task as soon as possible after a scheduled start is missed".
6. Try it once now: `schtasks /Run /TN "Resale Studio backup"`, then read `C:\ResaleBackups\last-run.log`.

### On GitHub Actions

`tools/backup/github-workflow-backup.yml` is a scheduled workflow that downloads a full backup, verifies it, encrypts it with a passphrase (AES-256) and uploads only the encrypted file as an artifact. It is **not installed**. To use it, copy it to `.github/workflows/backup.yml` and add the three secrets named at the top of the file.

Limits (check current terms for your GitHub plan): artifacts are kept for a limited number of days and count against a storage allowance. Treat this as "recent daily copies held somewhere other than the house". Long-lived monthly copies belong on a computer or drive you control.

Lose the passphrase and the artifacts cannot be opened by anyone.

### Before the token works on the live site

One thing is left to do by hand, and one is already done:

1. **The request gate lets `/api/backup` through** (done in the integration step, `PUBLIC_PREFIXES` in `src/lib/env.ts`). Each handler checks for the owner's session or a valid token itself; `tests/backup-routes.test.ts` calls every one of them with no session and no token, a malformed token, a well-formed wrong token and a signed-in helper, and all are refused.
2. **Mark production as production.** Once, in the production project's SQL Editor:

   ```sql
   insert into settings (key, value) values ('environment', '"production"') on conflict (key) do update set value = excluded.value;
   ```

   The restore tool refuses to replace the data in any target carrying this mark, whatever flags it is given. Only the owner (or the server itself) can change it.

## Supabase's own backups

Not the app's code. From Supabase's documentation, https://supabase.com/docs/guides/platform/backups, read 2026-12-15. Plans and prices change: **check current terms** in the dashboard under Database, Backups.

- Daily backups are taken automatically for Pro, Team and Enterprise projects. The page gives retention as 7 days on Pro, 14 days on Team and up to 30 days on Enterprise. Check current terms.
- The page does not say Free projects get daily backups. It recommends that free-tier projects export regularly with the Supabase CLI and keep off-site copies. **Treat a Free project as having no automatic backup.**
- Point-in-Time Recovery (PITR) is a paid add-on for Pro, Team and Enterprise that restores to a chosen moment. The page lists 7, 14 or 28 days of recovery retention and says the worst-case recovery point is two minutes. Check current terms and price.
- Turning PITR on replaces daily backups: the page says daily backups are no longer taken once PITR is enabled.
- The project is inaccessible while a restore runs. Plan for downtime.
- **Database backups do not include objects stored through the Storage API.** Photos and receipts are not in them. This is why the app's own file parts exist.
- Deleting a project permanently removes its backups too.

How the layers fit together:

| Layer | Covers | Does not cover |
|---|---|---|
| Supabase daily backups or PITR (plan-dependent) | The database, to a recent point, restored by Supabase in place | Stored files. A deleted project. Anything on a Free plan. |
| The app's full backup, by hand or scheduled | The database and every stored file, as files you hold, verifiable offline | Anything created after that backup was made |

Keep both. Supabase's is the fast way back from a database mistake made an hour ago. The app's is the copy that survives losing the project, the account or the storage bucket.

## Restoring

`tools/backup/restore.mjs`. Run from a checkout of the project after `npm ci` (it uses the project's own packages).

What it does, in order:

1. Looks at the target. If it holds business data, it stops unless told otherwise (see "Safety").
2. Checks the backup folder against its own checksums. A damaged backup is refused before the target is touched (Tested).
3. Applies the app's migrations with `scripts/migrate.mjs`.
4. Uploads every stored file. Safe to repeat: an interrupted run picks up where it stopped.
5. Loads every table inside **one transaction**, in an order that respects the links between tables, with history-writing triggers switched off so no second audit trail is written. If anything fails, the database is exactly as it was.
6. Sets the counters to the higher of "where the backup left them" and "the highest number actually loaded".
7. Re-creates sign-ins for active team members, by the **same id** and email, with **no password**.
8. Writes the target's own identity: `environment` as you stated it, and (for a development target) removes the backup token, so a copy of production does not accept production's token.
9. Runs the full verify and prints a pass or fail report.

Exit codes: `0` restored and verified with no differences. `1` refused or failed. `2` restored, but verify found differences.

### Switching triggers off

Loading rows must not fire the triggers that write audit entries, "updated at" stamps, automatic cost rows and movement history. Otherwise the restored history would not be the real one.

- First choice: `set local session_replication_role = replica`, for that one transaction. Supabase's own restore instructions use this setting on the project's connection string (https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore, read 2026-12-15). Whether your project's `postgres` role is allowed to set it is exactly what the practice run confirms.
- Fallback, automatic: if the role may not set it, the tool runs `alter table ... disable trigger user` on each table inside the same transaction and switches them back on before committing. This needs only table ownership.

Both paths are Tested locally. The fallback was also run as a database role with no superuser rights, which Postgres refused the first setting for, and the restore still verified with zero differences. `--trigger-mode replica` or `--trigger-mode alter` forces one path.

### Safety

- A target that holds business data is refused unless `--wipe-development` is given.
- With `--wipe-development`, you must type the target's project ref (for a local target, the database name). A wrong answer changes nothing.
- A target marked `environment = production` is **never** replaced, whatever flags are given.
- `--environment development` or `--environment production` is required every time. There is no default.

All four refusals are Tested, and each leaves the target unchanged.

### Sign-ins after a restore

Passwords are not in a backup. The tool creates each active person's sign-in with the id they had before, so every record stays attached to the right person. Then each person needs a password:

- Supabase: Authentication, Users, the three dots next to the person, **Send password recovery**. Or they use "Forgot password" on the sign-in page.
- People who were turned off get no sign-in back. Their records keep their name.

If the target already has a sign-in with the same email but a different id, the tool stops and says so. Delete that user in the target and run again.

Built, not yet run on Supabase: creating a sign-in with a chosen id through the admin API. If the sign-in system hands back a different id, the tool stops rather than leave records detached.

## The practice restore

### What was done here (Tested)

Source: a seeded sample studio in one local database with one storage folder (77 items, 16 photos including one of 4.2 MB, a receipt, a shipping label, 8 sales, 197 audit entries). Target: a new, empty database and a storage folder that did not exist.

| Step | Result |
|---|---|
| Backup over HTTP with `pull.mjs` | 2 parts, 545 database rows, 18 stored files, 4.92 MB on disk, 0.8 s |
| Restore into the empty target | Migrations applied, then 57 tables, 526 rows and 18 files loaded and verified. The whole command took 2.6 s. Verify: PASS, no differences. (The 19 rows not loaded are the migration runner's own record, which each database keeps for itself.) |
| Verify run on its own | PASS. The comparison took 0.4 s. |
| One byte changed in a stored receipt and one sale row changed in the target, then verify | FAIL, naming the file, the sale row, that sale's profit and the report totals that moved |
| Restore again over the damaged target | Refused without the flag. Refused with the wrong name. Refused when marked production. With flag and name: restored, PASS. |
| A backup folder with one damaged byte | Refused. The target was not touched. |

The automated test does the same with a larger studio (133 items, 42 stored files, 12 sales, refunds, a write-off, listings, a shipping label), restores three times, and proves both kinds of corruption are caught. The real output is in `docs/_notes/w2-backup.md`.

Not measured: anything at the size of a real library. Every number above is from a few megabytes on one machine.

### What remains: the same thing against Supabase (Built, not yet run)

Do this once before relying on any of it. Use the **development** project, never production.

```bash
# 0. In the project folder
npm ci

# 1. Make a backup of development itself (or of production, once it holds data).
#    Create a token as the owner: More, Import & Export, Full backup, Automatic off-site backups.
node tools/backup/pull.mjs --url https://<development site> --token-file ~/.resale-dev-token --dest ~/ResalePractice

# 2. Restore it into a SCRATCH Supabase project (create one, then delete it afterwards), not into development itself.
#    Use the direct or session connection string (port 5432), not the transaction pooler (6543).
export SUPABASE_SECRET_KEY='<the scratch project's secret key>'
node tools/backup/restore.mjs \
  --backup ~/ResalePractice/<the dated folder> \
  --database-url 'postgresql://postgres:<password>@db.<scratch ref>.supabase.co:5432/postgres' \
  --supabase-url https://<scratch ref>.supabase.co \
  --environment development

# 3. Check it again on its own, any time
node tools/backup/verify.mjs \
  --backup ~/ResalePractice/<the dated folder> \
  --database-url 'postgresql://postgres:<password>@db.<scratch ref>.supabase.co:5432/postgres' \
  --supabase-url https://<scratch ref>.supabase.co
```

Write down, from the output:

| Watch for | Why |
|---|---|
| "triggers were switched off with:" | Tells you which path your project allows |
| "Sign-ins: N created" with no error | Confirms the admin API accepted the original ids |
| "Restore check: PASS" and "No differences found." | The only acceptable result |
| The timing line | The first real measurement of how long recovery takes |

Then open the scratch site (point a preview at it), send yourself a password reset, sign in, and open an item with photos, a purchase with its receipt and the Money page.

Run each tool with `--help` for every flag. Never put a key or connection string in a file that is committed.

## Checking a backup

Three ways, all the same comparison:

| Where | Use |
|---|---|
| End of every restore | Automatic |
| `node tools/backup/verify.mjs --backup <folder> --database-url ... --storage-dir ...` (or `--supabase-url ...`) | Any time, against any environment. Changes nothing. |
| More, Import & Export, Full backup, **Check my backup** | Upload the database part and the files list. Compares the site you are signed in to. Stored files are read and compared a few at a time, with progress. |

What is compared: every table's row count and SHA-256. Every item's photos, shelf, product, size, purchase and cost status. Every sale's item, order, refunds and computed profit. The report totals for all time and the last three calendar months. The audit history's size and its oldest and newest entries. Settings. The counters. Every photo, receipt and label row's file. Every stored file's bytes.

"Check my backup" on a busy live site will show differences for anything added or changed since that backup. That is expected. Use it straight after making a backup, or on a restored copy.

Two settings are expected to differ between a site and a restored copy of it and are reported without counting as failures: `environment` and `backup_token`.

The database part uploaded for "Check my backup" travels by the large-upload path and is limited to 25 MB. For anything larger, use `verify.mjs`.

## What is not covered

| Not covered | Why it matters | What to do |
|---|---|---|
| Passwords | They live in the sign-in system and are never read | After a restore each person resets theirs |
| Environment variables and keys | They live in Vercel | Keep them in a password manager |
| Anything since the last backup | A backup is a moment in time | Schedule it. Take one before risky changes. Supabase PITR narrows the gap if you pay for it. |
| Original bank, Whatnot and marketplace files | The app keeps what it imported, not the files | Keep the files you download |
| Upload scratch files | Left out on purpose | Nothing |
| A stored file that was already unreadable when the backup ran | It cannot be copied | The backup lists it, and `pull.mjs` exits with code 3 |

## A simple routine

For Kaitlyn:

| When | Do this |
|---|---|
| Once a week, if no automatic backup is set up | More, Import & Export, Full backup. Start it, download every part and the files list, keep them in one dated folder. |
| Before any big import | A full backup first |
| When the Full backup card says it has been more than a week | Make a fresh one when you have a few minutes |
| When Whatnot or a bank gives you a file | Keep the file after importing it |

For Rob:

| When | Do this |
|---|---|
| At setup | Choose the Supabase plan with backups in mind. Check current terms. |
| At setup | Mark production as production (the SQL above) |
| At setup | Do the practice restore against a scratch Supabase project |
| At setup | Set up the scheduled pull on one computer, and confirm the first run's log ends with "Backup complete and verified" |
| Monthly | Run `node pull.mjs --check` on the newest folder. Confirm in Supabase that its backups are being taken, if the plan has them. |
| Every six months, and after any change to the database layout | Repeat the practice restore |
| Before applying a migration to production | A full backup first |

The older "Download all my data" zip (records only, as spreadsheets) is still on the page. It is handy for looking at records in a spreadsheet. It is not the backup.
