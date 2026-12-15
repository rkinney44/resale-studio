# Wave 2 notes: infrastructure, sign-in, delivery, monitoring

Written 2026-12-15. Labels: **Tested** (ran here against local Postgres 16), **Built, not yet run** (needs a real service or device), **Not built**.

Nothing in this module has touched Supabase, Vercel, GitHub, Resend, Sentry, a push service or a phone. Where a request would leave the machine, tests used a stand-in `fetch` and checked the request's exact shape.

## Test results (exact lines)

- `npx vitest run tests/infra.test.ts tests/team.test.ts`: `Test Files  2 passed (2)`, `Tests  48 passed (48)` (36 in infra, 12 in team).
- `npx tsc --noEmit` (whole repo): exit 0 with no output on the run made alongside the last full test run. On a final re-check minutes later it reported 2 errors, both in `tests/core.test.ts` lines 252 and 258 (`Expected 1 arguments, but got 2`), a file another agent was changing at that moment. No error has been in a file this module owns since the work was finished. **Not clean at hand-off.**
- `npx eslint` on every file listed below: no output.
- `npx vitest run` (whole repo), last run: `Test Files  4 failed | 21 passed (25)`, `Tests  4 failed | 512 passed | 29 skipped (545)`. **Not clean.** The failures were in `tests/imports.test.ts` (its database `rs_test_imports` was in use by another agent's run at that moment: "database is being accessed by other users"), `tests/ledger.test.ts`, `tests/listings.test.ts` and `tests/photos.test.ts`. Re-run alone straight afterwards, imports, ledger and photos passed and listings had 2 failures in `undoing a sale ...` (selling logic). The failing set changed on every full run while other agents were editing (`accounting.ts`, `backup.ts`, `exports.ts`, `imports.ts` all changed within minutes of the runs). I found one failure that was mine and fixed it (the owner's complete export reported `complete: false` because of my `push_subscriptions` table; see migration notes). I cannot show a fully green whole-repo run from this session.
- Workflow YAML: parsed with Python's `yaml.safe_load` (both files load, jobs and steps as expected). The assignment asked for a node check; no YAML parser is installed in `node_modules` and I may not add one.

## What changed (files)

| File | Change |
|---|---|
| `supabase/migrations/0220_infra.sql` | `app.bootstrap_owner` is a no-op; `app.provision_owner` (3 and 4 argument forms); `profiles.signin_blocked_at`; `error_log`; `notifications.urgent`; `notification_deliveries`; `push_subscriptions`. Runs twice cleanly. |
| `supabase/post-migrate.sql` (new) | Re-asserted after every migrate run: provisioning functions not executable by `authenticated`/`anon`, nothing granted to `anon`, `schema_migrations` closed. |
| `supabase/storage.sql` | Comment only: now applied by `migrate.mjs`. |
| `scripts/migrate.mjs` (new) | Migration runner with tracking. |
| `scripts/localdb.sh` | Uses `migrate.mjs`; uses an already-running server when `PGHOST` is set; retries `create database` under parallel load. Same arguments and same last output line as before, so `tests/helpers.ts` needs no change. |
| `scripts/sql/local-auth-stub.sql` (new) | The roles and `auth.users` stand-in, shared by `localdb.sh` and CI. Adds `service_role` and `auth.users.banned_until`. |
| `scripts/provision-owner.mjs` (new) | Explicit owner provisioning. |
| `scripts/configure-auth.mjs` (new) | Closes sign-ups and sets reset-link settings through Supabase's Management API. |
| `scripts/gen-vapid.mjs`, `scripts/gen-migration-manifest.mjs` (new) | Push key pair; build-time migration list. |
| `scripts/dev-user.sh` | Local sign-in helper now provisions explicitly (owner when none exists, or a named role). |
| `package.json` scripts only | `prebuild`, `migrate`, `migrate:status`, `provision-owner`. |
| `.github/workflows/ci.yml`, `migrate.yml` (new) | Built, not yet run. |
| `src/lib/env.ts` | Current key names with legacy fallback and warning; environment guard; public path list; new settings. |
| `src/lib/auth.ts` | Publishable key; `getClaims()`; no bootstrap call; local sign-in refuses a blocked user; `requestPasswordReset`, `completePasswordReset`. |
| `src/lib/storage.ts` | Secret key; clear error when storage is not configured. |
| `src/proxy.ts` | Current `@supabase/ssr` cookie handling (cache headers copied), `getClaims()`, public list from `env.ts`, 401 (not a redirect) for signed-out `/api/*`. |
| `src/instrumentation.ts` (new) | `onRequestError` writes to `error_log`. |
| `src/server/errors.ts` (new) | Error log, redaction, rate limits, Sentry envelope, alert email, Problems list, `recordHeartbeat`. |
| `src/server/deliver.ts` (new) | Delivery queue, Resend email, Web Push (RFC 8291 and 8292 with Node crypto and `jose`), preferences, test send. |
| `src/server/team.ts` | Secret key; `authAdmin.setBlocked`; `syncSignInBlocks`; time zone list and `saveTimeZone`; business-day dates. |
| `src/app/(auth)/login/page.tsx`, `reset-password/page.tsx` (new), `not-invited/page.tsx` | Forgot password; choose a new password; wording. |
| `src/app/(app)/layout.tsx` | `after()`: `deliverIfDue()` and `syncSignInBlocksIfDue()`. |
| `src/app/(app)/error.tsx`, `src/app/global-error.tsx`, `src/app/report-error.ts` (new) | Calm error screens that report to the server. |
| `src/app/(app)/team/*` | Blocks sign-in on turn-off; dates through `src/lib/time.ts`. |
| `src/app/(app)/settings/*` | Time zone select; `alerts/` page with push toggle; `problems/` page; actions. |
| `src/app/api/health/*` | Liveness with database timeout; `deep/`; `client-error/`; `checks.ts`; `migrations.generated.json`. |
| `src/app/api/push/subscribe/route.ts` (new) | Save or remove a device's push subscription. |
| `tests/infra.test.ts` (new), `tests/team.test.ts` | See below. |
| `.env.example`, `docs/03-deployment.md`, `docs/02-admin-guide.md` | Rewritten or updated. |

