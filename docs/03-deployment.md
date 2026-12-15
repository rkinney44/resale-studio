# Deployment and maintenance

For Rob. This is the first deployment, step by step, then routine maintenance.

**Status: nothing in this document has been run.** No Supabase project, Vercel project or GitHub repository exists yet. The app has only run on a local computer with stand-ins for Supabase sign-in and Supabase storage. Every step below is **Built, not yet run** until you do it. Section 9 is the checklist that turns those into Tested.

Rules for the whole process:

- Never paste a key, token, password or connection string into chat, email, a ticket or a screenshot. Never commit one.
- Real values go in two places only: Vercel's Environment Variables, and a `.env.local` file on your own computer (git ignores it).
- Dashboards change their labels. Where this guide names a button, follow the dashboard's current wording if it differs.
- Plan limits and prices are not stated here unless a source and date are given. For anything else: check current terms.

## What you will end up with

| Piece | Count | Purpose |
|---|---|---|
| Supabase organization | 1, separate from other work | Keeps this business's data and billing apart |
| Supabase projects | 2: production and development | Real records, and a safe place to try things |
| GitHub repository | 1, private | Source code |
| Vercel project | 1 | Hosts the app. Production uses the production database. Previews use the development database. |

## 1. Create the Supabase organization and two projects

1. Sign in to the Supabase dashboard.
2. Create a new organization for this business. Do not reuse an organization that holds other projects.
3. Pick a plan. Check current terms. One thing to decide now: backups. See [09 Backup and recovery](09-backup-and-recovery.md), which cites Supabase's backup page.
4. Create project one, named for production (for example `resale-studio-prod`). Choose a region near the business. Generate a strong database password and save it in a password manager.
5. Create project two, named for development (for example `resale-studio-dev`), with a different database password.
6. In each project, open Authentication settings and turn off public sign-ups ("Allow new users to sign up" or the current equivalent). The app has no sign-up page, and people are added by the owner. This closes the door on strangers creating a sign-in. Not verified here: whether this setting affects the app's own "Add a person" (it uses the admin API with the service role key). Check it in step 9.

## 2. Apply the database migrations, in order

Do this for **both** projects. Start with development.

The files, in the order they must run:

| # | File | What it adds |
|---|---|---|
| 1 | `supabase/migrations/0001_schema.sql` | Tables, item numbering, audit triggers |
| 2 | `supabase/migrations/0002_security.sql` | Row level security, roles, first-owner rule |
| 3 | `supabase/migrations/0003_seed.sql` | Starting places to sell and default settings |
| 4 | `supabase/migrations/0004_reporting.sql` | Profit view and item view |
| 5 | `supabase/migrations/0110_inventory.sql` | Search indexes and functions |
| 6 | `supabase/migrations/0130_money.sql` | Cost review table |
| 7 | `supabase/migrations/0140_selling.sql` | Quantity listings, take-down function |
| 8 | `supabase/migrations/0150_whatnot.sql` | Show planned price |
| 9 | `supabase/migrations/0160_ops.sql` | To-do data column |
| 10 | `supabase/migrations/0170_admin.sql` | Import rollback, end dates, last-owner guard |
| 11 | `supabase/migrations/0900_rls_performance.sql` | Security checks evaluated once per query |
| 12 | `supabase/migrations/0910_integration.sql` | Business time zone, exact end-date expiry |
| then | `supabase/storage.sql` | The private file bucket. Not a migration. Run once per project. |

File name order is the correct order. `0900` must run after every file that adds policies, and `0910` after `0900`.

### Option A: psql (recommended)

Supabase's connection guide says migrations should use the direct connection, and that an IPv4-only network should use the session pooler instead (https://supabase.com/docs/guides/database/connecting-to-postgres, read 2026-12-15, page copy dated 2026-12-14).

1. In the project, click **Connect** at the top of the page. Copy the **Direct connection** string (port 5432). If your network cannot reach it, copy the **Session pooler** string (port 5432) instead. Do not use the transaction pooler (port 6543) for this.
2. Put the password into the string. Keep it in a shell variable so it does not land in files:

   ```bash
   read -s DBURL        # paste the full connection string, press Enter
   export DBURL
   ```

