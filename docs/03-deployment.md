# Deployment runbook

For Rob. First deployment, in order, then routine maintenance.

**Status: Built, not yet run.** No Supabase project, Vercel project, GitHub repository, email service or push key existed when this was written. Every script below was run against a local Postgres 16 database only (see the table in section 12). Nothing here has touched a real service. Section 11 is the checklist that changes that.

What you do yourself, because it needs your identity: create the accounts and projects, paste values, run four commands, click two settings. Everything else is scripted.

Rules for the whole process:

- Never paste a key, token, password or connection string into chat, email, a ticket or a screenshot. Never commit one.
- Secrets go in three places only: Vercel's Environment Variables, GitHub environment secrets (one value, for the optional migrate workflow), and your own shell for the length of one command.
- The scripts read secrets from the environment, never from arguments, and never print them.
- Dashboards rename things. Where a label here differs from what you see, follow the dashboard.
- Prices and plan limits: check current terms. Where this page states one, the source and the date read are given.

## What you end up with

| Piece | Count | Purpose |
|---|---|---|
| Supabase organization | 1, separate from other work | This business's data and billing, apart from everything else |
| Supabase projects | 2: production and development | Real records, and a place to try things. They never share data. |
| GitHub repository | 1, private | Source code, CI |
| Vercel project | 1 | Production uses the production project. Preview and Development use the development project. |

## 1. Create the Supabase organization and two projects

1. In the Supabase dashboard, create a new organization for this business.
2. Choose a plan (check current terms). Backups depend on it: see [09 Backup and recovery](09-backup-and-recovery.md).
3. Create the **production** project (for example `resale-studio-prod`). Pick a region near the business. Generate a strong database password and keep it in a password manager.
4. Create the **development** project (for example `resale-studio-dev`) with a different password.
5. For each project, note its **project ref**: the short id in its address, `https://<project-ref>.supabase.co`.
6. For each project, open **Settings, API Keys** and create (or copy) a **publishable key** (`sb_publishable_...`) and a **secret key** (`sb_secret_...`). Do not use the legacy `anon` and `service_role` keys.

Why the new keys: Supabase's API keys page says the publishable key is the low-privilege key that is safe to expose, the secret key is for backends only and bypasses row level security, a secret key does not work in a browser, and "Supabase is deprecating the `anon` and `service_role` keys in early 2027" (https://supabase.com/docs/guides/api/api-keys, read 2026-12-15). The same page says the legacy keys stay valid until you disable them in Settings, API Keys. Once step 11 passes, disable them there.

## 2. Create the GitHub repository and push

```bash
git status --short
git check-ignore .env.local        # must print .env.local
git add -A && git commit -m "Resale Studio"
```

Create a **private** repository on GitHub (no README, no license), then:

```bash
git remote add origin <the address GitHub shows>
git push -u origin main
```

The push starts `.github/workflows/ci.yml` (section 9). It needs no secrets.

## 3. Apply the database to both projects

Do development first, then production.

1. In the project, click **Connect**. Copy the **Direct connection** string. If your network has no IPv6, copy the **Session pooler** string (port 5432). Not the transaction pooler (port 6543). Source: https://supabase.com/docs/guides/database/connecting-to-postgres, read 2026-12-15.
2. Put it in your shell without it landing in a file or your history, then run the migration command:

```bash
read -rs DATABASE_URL && export DATABASE_URL     # paste the string, with the password filled in, then Enter
npm ci
npm run migrate -- --dry-run                     # lists what would run; changes nothing
npm run migrate                                  # command 1
```

What `npm run migrate` does (`scripts/migrate.mjs`):

- applies every file in `supabase/migrations/` in file name order, each in its own transaction with its record;
- records each in `public.schema_migrations` (file name, checksum, time);
- stops before touching anything if a file that already ran has been edited, and names the file;
- then runs `supabase/post-migrate.sql` (removes every permission from anonymous visitors, keeps owner provisioning private), re-runs the repeatable policy file when something new was applied, and creates the private file bucket (`supabase/storage.sql`).

Expected last line: `Done: N migration(s) applied. N recorded in total.` A second run prints `Up to date`.