Existing tests changed, and why: `tests/team.test.ts` "only owner and partner change settings" now expects `timezone` in the business settings (directive section 9). Two tests were added there for sign-in blocking.

## What was tested, and how

All in `tests/infra.test.ts` unless noted. Real Postgres, no database mocks.

| Deliverable | Tested here | Not run |
|---|---|---|
| 1. Owner provisioning | A signed-in stranger on an empty database: `bootstrap_owner` returns null and creates nothing; `provision_owner` is "permission denied"; direct insert into `profiles` refused. After a blanket `grant execute on all functions in schema app to authenticated`, the function itself still refuses. The script (run as a child process with `--local`) creates the sign-in and owner and prints a 24 character password that works; a second run exits 1 with "Refused: an active owner already exists" and leaves no stray sign-in; `--add-second-owner` works. | The Supabase admin calls (`createUser`, `generateLink`, `deleteUser`) and the one-time link completing on `/reset-password`. |
| 2. No sign-up | Static scan: the only app file that can create a sign-in is `src/server/team.ts`; the only scripts are `provision-owner.mjs` and `dev-user.sh`; no page or route is named like a sign-up. | Closing sign-ups in Supabase (`configure-auth.mjs` only ran with `--dry-run`); password reset by email; session refresh; `getClaims`. |
| 3. Keys | `resolveSupabaseKeys`: current names win, legacy names work with a warning that never contains a key. No app file other than `env.ts` reads the legacy names (one known exception, see requests). | Publishable and secret keys against a real project. |
| 4. Removal | `tests/team.test.ts`: turning off then `syncSignInBlocks()` makes the right password fail, sets `banned_until` and `signin_blocked_at`, keeps the user id; turning on reverses it; an expired helper is blocked; the last owner cannot be turned off; a failing sign-in service is reported and retried. | `auth.admin.updateUserById(id, { ban_duration })` on Supabase. |
| 5. Migration tracking | Apply in order and record; re-run no-op; new file only; line-ending change is not a change; edited applied file refused and named, nothing applied, CLI exits 1 without printing the connection string; failed file rolled back and not recorded; `--status`, `--dry-run` change nothing; `--baseline` and `--baseline-through`; post-migrate hardening; repeatable file re-run; `storage.sql` only with a `storage` schema; `localdb.sh` against an already-running server. Every test database in the suite is built by it. | Against Supabase. |
| 6. CI | YAML parses. `localdb.sh` external-server mode. | The workflows themselves. |
| 7. Environments | `environmentProblem` for each way of pointing at production (pooler user name, direct host, Supabase URL), production pointed at development, and the variable missing on Vercel. Public list computed from the files under `src/app` equals the six expected addresses; near misses stay private; every non-public API route has a sign-in check; `proxy()` called with real `NextRequest`s redirects pages and answers 401 for API paths. | The guard on a real Vercel build; deployment protection. |
| 8. Error monitoring | Store, count repeats, trim, redact, ignore `NEXT_` control flow, hourly distinct cap (40), per-server cap (60 a minute), never throws; owner-only read and clear, nobody can insert or update from a session; Sentry envelope lines parse and match the documented shape; alert email once per distinct error per hour and at most 5 an hour. | `onRequestError` being called by the host; the error screens in a browser; Sentry; a real email. |
| 9. Health | `/api/health` handler returns `{ok:true}`; deep handler 401 without the secret, lists six checks with it, leaks neither the secret nor the connection string; migration check behind, different, ahead; heartbeat ok and stale; storage write, read, delete (local storage). | On a deployment; storage check against Supabase. |
| 10. Delivery | Push encryption reproduces RFC 8291 section 5 / appendix A byte for byte; VAPID token verifies with the public key (and not with another), audience is the push service origin, expiry within 24 hours; nothing sent with no provider; defaults; preferences survive the in-app preferences screen rewriting its settings row; Resend request shape; only enabled kinds, only notices newer than the switch; never twice (also 8 concurrent callers); backoff 1 and 5 minutes then success with one idempotency key; gives up after 5; a 4xx is not retried; stale claims; open-transaction mode; push to two devices, decrypted in the test the way a phone would, "gone" device forgotten; test send. | Any real email or push; the push toggle in a browser; iOS. |
| 11. Time zone | Owner saves; SQL `app.tz()` and `app.today()` follow; partner, helper and invalid names refused; every offered zone valid in Node and Postgres; my screens contain no server-clock date formatting. | A look at the screens. |