3. From the project folder, run every migration in order, stopping on the first error:

   ```bash
   for f in supabase/migrations/*.sql; do
     echo "== $f"
     psql "$DBURL" -v ON_ERROR_STOP=1 -q -f "$f" || break
   done
   psql "$DBURL" -v ON_ERROR_STOP=1 -q -f supabase/storage.sql
   ```

4. Close the terminal when done so the variable is gone.

### Option B: the Supabase SQL Editor

1. Open **SQL Editor** in the project.
2. Open the first file from the table above on your computer, copy all of it, paste, and run.
3. Confirm it reports success before going on. If one fails, stop and fix it. Do not skip ahead.
4. Repeat for each file in the table, in order, then `supabase/storage.sql`.

### Check the result (either option)

Run these in the SQL Editor:

```sql
-- expect 10 rows (Whatnot, eBay, ... Vinted)
select key, name from channels order by sort;

-- expect zero rows: every table has row level security on
select tablename from pg_tables where schemaname = 'public' and not rowsecurity;

-- expect public = false
select id, public from storage.buckets where id = 'private';

-- expect zero rows that mention the bucket
select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects';

-- expect zero rows: nothing granted to anonymous visitors
select table_name, privilege_type from information_schema.role_table_grants
where grantee = 'anon' and table_schema = 'public';
```

### Things that could differ on Supabase (never run there)

| Risk | Why | If it fails |
|---|---|---|
| `pg_trgm` index creation in `0110` | The migration expects the extension's schema to be on the search path. That was confirmed on local Postgres only. | Enable `pg_trgm` under Database, Extensions, then rerun `0110`. |
| The anon grant check returns rows | Supabase sets its own default privileges for new tables. The migrations revoke them, but this was not run on Supabase. | Run `revoke all on all tables in schema public from anon;` and recheck. Row level security still blocks anonymous reads, but fix it anyway. |
| Any other error | Every migration ran only on local Postgres 16. | Stop. Note the file and the message. Do not continue to later files. |

## 3. Create Kaitlyn's sign-in before anyone opens the site

**The bootstrap rule** (migration `0002`, function `app.bootstrap_owner`): when the team is empty, the first person who signs in becomes the owner, with money access. After that, a signed-in person who is not on the team gets a "not invited" page and no data. Only the owner adds people.

So the first sign-in must be Kaitlyn's, and it must happen before the address is shared.

1. In the **production** project open **Authentication**, then **Users**.
2. Add a user with Kaitlyn's email and a strong temporary password. Mark the email as confirmed ("Auto confirm user" or the current equivalent) so no confirmation email is needed.
3. Do not create any other user yet.
4. After deployment (step 7), Kaitlyn signs in first. She becomes the owner. Then she changes her password under More, Settings, **Change my password**.
5. Confirm it in the SQL Editor: `select email, role, active from profiles;` should show one row, role `owner`.

If the wrong person became owner: do not try to delete the row with SQL. The database refuses to remove the only owner. Instead, sign in as that person, open More, Team, add Kaitlyn with the role Owner, then have Kaitlyn sign in and turn the other person off.

Repeat with your own test email in the **development** project.

## 4. Environment variables

`.env.example` lists every variable with comments. `src/lib/env.ts` is where the app reads them.

| Variable | Where to find the value | Secret or public | Vercel environment |
|---|---|---|---|
| `DATABASE_URL` | Supabase, **Connect**, **Transaction pooler** string (port 6543). Replace the password placeholder. Percent-encode special characters in the password. | Secret | Production: production project. Preview and Development: development project. |
| `AUTH_MODE` | Type `supabase` | Not secret | All |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase, **Connect**, or Settings, API Keys. Looks like `https://<project-ref>.supabase.co` | Public | Per project, as above |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase, Settings, **API Keys**, legacy `anon` key | Public | Per project |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase, Settings, **API Keys**, legacy `service_role` key | Secret. It bypasses every security rule. | Per project |
| `STORAGE_BUCKET` | Type `private` (must match `supabase/storage.sql`) | Not secret | All |
| `AUTH_SECRET` | Make one: `openssl rand -hex 32` | Secret | All. Use a different value for Production. |
| `CRON_SECRET` | Make one: `openssl rand -hex 32` | Secret | Production |
| `BUSINESS_TZ` | Optional. Defaults to `America/Chicago`. | Not secret | All, only if changing it |
| `ANTHROPIC_API_KEY`, `AI_MODEL` | Optional. Both needed to turn AI help on. Leave empty to run without AI. | Key is secret | Production, later |
| `WHATNOT_API_TOKEN` | Optional. See [07 Marketplaces and Whatnot](07-marketplaces-and-whatnot.md). | Secret | Production, later |
| `WHATNOT_LIVE_SYNC` | Leave unset | Not secret | None |
| `DB_POOL_MAX` | Optional. Default 5. | Not secret | Only if you see connection errors |