If a file fails: it is rolled back whole, earlier files stay applied, later ones do not run. Fix the cause and run again. Known soft spot, never run on Supabase: the `pg_trgm` indexes in `0110`. If that file fails, enable `pg_trgm` under Database, Extensions and run again.

Check (SQL Editor), expecting no rows from the first two and `false` from the third:

```sql
select tablename from pg_tables where schemaname = 'public' and not rowsecurity;
select table_name from information_schema.role_table_grants where grantee = 'anon' and table_schema = 'public';
select public from storage.buckets where id = 'private';
```

Alternative to your own computer: the **Migrate database** workflow (section 9).

## 4. Close public sign-ups

The app has no sign-up page. People are added by the owner. Supabase must refuse sign-ups too, or a stranger could create a sign-in with the public key. A sign-in alone gets nothing (no team row means the "not on the team" page and no data), but close it anyway.

For each project (command 2):

```bash
read -rs SUPABASE_ACCESS_TOKEN && export SUPABASE_ACCESS_TOKEN    # Supabase dashboard, Account, Access Tokens
node scripts/configure-auth.mjs --project-ref <ref> --site-url https://<site address> --dry-run
node scripts/configure-auth.mjs --project-ref <ref> --site-url https://<site address>
unset SUPABASE_ACCESS_TOKEN                                       # then delete the token in the dashboard
```

It sets, through Supabase's Management API: sign-ups off, the Site URL, the allowed redirect for password reset links, and a reset email that links to this app's `/reset-password` page.

Then confirm by eye, in each project: **Authentication, Sign In / Providers**, "Allow new users to sign up" is off. Supabase's page says that with it disabled "only existing users can sign in" (https://supabase.com/docs/guides/auth/general-configuration, read 2026-12-15).

If the script fails, set those by hand in the dashboard. The script is Built, not yet run. Two things to know:

- Email templates: Supabase's email templates page says projects on the Free plan created on or after 2026-06-03 cannot edit templates while using the built-in email service (https://supabase.com/docs/guides/auth/auth-email-templates, read 2026-12-14). The script then applies everything else and says so. Reset emails still work, but only when the link is opened in the same browser that asked for it.
- Supabase's built-in email "has a rate limit of 2 emails per hour" and is best effort (https://supabase.com/docs/guides/auth/passwords, read 2026-12-15). That is enough for a one-person business, because the owner can also set anyone's password from the Team screen and you can make her a fresh link (section 6). For anything more, connect custom SMTP in Supabase.

The site address is not known until section 5 if you use Vercel's generated domain. Either add your own domain first, or run this step after section 5 and before section 6.

## 5. Create the Vercel project and set the variables

1. In Vercel, add a project and import the GitHub repository. Grant access to that one repository only.
2. Framework: Next.js. Set **Build Command** to `npm run build` (so the `prebuild` step runs; it writes the list of migrations the health check compares against).
3. Before the first deploy, enter the variables from section 7. Each one **twice**: scoped to **Production** with the production project's values, and scoped to **Preview** and **Development** with the development project's values. `PRODUCTION_PROJECT_REF` is the exception: the same value (the production ref) in all three.
4. Deploy.

Environments never share data, and the app enforces it (`src/lib/env.ts`, Tested): a deployment that is not production refuses to start if its database or Supabase address is the production project. The production deployment refuses to start if they are not. On Vercel it also refuses to start when `PRODUCTION_PROJECT_REF` is missing. If the first build fails with a message starting "Refusing to start" or "PRODUCTION_PROJECT_REF is not set", that guard is doing its job: fix the variables.

Never set on Vercel: `ALLOW_LOCAL_AUTH`, `AUTH_MODE=local`, `STORAGE_MODE=local`, `LOCAL_STORAGE_DIR`.

Limits that shaped the app, from Vercel's docs: request bodies over 4.5 MB are refused and function time limits depend on the plan (https://vercel.com/docs/functions/limitations, read 2026-12-15); on Hobby a scheduled job runs at most once a day, at any point within its hour (https://vercel.com/docs/cron-jobs/manage-cron-jobs, read 2026-12-14). Both jobs in `vercel.json` fit.

### Deployment protection

Source for this subsection: https://vercel.com/docs/deployment-protection, read 2026-12-15 (page dated 2026-09-15).