## Research (URL, date read) and the decisions taken from it

| Topic | Source | What it says, and what I did |
|---|---|---|
| Supabase keys | https://supabase.com/docs/guides/api/api-keys, 2026-12-15 | Publishable (`sb_publishable_`) is safe to expose; secret (`sb_secret_`) is backend only, maps to `service_role`, and does not work in a browser; "Supabase is deprecating the `anon` and `service_role` keys in early 2027" (no exact date given); legacy keys stay valid until disabled in Settings, API Keys. Adopted `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY`. The page says to send these keys in the `apikey` header rather than as a bearer token; `supabase-js` `createClient` with them is shown on the page, and is what the app uses. Built, not yet run. |
| Server-side auth in Next.js | https://supabase.com/docs/guides/auth/server-side/creating-a-client?queryGroups=framework&framework=nextjs, 2026-12-15 | `proxy.ts`; `setAll(cookiesToSet, headers)` writes cookies to request and response and copies the cache headers; "Always use `supabase.auth.getClaims()` to protect pages and user data"; never trust `getSession()` in server code. Implemented exactly that in `src/proxy.ts` and `src/lib/auth.ts`. The installed `@supabase/auth-js` documentation adds that `getClaims` verifies locally with asymmetric signing keys and falls back to asking the auth server with a shared secret. |
| Password reset | https://supabase.com/docs/guides/auth/passwords, 2026-12-15; https://supabase.com/docs/guides/auth/auth-email-templates, 2026-12-14 | `resetPasswordForEmail`, a template link carrying `{{ .TokenHash }}`, `verifyOtp({ type, token_hash })`, then `updateUser({ password })`. Email scanners can use up a link; a suggested fix is a page where the user presses a button. `/reset-password` shows a form and only spends the token on submit (a deliberate variation on the documented `/auth/confirm` route: one public address instead of two). It also accepts the default link's `?code=` (same browser only). Built-in email: "rate limit of 2 emails per hour". Free-plan projects created on or after 2026-06-03 cannot edit templates with the built-in email service. |
| Admin API | https://supabase.com/docs/reference/javascript/auth-admin-generatelink, auth-admin-deleteuser, auth-admin-updateuserbyid, 2026-12-14/15; installed `@supabase/auth-js` types | `generateLink({ type: "recovery", email })` returns `properties.hashed_token`. `deleteUser(id, shouldSoftDelete)`: soft delete "is not reversible". `updateUserById(id, { ban_duration })`: `'876000h'` is the documented "ban for 100 years"; `'none'` lifts it. **Chose ban** for removal: it keeps the user id that profiles, audit rows and past records point at, and it can be undone when the owner turns someone back on. The docs do not say what a ban does to an already-issued access token; the app does not depend on it, because the database refuses a turned-off person immediately. |
| Sign-up setting | https://supabase.com/docs/guides/auth/general-configuration, 2026-12-15; https://supabase.com/docs/guides/local-development/cli/config, 2026-12-14; https://supabase.com/docs/reference/api/v1-update-auth-service-config, 2026-12-15 | Dashboard: "Allow new users to sign up"; when disabled only existing users can sign in. `config.toml` has `auth.enable_signup` (default true) but that page describes local projects only and does not mention pushing it to a hosted project, so I did not rely on it. Management API: `PATCH /v1/projects/{ref}/config/auth` with `disable_signup`, `site_url`, `uri_allow_list`, `mailer_subjects_recovery`, `mailer_templates_recovery_content`. Used in `scripts/configure-auth.mjs`. The page did not show the API's base address or bearer header; the script says so. |
| Sessions | https://supabase.com/docs/guides/auth/sessions, 2026-12-15 | Access token 1 hour by default ("most applications should use the default"); refresh tokens "never expire but can only be used once"; reuse interval 10 seconds, do not change; time-box, inactivity timeout and single session per user are Pro and up and off unless set. Documented what to check; no values invented. `@supabase/ssr` 0.12.7 sets a 400 day cookie `maxAge` (read from the installed package). |
| Vercel deployment protection | https://vercel.com/docs/deployment-protection, 2026-12-15 (page dated 2026-09-15) | Standard Protection "is available on all plans" and protects everything except production domains; All Deployments is also on all plans; Password Protection is a paid add-on on Pro and not on Hobby; Trusted IPs is Enterprise. Recommended Standard Protection with Vercel Authentication. Check current terms. |
| Vercel cron | https://vercel.com/docs/cron-jobs/manage-cron-jobs, 2026-12-14 | Bearer `CRON_SECRET`; jobs run on the production deployment serving the production domain; no retries; delivery can be missed or repeated. Whether a cron call passes Standard Protection is not stated. |
| GitHub environments | https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments, 2026-12-03 | Private repositories need Pro, Team or Enterprise for environments and environment secrets; the page is unclear about required reviewers on those plans. The migrate workflow therefore also requires typing `production` and running from `main`. |
| GitHub actions versions | https://github.com/actions/checkout/releases, https://github.com/actions/setup-node/releases, pages dated 2026-11 | Latest majors were v7. Used `@v7`. I did not confirm that `setup-node@v7` still takes `node-version` and `cache`. |
| Next.js | `node_modules/next/dist/docs/app/api-reference/file-conventions/instrumentation.md`, `error.md`, `functions/after.md` (installed 16.5.1) | `onRequestError(error, request, context)` with `context.routePath`; error boundaries receive `error` and `retry` (not `reset`); `after()` is best effort and not retried. |
| Sentry | https://develop.sentry.dev/sdk/data-model/envelopes/ and /event-payloads/, 2026-12-15 | `POST /api/<project_id>/envelope/`, `application/x-sentry-envelope`, the envelope header may carry `"dsn"` for authentication, item header `{"type":"event","length":n}`. Event fields used are only ones those two pages list (`event_id`, `timestamp`, `platform`, `level`, `release`, `environment`, `transaction`, `tags`, `extra`, and `message` as in the page's own example). I did not use the exception interface because I could not read its page. How the host is derived from a DSN was not on the pages read. |
| Resend | https://resend.com/docs/api-reference/emails/send-email, 2026-12-15 | `POST https://api.resend.com/emails`, bearer key, JSON `from`, `to`, `subject`, `html`, `text`; `Idempotency-Key` up to 256 characters, kept 24 hours; reply `{ "id": ... }`. The page does not state the verified-domain rule; `.env.example` mentions it as a thing to expect. |
| Web Push on iOS | https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/, 2026-12-15 | iOS and iPadOS 16.4; only for a web app added to the Home Screen with `display` `standalone` or `fullscreen` (the manifest has `standalone`); permission must follow a direct tap; allow `*.push.apple.com`. |
| Push encryption | https://www.rfc-editor.org/rfc/rfc8291.txt (downloaded 2026-12-15) | Implemented section 3.3 and 3.4. The test vector is the RFC's own. Note: the RFC's example request says `Content-Length: 145`, but the body it prints is 144 octets (86 header + 42 + 16); the test checks the bytes. RFC 8292 (VAPID) was implemented from knowledge of the standard, not re-read here; the token is verified in the test with `jose`. |