Never set these on Vercel: `ALLOW_LOCAL_AUTH`, `STORAGE_MODE=local`, `LOCAL_STORAGE_DIR`, `AUTH_MODE=local`. The app refuses to start in local sign-in mode on Vercel.

Notes:

- **`AUTH_SECRET` on the live site.** `.env.example` calls it development only. That comment is out of date. The app also uses it to sign the short-lived tickets for uploads over 3 MB (`src/lib/uploads.ts`). If it is not set, the app signs those tickets with the service role key instead. Set `AUTH_SECRET` so the service role key is not used for that.
- **`BUSINESS_TZ`** is read by the app (`src/server/reports.ts`) but is not listed in `.env.example`.
- **Key names.** Supabase's API keys page says the legacy `anon` and `service_role` keys keep working alongside the newer publishable and secret keys, that all of them are under Settings, API Keys, and that the legacy keys are being deprecated in early 2027 (https://supabase.com/docs/guides/api/api-keys, read 2026-12-15). This app has only been built against the legacy keys, and even those have not been run. Check the current key names when you create the projects, and plan to retest when Supabase retires the legacy keys.
- **Transaction pooler.** The app turns prepared statements off, which that mode requires (`src/lib/db.ts`). Source for which string to use: https://supabase.com/docs/guides/database/connecting-to-postgres, read 2026-12-15.

## 5. Create a private GitHub repository and push

The project folder already has a local git repository on branch `main`, but only the starter commit is in it. The app itself is not committed yet.

1. Check that no secrets will be committed:

   ```bash
   git status --short
   git check-ignore .env.local      # should print .env.local
   ```

   `.env.local`, `.next`, `node_modules` and `.localdb` are ignored. `.env.example` is committed on purpose and holds no values.
2. Commit:

   ```bash
   git add -A
   git commit -m "Resale Studio"
   ```

3. On GitHub create a new repository. Set it to **Private**. Do not add a README or license there.
4. Push:

   ```bash
   git remote add origin <the repository address GitHub shows you>
   git push -u origin main
   ```

## 6. Import into Vercel and set the variables

1. In Vercel choose to add a new project and import the GitHub repository. Grant Vercel access to that one repository only.
2. Framework: Next.js (detected). Leave build settings at their defaults.
3. Before the first deploy, open the Environment Variables section and enter the variables from the table in step 4:
   - Enter each one **twice**: once for **Production** with the production project's values, once for **Preview** and **Development** with the development project's values.
   - Mark secret values as sensitive if Vercel offers that.