1. Project **Settings, Deployment Protection**.
2. Choose **Standard Protection** with **Vercel Authentication**. The page says Standard Protection "is available on all plans" and "protects all domains except production domains". Preview addresses and generated deployment addresses then need a Vercel sign-in with access to the project.
3. Do **not** choose All Deployments. It would put a Vercel sign-in in front of the production address, and Kaitlyn has no Vercel account.
4. Password Protection is not needed. The page lists it as a paid add-on on Pro and not available on Hobby (check current terms).

Production is protected by the app itself: every address needs a team sign-in except the five listed in section 10, and every response tells search engines to stay away.

Not verified: that Vercel's scheduled jobs pass through Standard Protection. The cron page says they are invoked "on the production deployment serving your production domain", which Standard Protection leaves open. Check the first run's log (section 8).

## 6. Create the owner

Signing in never makes anyone an owner. The owner is created once, by you (command 3):

```bash
read -rs DATABASE_URL && export DATABASE_URL                      # production, direct or session pooler string
read -rs SUPABASE_SECRET_KEY && export SUPABASE_SECRET_KEY        # production secret key
export NEXT_PUBLIC_SUPABASE_URL=https://<production ref>.supabase.co
node scripts/provision-owner.mjs --email <Kaitlyn's email> --name "Kaitlyn" --site-url https://<site address>
unset DATABASE_URL SUPABASE_SECRET_KEY
```

It creates her sign-in (already confirmed, random password nobody knows), creates her owner row through `app.provision_owner`, and prints **once** a one-time link where she chooses her own password. Send her that link directly.

| Situation | What to do |
|---|---|
| The link expired or was lost | Run again with `--recovery-link` added. Nothing else changes. |
| You would rather hand over a temporary password | Add `--temp-password`. It is printed once. She changes it under Settings, Change my password. |
| "Refused: an active owner already exists" | Correct. A second owner is added by the owner on the Team screen, or on purpose with `--add-second-owner`. |
| Development project | Same command with the development values and your own email. |

A signed-in browser session cannot run the provisioning function, and row level security refuses a direct write as well (Tested: `tests/infra.test.ts`).

## 7. Environment variables

`.env.example` documents each one. `src/lib/env.ts` is where the app reads them. A test fails if the code reads a variable that is missing from `.env.example`.

| Variable | Secret or public | Environments | Where the value comes from |
|---|---|---|---|
| `PRODUCTION_PROJECT_REF` | Public | All three, same value | The production project's ref |
| `DATABASE_URL` | Secret | Production: production project. Preview and Development: development project. | Supabase, Connect, **Transaction pooler** string (port 6543), password filled in |
| `NEXT_PUBLIC_SUPABASE_URL` | Public | Per project, as above | `https://<project-ref>.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Public | Per project | Supabase, Settings, API Keys, publishable key |
| `SUPABASE_SECRET_KEY` | Secret. Bypasses every data rule. | Per project | Supabase, Settings, API Keys, secret key |
| `AUTH_MODE` | Public | All | Type `supabase` |
| `AUTH_SECRET` | Secret | All, different value for Production | `openssl rand -hex 32` |
| `CRON_SECRET` | Secret | Production (and Preview if you want to call the deep health check there) | `openssl rand -hex 32` |
| `STORAGE_BUCKET` | Public | All | Type `private` |
| `RESEND_API_KEY` | Secret | Optional. Production. | Resend, API Keys |
| `EMAIL_FROM` | Public | Optional. Production. | A sender on a domain verified with Resend, like `Resale Studio <alerts@your-domain>` |
| `VAPID_PUBLIC_KEY` | Public | Optional. Per environment. | `node scripts/gen-vapid.mjs` |
| `VAPID_PRIVATE_KEY` | Secret | Optional. Per environment. | Same command |
| `VAPID_SUBJECT` | Public | Optional | `mailto:<your address>` |
| `ALERT_EMAIL` | Public | Optional. Production. | Your address, for error emails |
| `SENTRY_DSN` | Treat as secret | Optional | A Sentry project's DSN |
| `APP_URL` | Public | Optional | The site address. Worked out from the production domain on Vercel when unset. |
| `ANTHROPIC_API_KEY`, `AI_MODEL` | Key is secret | Optional. Both needed for AI help. | Anthropic console; a current model name |
| `AI_BASE_URL`, `AI_API_VERSION`, `AI_TIMEOUT_MS`, `AI_TOTAL_BUDGET_MS`, `AI_MAX_ATTEMPTS`, `AI_RETRY_BASE_MS` | Public | Leave unset | Tuning only |
| `WHATNOT_API_TOKEN` | Secret | Optional | See [07 Marketplaces and Whatnot](07-marketplaces-and-whatnot.md) |
| `WHATNOT_LIVE_SYNC` | Public | Leave unset | |
| `DB_POOL_MAX` | Public | Only if you see connection errors | Default 5 |
| `BUSINESS_TZ` | Public | Leave unset | The owner sets the time zone in Settings |

Legacy names `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are still read when the current names are empty, with a warning in the logs and a "Needs attention" line in the System check.

