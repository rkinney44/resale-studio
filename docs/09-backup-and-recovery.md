# Backup and recovery

For Rob, with a short routine for Kaitlyn at the end.

**Status:**

| Piece | Status |
|---|---|
| Complete data download and its `restore.sql` | Tested on local Postgres 16: restored into a fresh database with identical row counts, unknown costs still unknown, item numbering continuing (`tests/exports.test.ts`, "restores into a new, empty database with identical rows and counters") |
| The same restore on a Supabase project | Built, not yet run |
| Photo backup zips | Tested locally (originals byte for byte, missing file noted). On Supabase storage: Built, not yet run. |
| Re-attaching sign-ins and re-uploading photos after a restore | Built as a written procedure only. Never run. |
| Restore from backup inside the app | Not built. Restoring is the `psql` procedure below. |
| Export of receipt files | Not built |

There are three layers. Keep all three.

## Layer 1: Supabase's own database backups

From Supabase's backup page, https://supabase.com/docs/guides/platform/backups, read 2026-12-15 (as recorded in `docs/_notes/admin.md`). Plans change. Check your plan in the dashboard under Database, Backups, and check current terms.

- Daily backups are for paid plans. The page lists Pro keeping 7 days, Team 14 days, Enterprise up to 30 days.
- The page does not say Free projects get backups. It tells free-tier projects to export regularly themselves. **Treat a Free project as having no automatic backup** until you have verified otherwise on your plan.
- Point-in-Time Recovery is a paid add-on that restores to a chosen moment. Turning it on replaces daily backups.
- Restoring from the dashboard takes the project offline while it runs.
- **Database backups do not include files in Storage.** Photos and receipts are not in them.
- Deleting a project deletes its backups permanently.

## Layer 2: the owner-held data download

**More, Import & Export, Download all my data**, signed in as the **owner**.

- A zip with one CSV per table, `manifest.json` (row counts, columns, counters, export time) and `restore.sql`.
- Only the owner's download is complete. Other accounts get what they are allowed to read, and `manifest.json` says `"complete": false`.
- It contains no photos, no receipt files and no passwords.
- It holds private business records. Store it like bank statements, somewhere that is itself backed up.

## Layer 3: the photo backup

**More, Import & Export, Photo backup.** Download every part.

- Parts are split by item number range, about 150 MB or 250 photos each, plus parts for product-level photos.
- Each zip holds the original files and a `photos.csv` index (`item_number, shot, file, problem`).
- Open `photos.csv` and check the `problem` column is empty. A file missing from storage is noted there and the rest still download.
- Not measured: how long a 150 MB part takes on the live site. If a part times out, the part size can be lowered in `photoChunks` in `src/server/exports.ts`.

## What is not covered

| Not covered | Why it matters | What to do |
|---|---|---|
| **Receipt files** (PDFs and photos of receipts and invoices, and uploaded shipping labels) | They are in no export. Only their records are. Supabase database backups do not include storage files either. | Keep your own copies of every receipt outside the app. Rob can also copy the bucket's `documents/` folder from the Supabase dashboard from time to time. |
| Photos, in database backups | Supabase backups cover the database only | Use the photo backup (layer 3) |
| Sign-ins and passwords | They live in Supabase Auth, not in the app's tables | After a restore, each person gets a new sign-in (step 4 below) |
| Environment variables | They live in Vercel | Keep the values in a password manager |
| Anything since the last download | A download is a snapshot | Download on a routine, and before risky changes |
| Whatnot, bank and marketplace source files | The app keeps what it imported, not the files | Keep the original files you download |

## Restoring the data download into a new project

Needs `psql`. Plan for the site to be unusable while you do this.

1. **New project.** Create a new Supabase project. Apply every file in `supabase/migrations/` in name order, then `supabase/storage.sql` (see [03 Deployment](03-deployment.md), step 2).
2. **Check the download.** Unzip it. Open `manifest.json` and confirm `"complete": true`.
3. **Load it.** From inside the unzipped folder:

   ```bash
   psql "<direct or session pooler connection string, port 5432>" -f restore.sql
   ```

   The script refuses to run if the database already has items or team members. It loads every table with triggers off, so no second audit trail is written, and sets the counters so item numbers continue and are never reused.

   Known risk: `restore.sql` uses `set local session_replication_role = replica`. Whether Supabase's `postgres` role may set that has not been checked. If the script stops on that line, stop and get help. Do not edit the data files.
4. **Sign-ins.** For each person, create a sign-in in the new project (Authentication, Users), then point their team row at it in the SQL Editor:

   ```sql
   update profiles set user_id = '<new auth user id>' where email = '<their email>';
   ```

   Do the owner first. Not tested end to end on Supabase.
5. **Photos.** Upload the photo backup files back into the private bucket at the paths recorded in the `storage_path` column of `photos.csv` in the data download. The `photos.csv` inside each photo zip lists that zip's file names. There is no tool for this step. It is manual or needs a small script. Not tested.
6. **Receipts.** Upload your own copies back to the bucket at the paths in the `documents` table, if you kept them by path. Otherwise the receipt records remain and their files show as missing.
7. **Point the site at it.** Update Vercel's Production variables to the new project, redeploy, and run More, Settings, System check.
8. **Compare.** Check row counts against `manifest.json`. Open a few items, a purchase and the Money screen.

## Restoring from a Supabase backup instead

If the project still exists and your plan has backups, restoring from the dashboard brings the database back to the backup's point in time. Follow the dashboard's current steps. Sign-ins and storage files are separate from that restore: check after it finishes that photos still open. Never run here.

## Practice run

Before relying on any of this, do one practice restore into the **development** project:

1. Take the owner's data download from production.
2. Create a third, scratch Supabase project (or reset development), apply migrations, run `restore.sql`.
3. Note what worked and what did not, especially the `session_replication_role` line.
4. Delete the scratch project.

Until that has been done once, treat the restore path as unproven on Supabase.

## A simple routine

For Kaitlyn:

| When | Do this |
|---|---|
| Every month, same day | More, Import & Export: **Download all my data**. Then download every **Photo backup** part. Save both to a folder that is backed up (a cloud drive or an external disk). |
| Before any big import | Download all my data first |
| Every time you upload a receipt | Keep the original file or paper yourself |
| When Whatnot or a bank gives you a file | Keep the file after importing it |

For Rob:

| When | Do this |
|---|---|
| At setup | Decide the Supabase plan with backups in mind. Check current terms. |
| At setup | Do the practice run above |
| Monthly | Confirm in Supabase (Database, Backups) that backups are being taken, if the plan has them |
| Quarterly | Copy the bucket's `documents/` folder somewhere safe, since receipts are in no export |
| Before applying a migration to production | Have the owner take a data download |