4. Deploy.
5. Plan and limits: check current terms. Two facts that affect this app, from Vercel's docs:
   - Request bodies over 4.5 MB are refused, and function time limits depend on the plan (https://vercel.com/docs/functions/limitations, read 2026-12-15, as recorded in `docs/_notes/admin.md`). This is why large photos and receipts go straight to storage, and why big exports are split into parts.
   - On the Hobby plan a scheduled job may run only once per day and may start at any point within its scheduled hour (https://vercel.com/docs/cron-jobs/usage-and-pricing, read 2026-12-15, page copy dated 2026-12-14). Both jobs in `vercel.json` fit that rule.

## 7. Scheduled jobs and `CRON_SECRET`

`vercel.json` schedules two jobs:

| Job | Schedule (UTC) | What it does |
|---|---|---|
| `/api/cron/daily` | `0 11 * * *` (5 am Central standard time, 6 am Central daylight time) | Creates Heads Up notices, turns off helpers whose end date has passed |
| `/api/cron/weekly` | `30 11 * * 1` (Mondays) | Weekly notices and summary |

1. Make sure `CRON_SECRET` is set for Production (step 4), then redeploy. Vercel's docs say a deployment keeps the value it was built with, so a change takes effect only after the next deployment.
2. Vercel's docs say it sends the value as `Authorization: Bearer <value>` when it calls the job, runs scheduled jobs only on the production deployment, and does not retry a failed run. The app's handlers answer 503 when the secret is not configured and 401 when the caller's secret is wrong (Tested locally).
3. To see runs: in the Vercel project open Observability, Schedules, Cron Jobs, then **View Logs** for the job.

Source for items 1 to 3: https://vercel.com/docs/cron-jobs/manage-cron-jobs, read 2026-12-15, page copy dated 2026-12-14. The same page calls Cron Jobs a legacy feature that will be migrated to "Schedules". Check current terms when you set this up.

If the job never runs, the app still works: an owner or partner with money access opening Home triggers the same notices at most once an hour, and helper end dates are enforced by the database regardless.

## 8. Confirm nothing is public

Do each check on the production address.

| Check | How | Expected |
|---|---|---|
| Signed-out visitors see nothing | Open the site in a private browser window. Try `/inventory` and `/money`. | Redirected to the sign-in page |
| Health address reveals nothing | Open `/api/health` | `{"ok":true}` and nothing else |
| Search engines are told to stay away | `curl -sI https://<your address>/login` | A header `x-robots-tag: noindex, nofollow, noarchive` |
| Other safety headers | Same command | `x-frame-options: SAMEORIGIN`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer` |
| Scheduled job addresses need the secret | `curl -si https://<your address>/api/cron/daily` | 401 (or 503 if `CRON_SECRET` is not set) |
| Row level security on every table | The SQL in step 2 | Zero tables without it |
| File bucket is private with no policies | The SQL in step 2 | `public = false`, no policies |
| No grants to anonymous visitors | The SQL in step 2 | Zero rows |
| The public key alone reads nothing | In a terminal: `curl -s "https://<project-ref>.supabase.co/rest/v1/items?select=*" -H "apikey: <anon key>"` (type the key at the prompt, do not save the command) | A permission error or an empty list. Never rows. |
| Sign-ups are closed | Supabase, Authentication settings | New user sign-ups off |

Also keep the GitHub repository private, and turn on two-step sign-in for the GitHub, Vercel and Supabase accounts.

Not verified here: how Vercel preview deployments are protected on your plan. Preview addresses run the same app and require sign-in, and they point at the development database. Check current terms for preview protection.

## 9. First-run verification checklist

These exercise the paths that have never run. Do them on the **development** deployment first, then on production. Record the result of each.

| # | Step | Passes when | Path it proves |
|---|---|---|---|
| 1 | Open `/api/health` signed out | `{"ok":true}` | Deployment answers |
| 2 | Sign in with the user from step 3 | You land on Home. `profiles` has one owner row. | Supabase sign-in, first-owner rule |
| 3 | More, Settings, **Run system check** | Database, storage and sign-in lines are good | Database connection, storage write and read with the service role key |
| 4 | More, Photos, pick an item, take or choose a photo **over 3 MB** | The photo appears on the item. In Supabase Storage the file is under `photos/<item number>/`. | Signed upload link straight to Supabase Storage, signed viewing links |
| 5 | Take a small photo (under 3 MB) | Appears on the item | Upload through the server |
| 6 | Remove that photo (owner) | It is gone from the item and from the bucket | File delete |
| 7 | More, Purchases, Receipts: upload a receipt PDF or photo | It appears and opens for review. Note whether a PDF previews inside the page. If the preview is blank, the "Open the receipt full size" link should still work. | Receipt storage, money-only file access |
| 8 | More, Labels, **Print one test label** | A PDF opens. Print it and scan it (see [04 Hardware and printing](04-hardware-and-printing.md)). | Label PDF on the live site, printer, scanner |
| 9 | More, Team, **Add a person** with a test email, as Inventory assistant | They can sign in in a private window, see Inventory, and cannot open Money | Creating sign-ins with the service role key, role rules on Supabase |
| 10 | Turn that person off | Their next page load shows "not invited" or the sign-in page | Immediate turn-off |
| 11 | More, Settings, **Change my password** | Sign out and back in with the new one | Password change in Supabase mode |
| 12 | The morning after deploying, check the cron logs (step 7) | A 200 for `/api/cron/daily` | Vercel scheduled job with `CRON_SECRET` |
| 13 | On Kaitlyn's iPhone: install to the Home Screen, sign in, scan a label with the camera | Works | Real device, camera, installed app |
| 14 | More, Import & Export, **Download all my data** as owner | A zip downloads. `manifest.json` says `"complete": true`. | Export on the live site |
| 15 | Add an order label file to an order (under 4 MB) | It attaches and opens | Server upload of label files |

If step 4 fails but step 5 works, large uploads are the problem. Photos over about 4 MB will not save until it is fixed. Check that `SUPABASE_SERVICE_ROLE_KEY` and `STORAGE_BUCKET` are right, then look at the browser's network tab for the failed request to the Supabase address.

## Maintenance

### Applying a future migration

1. Add the new `.sql` file to `supabase/migrations/` with a number higher than the last one. Never edit a file that has already been applied.
2. Apply it to the **development** project first (psql or SQL Editor), then test on a preview deployment.
3. Take the owner's complete data download (More, Import & Export) before touching production.
4. Apply it to **production**, then deploy the matching code.
5. If the file adds row level security policies that call `app.` functions, rerun `0900_rls_performance.sql` afterwards. It is safe to run repeatedly.

There is no migration tracking table. Keep a short note of which files have been applied to which project.

### Rotating keys

| Key | Steps |
|---|---|
| Database password | Reset it in Supabase (Connect dialog or Database settings). Update `DATABASE_URL` in Vercel. Redeploy. |
| `SUPABASE_SERVICE_ROLE_KEY` and anon key | Follow the dashboard's current steps under Settings, API Keys. Update Vercel. Redeploy. Run System check. |
| `AUTH_SECRET` | Replace the value in Vercel. Redeploy. Uploads in progress at that moment fail and can be retried. |
| `CRON_SECRET` | Replace the value in Vercel for Production. Redeploy. Check the next run's log. |
| `WHATNOT_API_TOKEN` | Regenerate or delete it in Whatnot's developer dashboard. Update Vercel. Redeploy. Use Test connection. |
| `ANTHROPIC_API_KEY` | Replace it in the Anthropic console. Update Vercel. Redeploy. |

A running deployment keeps its old values. Always redeploy after changing a variable. If a key may have leaked, rotate it first and investigate second.

### Updating dependencies

1. On a branch: `npm outdated`, then update a few packages at a time.
2. Run `npm run typecheck`, `npm test` and `npm run build`. All must pass.
3. Push the branch, open the preview deployment (development database) and click through the first-run checklist items 2 to 8.
4. Merge to `main` to deploy production.

Take extra care with `next`, `@supabase/ssr`, `@supabase/supabase-js` and `postgres`. `AGENTS.md` warns that this Next.js version differs from older ones. Read its upgrade notes before a major version change.

### Changing the business time zone

It is set in two places and both must match:

1. App: set `BUSINESS_TZ` in Vercel (for example `America/New_York`) and redeploy.
2. Database: in the SQL Editor run
   `update settings set value = value || '{"timezone":"America/New_York"}' where key = 'business';`

### Where the logs are

| What | Where |
|---|---|
| App errors and page requests | Vercel project, Logs |
| Scheduled job runs | Vercel project, Observability, Schedules, Cron Jobs, View Logs |
| Build failures | Vercel project, Deployments, the failed deployment |
| Database and sign-in logs | Supabase project, Logs |
| Who changed money records or team access | In the app: More, Money, Change history, and More, Team |
| Import results | In the app: More, Import & Export, Import history |

The app has no error-reporting service connected. Problems surface in the Vercel logs and on the System check screen.