Scripts only, in your shell, never in Vercel: `SUPABASE_ACCESS_TOKEN`, and the direct `DATABASE_URL`.

GitHub: no repository secrets. The optional migrate workflow uses one **environment** secret, `DATABASE_URL`, in each of the `development` and `production` environments.

## 8. Scheduled jobs

`vercel.json` schedules `/api/cron/daily` (`0 11 * * *` UTC) and `/api/cron/weekly` (`30 11 * * 1`). They create Heads Up notices, turn off helpers past their end date, send due alerts, and record a heartbeat when every step finished.

1. `CRON_SECRET` must be set for Production before the deployment that should run them. Vercel's cron page says a deployment keeps the value it was built with, sends it as `Authorization: Bearer <value>`, runs jobs only on the production deployment, and does not retry a failed run (https://vercel.com/docs/cron-jobs/manage-cron-jobs, read 2026-12-14). Use letters and numbers only.
2. See runs under Observability, Schedules, Cron Jobs, **View Logs**. The same page calls Cron Jobs a legacy feature that will move to "Schedules": check current terms.

If the jobs never run, the app still works: notices appear when the owner opens Home, alerts go out after page loads, and helper end dates are enforced by the database.

## 9. CI and the migrate workflow

Both are **Built, not yet run**. They were checked to be valid YAML and nothing more.

| File | When | What |
|---|---|---|
| `.github/workflows/ci.yml` | Every push and pull request | Node 22, a Postgres 16 service, the database built from the migrations through `scripts/localdb.sh` and `scripts/migrate.mjs`, typecheck, lint, the full test suite, `next build` |
| `.github/workflows/migrate.yml` | Only when you start it from the Actions tab | Status, dry run or apply against the development or production project |

Setup for the migrate workflow (optional; section 3 does the same from your computer):

1. Repository **Settings, Environments**: create `development` and `production`.
2. In each, add the environment secret `DATABASE_URL` (direct or session pooler string).
3. On `production`, add yourself as a required reviewer and limit deployment branches to `main`, if your plan offers that. GitHub's documentation says private repositories need GitHub Pro, Team or Enterprise for environments and environment secrets, and is not clear about required reviewers on those plans (https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments, read 2026-12-03). Check current terms.
4. Whatever the plan: applying to production only runs from `main`, and only after you type the word `production` into the confirm box.

## 10. What is public

Tested (`tests/infra.test.ts`): the list below is exactly what a signed-out visitor can reach. A test fails if a new address becomes public.

| Address | What a stranger gets |
|---|---|
| `/login` | The sign-in form, and "Forgot your password?" |
| `/reset-password` | A form that only works with a valid one-time link |
| `/api/health` | `{"ok":true}`, or `{"ok":false}` with status 503 when the database does not answer within 3 seconds. Nothing else. |
| `/api/health/deep` | 401 without `Authorization: Bearer <CRON_SECRET>` |
| `/api/cron/daily`, `/api/cron/weekly` | 401 without the same secret |
| `/api/backup/*` | 401 without the owner's session or `Authorization: Bearer <backup token>`; 403 for a signed-in helper (tests/backup-routes.test.ts) |

Everything else redirects to `/login` (pages) or answers 401 (addresses under `/api/`). Every response carries `X-Robots-Tag: noindex, nofollow, noarchive`.