## Limitations (docs/11-limitations.md)

| # | Now |
|---|---|
| 9 | **Fixed in code, Tested** for the database and script. The Supabase side of the script is Built, not yet run. |
| 18 | **Changed**: current key names adopted with a legacy fallback. Still untested against a real project. |
| 25 | **Built**: email and push delivery, preferences, test send. Tested with stand-ins. Real sending Built, not yet run. Push on a device also needs the service worker change below. |
| 32 | **Fixed for Team and Settings screens** (my files). Other screens belong to other modules. |
| 33 | **Fixed**: one source (settings, read through `app.tz()`), a Settings field, `BUSINESS_TZ` documented as unneeded. One leftover in another module, see requests. |
| 37 | **Fixed in code**: turning off bans the sign-in. Tested locally, Built, not yet run on Supabase. The second half (a password change signing out other devices) is unchanged and unverified. |
| 38 | **Fixed**: `.env.example` describes `AUTH_SECRET` correctly. |
| 39 | **Fixed**: error log with an owner panel, optional Sentry and email; migration tracking table and runner. |
| 40 | **Documented with sources**, not checked on a real project. |
| 1, 2, 3, 4, 13 | Still open: nothing is deployed. The steps are now scripted (`docs/03-deployment.md`). |

## Requests for the integrator

