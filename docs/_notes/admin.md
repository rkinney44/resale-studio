# Admin module notes: Import & Export, backups, Team, Settings, install, deployment files

Written 2026-12-15. "Tested" below means an automated test ran against a real local Postgres with all migrations applied.
"Not run" means the code type-checks but was never executed in a browser or against the named outside service.

## Wiring requests (things outside my files that I did not touch)

1. **Service worker** in `src/app/layout.tsx`: add `import { SwRegister } from "@/components/sw-register";` and put `<SwRegister />` inside `<body>` next to `{children}`.
2. **Temporary helper end dates** in `src/app/api/cron/daily/route.ts` (or inside `handleCron`'s daily branch): `await asService((tx) => deactivateExpired(tx));` with `import { deactivateExpired } from "@/server/team";`. Until this is wired, end dates only take effect when the owner opens `/team`.
3. **`/api/health` is not reachable signed out.** `src/proxy.ts` redirects every signed-out request except `/login` and `/api/cron` to `/login`, so an uptime monitor gets a 307, not `{ok:true}`. Add `|| pathname === "/api/health"` to `isPublic` in `src/proxy.ts`.
4. **`.gitignore` hides `.env.example`.** The pattern `.env*` ignores it. Add a line `!.env.example` under it, or the file will not be committed.
5. **Navigation** (`src/lib/nav.ts`, not mine):
   - `/data` is marked `fin: true`, so inventory assistants never see the link, but they are allowed to use the inventory import and the inventory, label and shelf-check exports there. Consider dropping `fin` (the page decides per person).
   - `/settings` is marked `admin: true`, but every user needs it to change their own password (`/settings/password`) and to see the install steps. Consider showing it to everyone (the page hides business settings from non-admins).
6. **`supabase/storage.sql`** must be run once per Supabase project (SQL Editor) after the migrations. It is not a migration because the local test database has no `storage` schema.

## Routes built

| Route | Who | What |
|---|---|---|
| `/data` | financial viewers, owner, partner, inventory assistant (others are redirected) | Import cards, template downloads, exports, complete data download, photo backup parts, import history |
| `/data/import/[kind]` (`inventory`, `purchases`, `sales`) | inventory: owner/partner/inventory assistant. purchases and sales: owner or partner with financial access | The import flow: choose file, preview first rows, match columns, check, import, results |
| `/data/imports/[id]` | whoever the database lets see that import | Result of one import, rows left out (downloadable), Roll back |
| `/team` | owner and partner (`requireAdmin`); every change is owner only | Team list, access toggles, end date, password reset, add a person, role descriptions, access history |
| `/settings` | everyone (business sections only for owner/partner) | Own account, install steps, business name, default label, bookkeeping note, AI status, storage status, system check (`?check=1`) |
| `/settings/password` | everyone | Change own password (current password required) |
| `GET /api/data/export/inventory` (`?costs=0`, `status`, `shelf`, `purchase`, `from`, `to`) | same as `/data` | Inventory CSV. Cost columns only when the person has financial access |
| `GET /api/data/export/labels` (same filters) | same as `/data` | `item_number, barcode_value, name, size, color` |
| `GET /api/data/export/audit?kind=shelves\|missing\|movements` | same as `/data` | Shelf check CSVs |
| `GET /api/data/export/complete` | owner, partner, or anyone with financial access | Zip of everything that person can read, streamed |
| `GET /api/data/export/photos?scope=items\|products&from=&to=` | owner, partner, inventory assistant, financial viewers | One part of the photo backup, streamed |
| `GET /api/data/imports/[id]/errors` | whoever can see that import | Row number and problem for each row left out |
| `GET /api/health` | see wiring request 3 | `{"ok":true}` and nothing else |

Static files: `public/sw.js`, `public/templates/{inventory,purchases,sales}-template.csv`.

## Server functions

`src/server/imports.ts`: `parseCsv`, `autoMap`, `parseDate`, `dateColumnCheck`, `parseMoney`, `sha256`, `findSameFile`, `validateImport`, `commitImport`, `importHistory`, `getBatch`, `rollbackImport`, `errorsCsv`, `FIELDS`.
`src/server/exports.ts`: `inventoryCsv`, `labelsCsv`, `auditCsv`, `completeExport`, `restoreSql`, `photoChunks`, `photoList`, `photoZip`, `readItemFilter`, `toCsv`.
`src/server/team.ts`: `ROLE_INFO`, `listTeam`, `checkNewMember`, `addMember`, `updateMember`, `deactivateExpired`, `accessLog`, `logPasswordReset`, `getStudioSettings`, `saveBusiness`, `saveAccountingReview`, `systemCheck`, `storageRoundTrip`, `changeOwnPassword`, and `authAdmin` (`createUser`, `deleteUser`, `setPassword`, `verifyPassword`): the only code that calls the sign-in system with the service role key.

## Migration `0170_admin.sql` (additive)

- `profiles.expires_on date`.
- Trigger `profiles_keep_owner`: the database refuses to demote, deactivate or delete the only active owner, even for a privileged connection.
- `import_batch_entities` (batch, row number, entity, entity id, meta) with row level security: everything an import created, used by rollback.
- Extra policies that open `import_batches` and `import_keys` to owner/partner/inventory assistant **only where `kind = 'inventory'`**. Migration 0002 limits both tables to financial users, which would have blocked the inventory import the assignment gives to inventory assistants. Other kinds are unchanged.
- Functions: `app.claim_item_seq(n)` (moves the item counter past a hand-assigned number), `app.item_seq_last()`, `app.sync_lot_received(lot)` (keeps a purchase's received count right when floor staff, who cannot read purchases, add items to it; it counts items that are not `reserved_label` or `removed`), `app.log_access_event(...)` (owner only; records a password reset in `audit_log`).

## Imports: how they behave

- Flow: upload CSV, preview first 5 rows, column matching (auto-detected from header synonyms, every choice editable), check (read only), import, results with a downloadable list of rows to fix, history, Roll back.
- Limits: 5,000 rows and 4 MB per file. The 4 MB cap exists because Vercel refuses request bodies over 4.5 MB (https://vercel.com/docs/functions/limitations, read 2026-12-15).
- CSV reading (papaparse): byte order mark, quoted fields with commas and line breaks, blank lines. Row numbers match the spreadsheet (header is row 1).
- Money: `$1,234.50` style accepted; negative amounts are a row error.
- Dates: `YYYY-MM-DD`, `M/D/YYYY`, `M/D/YY`. Read month first (US) unless the person picks "Day first" on the column screen, which says so in words. A value that cannot be month first (25/3/2026) is a row error, never swapped. Two-digit years mean 20xx. The column screen counts dates that only work one way and dates that could be read either way.
- Zero versus unknown: a blank cost stays unknown (null). A typed `0` is a row error unless "Zero means free" is ticked. Same rule for a purchase's merchandise cost.
- Each row is saved in its own savepoint, so a bad row is reported with its row number and the rest still import.
- Idempotency keys (all through `core.startImport / importOnce / finishImport`):
  - inventory: "your own row ID" column if mapped; else the item number if given; else a hash of the row's mapped values plus its position among identical rows in the file.
  - purchases: supplier + order number; else row hash as above.
  - sales: kind `sales:<channel key>`, key `order number|item number` (or `|item number|date` when there is no order number).
  - Consequence to know: an inventory or purchase row with no ID that is byte-for-byte the same as one imported earlier (in any file) is treated as already imported. That is what makes re-uploading safe; to add genuinely identical new rows, change the notes or add a row ID.
- Same file again (same SHA-256): a warning with a required tick box before checking; the import then adds nothing.
- Inventory: finds or creates products by (brand, name, model) and sizes by (size, color), case-insensitive. Item number rules: an existing reserved label is attached; a number in use is a row error; an unused number is claimed and the counter is moved past it; a number more than 100,000 beyond the newest is a row error (typo guard); a numbered row must have quantity 1. Unknown shelf is a row error unless "Create missing shelves" is ticked. Cost is per item, and only for owner or partner with financial access; for everyone else the cost column is dropped on the server regardless of what the browser sends.
- Sales: every sale goes through `core.recordSale`. Blank fee columns mean fees are estimated from the channel's settings and flagged as estimates (that is `recordSale`'s behavior). "These orders have already shipped" marks the order and item shipped so old sales stay out of the packing list. Sold date is stored at 12:00 UTC of that day.
- Purchases: the order number is also written into the purchase's notes (there is no column for it).

### Rollback
All or nothing. If anything blocks, nothing changes and the screen lists what is in the way.
- inventory: blocked by any item that has a sale, photo, listing, a move after the import, or a status other than in stock. Otherwise items become `removed`, lose their shelf, and their numbers are never reused (reserved labels that the import attached are also retired, not returned to the label pool). Products, sizes and shelves the import created are left in place.
- purchases: blocked by any purchase with items or a receipt attached. Otherwise the purchases are deleted. Suppliers stay.
- sales: blocked by any sale with a refund. Otherwise sales are set to `canceled`, items go back to their earlier status, and orders the import created are deleted if no live sale remains on them.
- The batch is marked `rolled_back` and its keys are freed, so the file can be imported again.
- Owner or partner only.

## Exports

- Human CSVs (inventory, labels, shelf check) start with a byte order mark for Excel and prefix a leading `= + @` in text cells with an apostrophe so a spreadsheet will not run them as formulas.
- Complete export: tables are discovered from `information_schema`, so tables added by other modules are included without code changes. Whether a person can read a table is asked of the database by evaluating that table's read policies for them; tables they cannot read are left out and listed under `skipped` in `manifest.json`. The zip holds one CSV per table, `manifest.json` (row counts, columns, counters, export time, `complete: true|false`) and `restore.sql`. It is written to the response as it is produced.
- Data CSVs in the zip are exact (no apostrophe prefix), written so Postgres `COPY` reads the same values back: empty cell = unknown/null, `""` = empty text.
- Photo backup: split by item number range into parts of about 150 MB or 250 photos (whichever comes first), plus separate parts for product-level photos. Each part is a zip of the original files, stored without recompression, with `photos.csv` (`item_number, shot, file, problem`). Files are read one at a time. A file missing from storage is noted in `photos.csv` and the rest continue.

### Practical limits (stated in the UI too)
- Each download is one request and must finish inside the hosting time limit. The export routes set `maxDuration = 300`. Vercel's published limits on 2026-12-15 (https://vercel.com/docs/functions/limitations): Hobby 300 s default and maximum; Pro and Enterprise 300 s default, 800 s maximum; memory 2 GB on Hobby, up to 4 GB on Pro. Streamed responses are exempt from the 4.5 MB response cap.
- Not measured: how long a 150 MB photo part takes on Vercel with Supabase storage. If parts time out, lower `maxBytes` / `maxPhotos` in `photoChunks`.
- Receipt files (`documents/*`) are **not** in any export. Only the `documents` table rows are. This is a gap.

## Team

- Roles and descriptions are in `ROLE_INFO`, written from the policies in `0002_security.sql`.
- Add a person: owner sets a temporary password; the sign-in is created with `supabase.auth.admin.createUser({ email, password, email_confirm: true })` using the service role key on the server, then the profile row is inserted as the owner under row level security. If the profile insert fails the sign-in is deleted again. No email is sent. In local mode the `auth.users` row is created with `crypt()`.
- Optional alternative, not built: email invitations (`inviteUserByEmail`) need SMTP configured in Supabase (Authentication, Emails) and a set-password page.
- Financial access toggle, on/off toggle (one tap, takes effect at once because every policy checks `profiles.active`), end date, password reset by owner, change own password.
- Access history: `audit_log` rows for `profiles`, in plain words, plus owner password resets. Visible only to people with financial access because that is who `audit_log`'s policy admits.

## Settings

Business name and owner name (`settings.business`), default label size and barcode style (`settings.label`, saved through `server/labels.ts`'s `saveLabelSettings`), bookkeeping note with "reviewed with my accountant" and date (`settings.accounting`), AI status (set / not set for `ANTHROPIC_API_KEY` and `AI_MODEL`, never the values), storage status, system check, install steps. Saves merge into the existing JSON so other modules' fields under the same key survive.

System check items: database reachable, storage write-then-read of a small file under `tmp/system-check/` (then removed), sign-in mode, service role key present, AI configured, Whatnot token present, cron secret set, build commit. Booleans and labels only.

## Service worker

`public/sw.js` caches only `/_next/static/*`, the icons and the favicon (stale-while-revalidate). It does not handle non-GET requests or other origins, and it never stores pages, API responses, photos or files. Page loads with no connection get a small inline "You're offline. Reconnect to keep working." page. Registered in production only by `SwRegister`.

## What was tested, and how

`npx vitest run tests/imports.test.ts tests/exports.test.ts tests/team.test.ts` : 3 files, 35 tests, all passing on 2026-12-15. `npx tsc --noEmit` reported no errors for the whole repo at that time. ESLint reported nothing for my files.

- imports (17): CSV reading (BOM, quotes, blank lines, row numbers), money, dates including the day-first refusal, header auto-detect, the three templates; 50-row inventory import with quantities gives the exact item count with distinct IDs and 10 products; re-import adds nothing and the same-file lookup finds the first batch; zero cost rejected unless ticked and blank cost stays null; bad rows reported by row number while good rows import; item number rules (reserved label, in use, claimed, repeated, typo) and the counter moving past a claimed number; inventory assistant import with the cost column ignored and no access to other import kinds or rollback; inventory rollback (blocked by a photo, then items `removed`, keys freed, re-import gets new numbers); purchases import, unknown merchandise, idempotent by order number, rollback blocked by an attached item then succeeding; sales import through `recordSale` with exact profit, unknown item / repeated item / missing price / unknown marketplace as row errors, an already-sold item as a row error, idempotent re-import, rollback blocked by a refund then succeeding, and the "already shipped" option.
- exports (8): inventory CSV with and without costs (and the database refusing costs to a non-financial user even if asked), label CSV columns and filters, shelf-check CSVs, complete export containing every table in `information_schema` with row counts equal to a privileged count, no financial tables and no cost values for a non-financial user, accountant gets money tables, **restore.sql loaded into a fresh database with identical counts, unknown costs still unknown, counters continuing, and a refusal to load over existing data**, the route's streaming helper producing a valid zip, photo parts and photo zip byte-for-byte with a missing file noted.
- team (10): the six cases in the assignment, plus owner-only enforcement straight at the database, the last-owner trigger for a privileged connection, password reset and own password change, access history wording, settings merge and permissions, and the storage round trip.

## NOT done or NOT verified

1. **No page or route was ever rendered or called over HTTP.** The conventions forbid `next dev` and `next build`, and no dev server was running. Every page, server action, client component (import wizard, rollback button, forms) and route handler is type-checked only. The logic underneath them is tested; the screens are not. They need a click-through on a phone-width browser.
2. **Supabase paths not run** (need a real project and keys): `authAdmin.createUser / deleteUser / setPassword / verifyPassword` in Supabase mode, the storage delete in the system check, `supabase/storage.sql`, and everything in `0170_admin.sql` on a real Supabase database (it ran only on local Postgres 16).
3. **Service worker not run in any browser.** Install to home screen on a real iPhone or iPad not tried. The Android install wording in Settings is from memory, not checked on a device.
4. **Restore was verified only on local Postgres as a superuser.** `restore.sql` uses `set local session_replication_role = replica`; whether Supabase's `postgres` role may set that was not checked. Verify on your project before relying on it.
5. **Restore-from-export inside the app: not implemented.** Restoring is the documented `psql` procedure below.
6. Receipt files are not exported (see Exports).
7. Sales rollback does not put listings back to how they were, and does not remove the "take this listing down" to-dos that the sale created.
8. Expiry is enforced by the daily job and by the owner opening `/team`, not by the policies themselves. A helper whose end date has passed keeps access until one of those runs. Making it exact would mean adding the date check to `app.is_active()`, `app.my_role()` and `app.can_fin()`, which live in 0002; I did not override shared security functions. `expires_on < current_date` uses the database's date (UTC on Supabase).
9. A turned-off person can still read their own `profiles` row (0002's `profiles_read` policy, which the sign-in check relies on). Nothing else.
10. In Supabase mode a turned-off or removed person's sign-in still exists; they are stopped by the database rules and sent to "not invited". The sign-in itself is not banned or deleted.
11. `app.claim_item_seq` has a small race: if two sessions create items at the very moment a hand-assigned number is claimed, the counter could step back by one and the next automatic insert would fail on the unique constraint (it can never produce a duplicate number). Retrying succeeds.
12. Password changes in Supabase mode use the service role key after checking the current password with a throwaway sign-in. Other devices stay signed in.
13. The system check's "Whatnot token" and "cron secret" lines only say a value exists, not that it works.
14. Supabase's newer publishable / secret API keys were not tested. `.env.example` tells the owner to use the legacy `anon` and `service_role` keys. Supabase's API keys page (https://supabase.com/docs/guides/api/api-keys, read 2026-12-15) says both systems work side by side and that the legacy keys are planned for deprecation in early 2027, so this needs revisiting.
15. `tx.unsafe` is used in one place (`exports.ts`, `visibility`) to evaluate policy expressions read from `pg_policies`. The text comes from the database catalog, not from any request.

## Backup and recovery procedure

There are three layers. Keep all three.

### 1. Supabase's own database backups
From https://supabase.com/docs/guides/platform/backups, read 2026-12-15. Check your plan in the dashboard (Database, Backups); plans change.
- Daily backups are for paid plans: Pro keeps 7 days, Team 14 days, Enterprise up to 30 days.
- The page does not say Free projects get backups; it tells free-tier projects to export regularly themselves. **Treat a Free project as having no automatic backup. Verify on your plan.**
- Point-in-Time Recovery is a paid add-on on Pro, Team and Enterprise that restores to a chosen moment (worst case about two minutes of loss). Turning it on replaces daily backups.
- Restoring from the dashboard takes the project offline while it runs.
- **Database backups do not include files in Storage** (photos, receipts). Only the app's photo backup or your own copy of the bucket protects those.
- Deleting a project deletes its backups permanently.

### 2. The app's complete data download (owner-held)
`/data`, "Download all my data", signed in as the **owner** (other accounts get a partial file, and `manifest.json` says `"complete": false`). Suggested habit: monthly, and before any big import. Store it like bank statements. It has no photos, no receipt files and no passwords.

### 3. Photo backup
`/data`, "Photo backup": download every part. Each zip has `photos.csv`; check its `problem` column is empty.

### Restoring the data download into a new project
Done by whoever maintains the site. Needs `psql`.
1. Create a new Supabase project. Apply every file in `supabase/migrations/` in name order, then `supabase/storage.sql`.
2. Unzip the data download. Open `manifest.json` and confirm `"complete": true`.
3. From inside the unzipped folder: `psql "<direct or session connection string, port 5432>" -f restore.sql`. The script refuses to run if the database already has items or team members, loads every table with triggers off (so no second audit trail is written), and sets the counters so item numbers continue and are never reused. If it stops on `session_replication_role`, see item 4 under "NOT verified".
4. Sign-ins are not in the export. For each person, create a sign-in in the new project (Authentication, Users), then point their team row at it: `update profiles set user_id = '<new auth user id>' where email = '<their email>';`. Do the owner first. Not tested end to end on Supabase.
5. Photos: upload the photo backup files back to the private bucket at the paths recorded in `photos.storage_path` (the `photos.csv` in each zip lists the zip's file names, and `photos.csv` from the data export has `storage_path`). There is no tool for this step; it is manual or needs a small script. Not tested.
6. Point Vercel's Production variables at the new project, redeploy, and run Settings, System check.
7. Compare row counts against `manifest.json`.

## Deployment variables

Full list with where to find each value: `.env.example`. Summary:

| Variable | Secret? | Needed | Notes |
|---|---|---|---|
| `DATABASE_URL` | secret | yes | Supabase transaction pooler string, port 6543 (Connect dialog). Source: https://supabase.com/docs/guides/database/connecting-to-postgres, read 2026-12-15 |
| `AUTH_MODE` | no | yes | `supabase` on any deployed site |
| `NEXT_PUBLIC_SUPABASE_URL` | public | yes | |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | public | yes | |
| `SUPABASE_SERVICE_ROLE_KEY` | secret | yes | storage, adding people, passwords |
| `STORAGE_BUCKET` | no | default `private` | must match `supabase/storage.sql` |
| `STORAGE_MODE`, `LOCAL_STORAGE_DIR`, `ALLOW_LOCAL_AUTH`, `AUTH_SECRET`, `DB_POOL_MAX` | `AUTH_SECRET` secret | development only / optional | |
| `ANTHROPIC_API_KEY`, `AI_MODEL` | key is secret | optional | both needed to turn AI help on |
| `WHATNOT_API_TOKEN`, `WHATNOT_LIVE_SYNC` | token is secret | optional | |
| `CRON_SECRET` | secret | for scheduled jobs | |

Use two Supabase projects. In Vercel, scope the production project's values to Production and the development project's values to Preview and Development.

Storage bucket: `supabase/storage.sql` inserts the bucket with `public = false` and adds no policies. Sources read 2026-12-14/15: SQL shape from https://supabase.com/docs/guides/storage/buckets/creating-buckets ; "Storage denies every file operation until a policy on the `storage.objects` table allows it" and "Requests made with a secret key skip every policy" from https://supabase.com/docs/guides/storage/security/access-control .

## Observations about shared files (not edited)

- `src/proxy.ts`: `/api/health` is not public (wiring request 3).
- `.gitignore`: ignores `.env.example` (wiring request 4).
- `src/lib/nav.ts`: `/data` and `/settings` visibility (wiring request 5).
- `next.config.ts` sets `serverActions.bodySizeLimit: "25mb"`, but Vercel's 4.5 MB request limit applies first on the live site. Any module uploading files through a server action is subject to it.