`vercel.json` sets `"buildCommand": "npm run build"`, so the `prebuild` step (the migration manifest that `/api/health/deep` compares with the database) always runs on Vercel.

## 11. First-run verification

Do these on the development deployment first, then production. Until each has passed on the real service it is Built, not yet run.

| # | Step | Passes when |
|---|---|---|
| 1 | Open `/api/health` signed out | `{"ok":true}` |
| 2 | `curl -s -H "Authorization: Bearer $CRON_SECRET" https://<site>/api/health/deep` | `"ok":true`; database, migrations and storage lines are `ok`. `daily_job` says `warn` until the first scheduled run. |
| 3 | Open the owner's one-time link, choose a password | Lands on Home, signed in |
| 4 | In a private window, try to sign up with the publishable key: `curl -s -X POST "https://<ref>.supabase.co/auth/v1/signup" -H "apikey: <publishable key>" -H "Content-Type: application/json" -d '{"email":"x@example.com","password":"a-long-password-1"}'` | An error saying sign-ups are disabled. No user appears under Authentication, Users. |
| 5 | Create a second Supabase user by hand in the **development** dashboard, sign in as them | "Almost there" page. No data. They are not an owner. Delete the user. |
| 6 | Settings, **Run system check** | Database, storage and sign-in lines are Working. No line mentions legacy keys. |
| 7 | Team, add a person as Inventory assistant; sign in as them in a private window | They see Inventory and cannot open Money |
| 8 | Turn that person off; try to sign in as them | Sign-in is refused. In Supabase, Authentication, Users, they show as banned. |
| 9 | Turn them back on | They can sign in again |
| 10 | Sign out, **Forgot your password?**, follow the email | New password works. Note whether the link works on a different device (it does only with the custom email template). |
| 11 | Leave the phone signed in overnight | Still signed in next morning, no prompt (session refresh) |
| 12 | Photos: add one over 3 MB and one under | Both appear |
| 13 | The morning after: Cron Jobs, View Logs | 200 for `/api/cron/daily`; step 2 now shows `daily_job` ok |
| 14 | Settings, Alerts: save an address, **Send a test email** (needs `RESEND_API_KEY`, `EMAIL_FROM`) | The email arrives |
| 15 | On her iPhone, from the Home Screen app: Settings, Alerts, turn on alerts, send a test (needs the VAPID keys and the service worker change in the notes) | The alert appears |
| 16 | Push a commit | The CI workflow goes green |
| 17 | Open a preview deployment address signed out of Vercel | Vercel's sign-in, not the app |
| 18 | Temporarily set a Preview variable to a production value and redeploy the preview | The build fails with "Refusing to start". Put it back. |

Sessions, so she is not asked to sign in again: Supabase's sessions page says access tokens last 1 hour by default and "most applications should use the default", refresh tokens "never expire but can only be used once", and the limits that would sign her out (time-box, inactivity timeout, single session per user) are off unless set and "only available on Pro Plans and up" (https://supabase.com/docs/guides/auth/sessions, read 2026-12-15). In each project open **Authentication, Sessions** and confirm: no time-box, no inactivity timeout, single session per user off (she uses a phone and a tablet). Leave the refresh token reuse interval at its default. The app refreshes the session on every request (`src/proxy.ts`) and its session cookies are set to last 400 days by the installed `@supabase/ssr` package. On an iPhone the Home Screen app has its own storage, so she signs in once there even if she was signed in in Safari.

## 12. Verified here, and what must be verified on the real service