1. **`public/sw.js` (push).** Without this, the Alerts screen says "Alerts on this device aren't available yet" and no device subscribes (on purpose: an iPhone that receives a push and shows nothing can lose its subscription). Add:

   ```js
   // Phone alerts (Web Push). The payload is JSON: { title, body, url, tag }. Nothing is cached.
   self.addEventListener("message", (event) => {
     if (event.data && event.data.type === "rs-push-check" && event.ports && event.ports[0]) event.ports[0].postMessage({ type: "rs-push-ready" });
   });
   self.addEventListener("push", (event) => {
     let data = {};
     try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : "" }; }
     event.waitUntil(self.registration.showNotification(data.title || "Resale Studio", {
       body: data.body || "", tag: data.tag || "resale-studio", data: { url: data.url || "/" }, icon: "/icon-192.png", badge: "/icon-192.png",
     }));
   });
   self.addEventListener("notificationclick", (event) => {
     event.notification.close();
     const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin);
     if (url.origin !== self.location.origin) return;
     event.waitUntil((async () => {
       const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
       for (const c of all) { if ("focus" in c) { await c.focus(); if ("navigate" in c) await c.navigate(url.href).catch(() => {}); return; } }
       await self.clients.openWindow(url.href);
     })());
   });
   ```

   The file already has a `message` listener for `SKIP_WAITING`; the check can go inside it. Bump `CACHE` so installed copies update.