| Item | Verified here (local Postgres 16, automated) | Must be verified on the real service |
|---|---|---|
| Migration runner: apply, re-run, edited file refused, rollback of a failed file, baseline | Yes | First run on Supabase, including `storage.sql` and the direct or pooler connection |
| No table without row level security, nothing granted to anonymous | Yes | The SQL in section 3 |
| Owner provisioning: stranger cannot become owner, script works, second run refuses | Yes (database part, local sign-in) | The Supabase admin calls: create user, one-time link, `/reset-password` completing it |
| Public sign-ups closed | No | Section 4 and checklist step 4 |
| Current Supabase keys | Name handling and fallback only | That publishable and secret keys work for sign-in, storage and admin calls |
| Session refresh, `getClaims` | No (needs Supabase) | Checklist steps 3 and 11 |
| Password reset by email | Form validation only | Checklist step 10 |
| Turning someone off blocks their sign-in | Yes, with the local stand-in | Checklist steps 8 and 9 (Supabase ban and unban) |
| Public address list, request gate | Yes | `curl` each address signed out |
| Environment guard | Yes (the decision function) | Checklist step 18 |
| Error log, Problems panel data, rate limits, redaction | Yes | That Next.js calls `onRequestError` on Vercel; cause one error and see it listed |
| Sentry forwarding | Envelope format against Sentry's documented shape | A real Sentry project receiving it |
| Error emails, alert emails | Request shape against Resend's documented API, with a stand-in | A real email arriving |
| Push alerts | Encryption against RFC 8291's worked example, VAPID token signature | A real iPhone receiving one; needs the service worker change |
| `/api/health`, `/api/health/deep` | Yes | Checklist steps 1 and 2 |
| CI workflow, migrate workflow | YAML parses | First real run |
| Deployment protection, cron under protection | No | Checklist steps 13 and 17 |
| Time zone setting | Yes | None beyond a look at a few dates |

## Maintenance

### A new migration

1. Add a new `.sql` file to `supabase/migrations/` with a higher number. Never edit a file that has been applied: the runner refuses.
2. Push. CI builds a database from scratch with it.
3. Apply to development (`npm run migrate`, or the workflow), try it on a preview deployment.
4. Take the owner's complete data download, then apply to production, then deploy the matching code.
5. `/api/health/deep` reports a deployment whose database is behind its code.

`npm run migrate -- --status` lists applied and pending files at any time.

A database that had files applied by hand before tracking existed: `npm run migrate -- --baseline` marks every current file as applied without running any. Only do that when every file really was applied. `--baseline-through <file>` marks up to a file.

### Uptime monitoring

Point any uptime monitor at `https://<production address>/api/health`, expecting status 200 and the text `"ok":true`, every few minutes. It checks the app and the database and reveals nothing. A monitor that can send a header can call `/api/health/deep` with `Authorization: Bearer <CRON_SECRET>` once or twice a day for the detailed checks: migrations, file storage, the daily job's last run, stuck urgent alerts and the error count. Use the production domain, not a preview address.

### Errors

The app records its own errors (`error_log`). The owner sees them under Settings, **Problems**, in plain words with counts. Optional extras: `ALERT_EMAIL` (with Resend configured) emails you a new distinct error at most once an hour, five emails an hour at most. `SENTRY_DSN` also forwards new distinct errors to Sentry.

### Rotating keys

| Key | Steps |
|---|---|
| Database password | Reset in Supabase. Update `DATABASE_URL` in Vercel and the GitHub environment secret. Redeploy. |
| Secret and publishable keys | Create new ones under Settings, API Keys. Update Vercel. Redeploy. Run System check. Delete the old ones. |
| `AUTH_SECRET` | Replace in Vercel. Redeploy. Uploads in progress fail once and can be retried. |
| `CRON_SECRET` | Replace for Production. Redeploy. Check the next run. |
| VAPID keys | Replacing them disconnects every device. Each person turns alerts on again. |
| Others | Replace at the provider, update Vercel, redeploy. |

A running deployment keeps its old values. Always redeploy. If a key may have leaked, rotate first, investigate second.

### Where to look

| What | Where |
|---|---|
| App problems in plain words | In the app: Settings, Problems (owner) |
| Raw logs | Vercel project, Logs |
| Scheduled job runs | Vercel, Observability, Schedules, Cron Jobs, View Logs |
| Alerts sent | In the app: Settings, Alerts, Recently sent |
| Database and sign-in logs | Supabase project, Logs |
| Team and money changes | In the app: Team, and Money, Change history |

### Updating dependencies

On a branch: update a few packages, run `npm run typecheck`, `npm test`, `npm run build`, push, let CI pass, click through checklist steps 3 to 12 on the preview, then merge. Take extra care with `next`, `@supabase/ssr`, `@supabase/supabase-js` and `postgres`.