2. **Scheduled job (`src/server/notify.ts`, `defaultSteps("daily")`).** It already calls `deliver.deliverPending(svc)` and `errors.recordHeartbeat(tx, kind)`, and both match what I built. Please add one step after `expire-helpers`: `{ name: "block-signins", run: () => optionalCall("server", "team", "syncSignInBlocks", (f) => (f as () => Promise<unknown>)()) }`. Until then blocking happens from the Team screen at once and after page loads (at most every 10 minutes per server).
3. **Urgent notices at sale time (`notify.ts` or `core.ts`).** Delivery sends notices; it does not create them. Today the double-selling notice is created by the daily run or when the owner opens Home (hourly at most), so the email can lag the sale. To make it immediate, insert a notice when a `delist` or `update_quantity` to-do is raised: `kind 'sold_elsewhere'`, `urgent true`, `dedupe_key 'delist-task:<task id>'`. I did not do it from my side because those rows would count against `DAILY_CAP`.
4. **`notify.savePrefs` replaces the whole `notifications` settings value**, which would drop the `email` and `push` sub-objects. I keep a copy under settings key `notification_delivery` and read either, so nothing is lost today (Tested). A merge in `savePrefs` would let the copy go.
5. **`src/server/backup.ts` `appStore` reads `SUPABASE_SERVICE_ROLE_KEY` directly.** With only `SUPABASE_SECRET_KEY` set it would say storage is not set up. `src/lib/env.ts` mirrors the secret key into the legacy name inside the process so it works today. Please change it to `e.SUPABASE_SECRET_KEY || e.SUPABASE_SERVICE_ROLE_KEY`, then remove the mirror in `env.ts` and the one-entry allowance in `tests/infra.test.ts` ("uses Supabase's current key names").
6. **`/api/backup/*` with a backup token cannot be reached by a signed-out caller.** The request gate answers 401 first. Opening it is a decision about the public surface, so I left it closed. To open it: add `"/api/backup/"` to `PUBLIC_PREFIXES` in `src/lib/env.ts`, and add the four backup addresses to the expected list in `tests/infra.test.ts` ("the public address list is exactly"). The handlers already check the token or the owner.
7. **`src/server/reports.ts` exports `BUSINESS_TZ` from the environment.** That is the leftover second source of the time zone. Anything using it should use `tz()` from `src/lib/time.ts` or `app.tz()`.
8. **`vercel.json`**: add `"buildCommand": "npm run build"` so `prebuild` (the migration manifest) always runs, or set it in the dashboard as the runbook says. The committed `src/app/api/health/migrations.generated.json` must match the folder; CI fails otherwise. Regenerate with `node scripts/gen-migration-manifest.mjs` after the last migration lands (I regenerated at 19 files).
9. **`src/lib/nav.ts`**: Settings should be reachable by everyone (existing request). `/settings/alerts` and `/settings/problems` are linked from Settings and need no menu entry.
10. **Docs owned by others** still describe the first-sign-in rule or the old steps: `README.md` (local setup: `scripts/dev-user.sh` now makes the first local user the owner explicitly), `docs/10-testing.md` (databases are built by `scripts/migrate.mjs`), `docs/11-limitations.md` (items above), `docs/09-backup-and-recovery.md` if it mentions service role key names. The comment in `tests/helpers.ts` `makeUser` ("the first one created through the app becomes owner") is out of date; no code change is needed there.
11. **e2e scripts**: a signed-out request to an `/api/*` address now gets 401 instead of a redirect to `/login`. A sign-in with no team row is no longer made owner; `e2e/seed.ts` inserts its own owner row, so it should be unaffected.
12. **`resale_dev`**: `0220_infra.sql` and `post-migrate.sql` were applied with psql as the conventions say, so it has no `schema_migrations` table. Rebuild it with `npm run db:local`, or record it with `DATABASE_URL=postgres://postgres@127.0.0.1:54329/resale_dev npm run migrate -- --baseline` once every file has been applied.
13. **New environment variables**: `tests/infra.test.ts` fails if any `process.env.X` under `src/` or `scripts/` is missing from `.env.example`. I added the ones other modules introduced (`AI_*`, `NEXT_PUBLIC_SW_DEV`).
14. **Migrations ending in `grant execute on all functions in schema app to authenticated`** (0002, 0910 and others) would hand `app.provision_owner` to signed-in sessions. `migrate.mjs` revokes it again after every run, and the function refuses those callers by itself (Tested), so no file needs changing. Anyone applying files by hand with psql should finish with `supabase/post-migrate.sql`.

## Things to know

- `after()` in the `(app)` layout runs when the layout renders on the server. Moving between screens inside the app does not always re-render it, so delivery and block syncing from page loads are opportunistic. The scheduled job is the dependable trigger.
- `src/lib/env.ts` throws at import on Vercel when `PRODUCTION_PROJECT_REF` is missing or the environment check fails. That includes the build. The message says what to fix.
- Email alerts go to one address the owner saves. Push goes to every device registered by an active owner or partner.
- A notice older than 24 hours is never delivered, and turning a kind on never sends earlier notices.
- The 3-argument `app.provision_owner(p_user, p_email, p_name)` is the one named in the assignment. The 4-argument overload adds the "allow a second owner" switch the script's `--add-second-owner` needs.
- `push_subscriptions` has a second read policy for the owner. Without it the owner's complete data download marked itself incomplete, because that export treats "can only read own rows" as a partial view.
- I edited `0220_infra.sql` once after first saving it (to add that policy). It has not been applied anywhere that tracks checksums except throwaway test databases.

## Remaining real-world verification

The ordered checklist is `docs/03-deployment.md` section 11 (18 steps). The ones only a real service can settle: sign-in and session refresh with the new keys; the one-time owner link; sign-ups actually refused; ban and unban; reset email; the build-time environment guard; `onRequestError` on the host; one real email and one real phone alert; the first CI run; the first cron run and heartbeat; deployment protection on a preview address.
