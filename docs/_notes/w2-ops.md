# Wave 2, ops: Home, Work, Move It Along, Before I Buy, Heads Up, Inventory, Products, scheduled jobs

Labels used here: **Tested** (run in this environment against a real Postgres), **Built, not yet run** (needs a real service, a real device or a Next.js build), **Not built**.

## In one paragraph

Home now answers the five questions in order, each as one block, with everything else behind "See more". Every number carries a completeness label (Verified, Estimated, Incomplete with the reason). Counts and time estimates are computed in the database over the whole set, and any short list says what it was cut from. A daily snapshot gives "Is my backlog getting smaller?" real history. Every day boundary in these files follows the owner's time zone setting. The daily and weekly jobs are lists of isolated, recorded steps. Finance and housekeeping notices are hidden from other roles by the database itself. **No page was opened in a browser and nothing was built with Next.js** (the rules forbid `next dev` and `next build`); the screens were rendered on the server inside the test suite, which proves they produce the expected HTML against real data and nothing about layout, taps or client-side behavior.

## Test results (exact lines)

- `npx vitest run tests/dashboard.test.ts tests/aging.test.ts tests/planning.test.ts tests/inventory.test.ts tests/snapshots.test.ts` → `Test Files  5 passed (5)` / `Tests  130 passed (130)`.
- Whole-repo typecheck, `npx tsc --noEmit`: 0 errors in any file of mine on every run after my last edit. The repo-wide count moved between 0 and 4 while other agents edited. On the final run it was 2, both in `tests/core.test.ts` (lines 252 and 258, `Expected 1 arguments, but got 2`), a file another agent was editing at that moment.
- Full suite, `npx vitest run`, final run: `Test Files  2 failed | 23 passed (25)` / `Tests  1 failed | 515 passed | 29 skipped (545)`. Neither failing file is mine:
  - `tests/imports.test.ts`: `Error: Command failed: scripts/localdb.sh rs_test_imports`, so its 29 tests were skipped. The test database could not be recreated while other agents ran the same file against the same local Postgres (that file's own comment mentions a suffix added for this). It passed on its own between two of my full runs (`Tests  29 passed (29)`) and failed the same way on another attempt. Creating a fresh database from the migrations folder five times in a row, including `0270`, gave no error.
  - `tests/core.test.ts` > "undoing those sales puts the quantity listing, its to-dos and the items back": the same lines as the two typecheck errors.
  - The run before that had a different single failure, in `tests/ledger.test.ts` (an assertion about the `/money/*` list screens), which then passed. The set of failures outside my files changed from run to run.
- Earlier full runs also failed `tests/exports.test.ts`, twice because of my own migration. Both causes are fixed and the file passes (see "Two things my migration broke, and the fixes").
- ESLint on every file listed below: clean.

## Files

Changed: `src/app/(app)/page.tsx`, `_home/charts.tsx`, `work/page.tsx`, `work/actions.ts`, `work/run/page.tsx`, `work/[id]/page.tsx`, `aging/page.tsx`, `aging/liquidation/page.tsx`, `planning/page.tsx`, `notifications/page.tsx`, `notifications/settings/page.tsx`, `notifications/supplies/page.tsx`, `inventory/page.tsx`, `inventory/shared.ts`, `inventory/[code]/page.tsx`, `inventory/[code]/item-client.tsx`, `inventory/ui.tsx` (one line in `VariantPicker`; the photo upload function was not touched), `products/page.tsx`, `src/app/api/cron/daily/route.ts`, `src/app/api/cron/weekly/route.ts`, `src/server/dashboard.ts`, `tasks.ts`, `aging.ts`, `planning.ts`, `notify.ts`, `inventory.ts`, `tests/dashboard.test.ts`, `tests/aging.test.ts`, `tests/planning.test.ts`, `tests/inventory.test.ts`.

New: `src/server/snapshots.ts`, `src/app/(app)/_home/actions.ts`, `_home/finder.tsx`, `work/minutes/page.tsx`, `supabase/migrations/0270_ops.sql`, `tests/snapshots.test.ts`, this file.

Not changed: `vercel.json` (the two schedules stay in UTC, which is all the host offers; the job works out the business day itself), `inventory/actions.ts`, `src/server/reports.ts`, `src/server/core.ts`.

## Migration `0270_ops.sql`

Built on a scratch database, run twice there, then saved and applied to `resale_dev` (also re-run after `0900`). Safe to run repeatedly.

- `notifications.audience` (`all` / `finance` / `admin`, default `all`, check constraint), a trigger that assigns the audience from the kind (`unreconciled`, `finance_*`, `money_*` → finance; `backup_overdue`, `job_failed`, `admin_*` → admin) so a writer that forgets it cannot expose a notice, `notifications_read` dropped and recreated with the audience rule, plus:
  - `notifications_audience`, a **restrictive** policy for all commands. Without it the permissive update policies from `0002` would still let a floor account mark or change a finance notice with an `update` that has no `where`.
  - `notifications_read_everything`, a row-independent read rule for people who may read every audience (see the export note below).
- `daily_snapshots` (day primary key in the business time zone; `units_on_hand, no_shelf, no_photos, no_product, unlisted_ready, listed, orders_open, open_tasks, items_added, items_sold, backlog_units, extras jsonb, taken_at`). Readable by every active team member, writable by nobody directly.
- `daily_snapshot_costs` (`day`, `cost_unknown_units`), readable only by people cleared for financials. **This differs from the brief**, which put `cost_unknown_units` in `daily_snapshots`. Reason below.
- `job_runs` (`run_id, job, step, ok, ms, error, detail, ran_at`), readable by owner and partners.
- Functions: `app.backlog_counts()`, `app.take_snapshot(date)`, `app.backfill_snapshots(int)`, `app.inv_filter_sql(jsonb)`, `app.inv_search_page(jsonb)`, `app.inv_search_total(jsonb)`. The last three are the second version of the inventory search from `0110` (which is left in place, now unused by the app): the same matching, plus a total for the whole result and the `place` / `needs` filters.

### Two things my migration broke, and the fixes

Both showed up only in the full suite, in `tests/exports.test.ts` (the complete data export reads every table with `select *` and decides per table whether the person sees all of it).

1. I first protected `cost_unknown_units` with column-level grants on `daily_snapshots`. That makes `select *` fail for everyone, owner included, so the export failed with `permission denied for table daily_snapshots`. Fix: the count moved to its own finance-only table.
2. The new `notifications_read` rule depends on the row, so the export could no longer tell that the owner sees the whole table and marked every export "not complete". Fix: `notifications_read_everything`.

## 1. Home: five questions

Order on the page, each one block: (1) What should I work on today? (2) Where is my inventory? (3) Am I making money? (4) How much money is tied up in inventory? (5) Is my backlog getting smaller? Then one "See more" that holds the full metrics list, money detail, performance, charts, age ranges, shelf space and the top-five breakdowns. Floor roles get 1, 2 and 5; blocks 3 and 4 are not rendered and no financial table or view is queried for them (the existing test for that still passes, and it now also covers the new fields). Tested by rendering the page for an owner and for an inventory assistant.

**Where is my inventory?** Every piece the studio is responsible for is counted once:

| Row | Rule | Opens |
|---|---|---|
| On shelves | status in stock, being prepped, listed or returned; on a shelf or bin that is not a station | `/inventory?place=shelf` |
| No shelf yet | same statuses, no location | `/inventory?place=noshelf` |
| At a photo or prep station | same statuses, location of kind `station` (split by station type) | `/inventory?place=station` |
| Sold, waiting to ship | status `sold` | `/inventory?status=waiting` |
| On hold | status `reserved` | `/inventory?status=hold` |
| Missing | status `missing` | `/inventory?status=missing` |
| Damaged | status `damaged`; the row is left out when the database has no such status | `/inventory?status=damaged` |

The rows add up to the total shown. A test holds each count equal to the total of the list its link opens. The search box returns the first five matches with the bin in large type (server action, client component: **Built, not yet run** in a browser; the search itself is Tested). The first three sold pieces and their bins are printed on Home itself.

**Is my backlog getting smaller?** Backlog = each on-hand piece (in stock, being prepped, listed, on hold, returned) counted once if it is not listed yet, or has no shelf, or has no product. The parts shown under it: no shelf; needs photos (not listed, no photo of its own, not covered by its product's shared photos); needs a product match; ready to list (not listed, has photos). Cost is deliberately not part of it, so the number is the same for every role.

- `snapshots.takeSnapshot(tx, day?)` calls `app.take_snapshot`. For today it measures everything and upserts the row. For a past day it writes only items added and items sold. A future day is refused. Run as the service it may refresh today's row; a signed-in person can only create today's row, once (`snapshotIfDue`, called from Home inside a savepoint).
- Backfill: `app.backfill_snapshots` rebuilds items added (by `coalesce(received_at, created_at)`, leaving out unused labels and removed items) and items sold (status sold or shipped, by `sold_at`) per business day, from the first day any piece existed. It never writes the state measures. "Exact" means exact from the records as they stand today: an item later marked removed, or a sale later returned and restocked, no longer counts on its old day.
- The block compares today's live count with the snapshot 7 days ago and 30 days ago. If that exact day was never measured it uses the latest earlier snapshot inside days 7 to 13 (or 30 to 36) and names the date. With no usable snapshot it compares nothing and says "Tracking started on <date>". Sentences: "Your to-do pile is down 13 pieces since last week." / "up 3 pieces" / "the same size as".
- Limitation: today's snapshot is the state at the moment it is taken (the 11:00 UTC job, or the first visit to Home), not at midnight.

### Metric definitions and completeness

Statuses: **Verified** every record behind it is known; **Estimated** some inputs are estimates; **Incomplete** something is missing, and the reason is shown. A reason is always present unless the status is Verified (tested for every metric).

| Metric | Definition | Estimated when | Incomplete when |
|---|---|---|---|
| Cash available | `reports.cashSummary(all time).netCashCents`: payouts − purchases − expenses + owner money in − out. Not a bank balance. | bank lines or review items still open | nothing entered; a purchase with no known total; a purchase with no date |
| Inventory investment | sum of known and estimated cost of on-hand pieces | any best-guess cost | any on-hand piece with no cost ("3 of 10 pieces") |
| Total pieces on hand | count in the five on-hand statuses | | |
| Listed (and not listed) | status `listed`; not listed = in stock, being prepped, returned | | |
| Aging ("here longest") | oldest non-empty age range, from `aging.agingSummary` | pieces with no arrival date (age counted from the day entered) | |
| Sales this month | `summary(month).revenueCents` | | open review items not yet counted (read from `openExceptions` when that field exists) |
| Gross profit this month | `summary(month).grossProfitCents` | a sold piece uses an estimated cost | a sold piece has no known cost; no sales yet |
| Operating profit this month | `summary(month).operatingProfitCents` | taken from `summary.completeness` | taken from `summary.completeness`; nothing recorded yet |
| Cash flow this month | `cashSummary(month).netCashCents` | an undated purchase exists | nothing dated this month; a purchase this month with no known total |
| Sell-through, 30 days | sales in the trailing 30 days (not restocked) ÷ (on hand now + those sales) | | nothing on hand or sold |
| Best place to sell | top row of all-time profit by where it sold, "best of N" | | any sale with no known cost (the ranking can change); no sales |
| Best supplier | top row of all-time profit by supplier, "best of N" | sales with no supplier recorded | as above |
| Shelf space in use | `storageUse`: used of capacity | pieces on shelves with no capacity set | no capacity set anywhere |
| Missing costs | on-hand pieces with cost unknown | | |
| Waiting to be reconciled | unmatched bank lines + open rows in `finance_exceptions` | | `finance_exceptions` not installed (looked up with `to_regclass`, read inside a savepoint) |

"Month", "today" and "week" are the owner's calendar periods. Cash flow and the cash figure are record-based, not bank-based, and the screen says so.

**Cleanup for the integrator:** `dashboard.summaryCompleteness` reads `summary.completeness` defensively (`"completeness" in s`) and falls back to the older counts; likewise `openExceptions`. `reports.ts` already has both fields, so these can become direct reads.

## 2. Partial totals: what was found and fixed

| Where | Before | Now |
|---|---|---|
| Work queue minutes (Home and Work) | sum over the listed entries only (40 per kind) | `totalMinutes` and `minutesByCategory` cover the whole pile, from SQL counts |
| Work queue "And N more" | based on the capped list | `totalEntries` / `shownEntries`: "Showing the first 30 of 412" |
| Work queue counts | orders, to-dos, returns, purchases counted from rows loaded in full; missing items capped at 200 | grouped counts in SQL; rows read 40 per kind |
| Home "First up" | four rows, no hint there were more | "Showing the first 3 of N to-dos" |
| Home breakdowns | "top five" with no total | "Top 5 of 23 by profit", plus the number of sales they are slices of |
| Home "need photos" vs the photo to-do count | two different rules (limitation 59) | one rule (queue, snapshot, Home, and the `needs=photos` filter) |
| Home "no shelf" link | Home excluded sold pieces, the list it opened included them | `place=noshelf` uses Home's rule; the older `noshelf=1` chip is unchanged |
| Home "Bought vs sold" | `$0.00 bought` when nothing was dated this month | "No purchases dated this month" |
| Home over-capacity bins | first four, silently | "and N more" |
| Inventory | no result count | "Showing 48 of 1,204 items that match", counted in SQL |
| Inventory shelf picker | first 600, silently | says "first 600 of N" |
| Products | no count | "Showing 40 of 312" |
| Move It Along item list | "Showing the 200 that have waited longest" with no total | paged, "Showing 50 of the 812 in this range" |
| Price suggestions | newest 200, silently | "Showing the newest 50 of N", show more |
| Ways to clear inventory | totals over the first 2,000 items of the set | totals over the whole set (cost and price only are read), capped at 20,000 with a notice naming both numbers; ticked items over 500 are named |
| Brand and category pickers | unbounded | first 300, labeled |
| Before I Buy product picker | first 500, silently | first 200 of N, with a filter box; the chosen product is always kept |
| Heads Up inbox | newest 100, silently | paged, "Showing 30 of 75" |
| Own to-dos | first 100, silently | "Showing the first 50 of N", show more |
| Past sessions | newest 10 | paged; totals already covered everything |
| Supplies | unbounded | first 300, labeled |
| Item page | 60 photos, 40 moves, silently | labeled when the cap is reached |
| Size and color chips | first 40, silently | labeled |

Left as it is: the item page's listings (40) and the move picker on the item page (600 shelves) are capped without a label; typing or scanning a bin code still works for any shelf.

## 3. Paging

Keyset (cursor) paging, stable when rows are added mid-way, each Tested with more rows than a page and a row inserted between pages where it matters: inventory (already keyset; total added), products (was offset), notifications inbox, work session history (cursor keeps microsecond precision, so same-instant rows are neither skipped nor repeated), aging item lists, Before I Buy similar pieces. "Show more with a bigger limit" rather than a cursor, with the real total shown: own to-dos, price suggestions. No function in these files loads an unbounded list any more; the largest bounded read is the 20,000-row what-if set.

## 4. One time zone

`aging.businessTz` now reads `app.tz()`; `DEFAULT_TZ` is gone from `aging.ts`. `tasks`, `notify`, `dashboard`, `snapshots`, `planning` and `inventory` take "today" from `app.today()` or from `businessDay(tx, now)`. Item age uses `app.age_days` (it used the database's `current_date`). Home's weeks are Monday to Monday in the business zone (they used the server clock). Every date on Home, Work, Heads Up and the item page goes through `src/lib/time.ts`; `date-fns` formatting and the hard-coded `America/Chicago` strings are gone from these files. `homeData` calls `setTz` with the database value before building any period, because `reports.periodFor` reads the app-wide zone.

Tested with `settings.business.timezone` set to `America/Los_Angeles`, `Asia/Tokyo` and `America/Chicago`, using three sales, an order and two dated items placed around midnight: "sales today" (4 / 3 / 2 sales), whether the order is due today, the snapshot's day and zone, per-day added and sold counts, and Monday week starts. Limitations 32 and 33 are fixed **for the files in this assignment only**.

## 5. Scheduled jobs

`notify.handleCron` checks the secret exactly as before, then runs `notify.defaultSteps(kind)` through `notify.runJob`. Each step runs in its own transaction, inside its own try/catch, and gets a `job_runs` row. The response is JSON: `{ ok, kind, created, skippedByCap, candidates, failed: [...], steps: [{ step, ok, ms, skipped?, error?, detail? }] }`. Status is 500 only when the reminders step itself failed; any other failed step is named in `failed`, the rest still run, and the owner gets one quiet note a day ("A background step didn't finish"). Heads Up settings shows the last run of each job, step by step.

Daily, in order:

| Step | Calls | Module |
|---|---|---|
| `notices` | `notify.runDaily(tx, now)` | static |
| `expire-helpers` | `team.deactivateExpired(tx)` | `src/server/team.ts` |
| `release-holds` | `orders.releaseExpiredHolds(tx)` | `src/server/orders.ts` |
| `snapshot` | `snapshots.takeSnapshot(tx)` | static |
| `cleanup-uploads` | `uploads.cleanupOrphanUploads(asService, { now })` | `src/lib/uploads.ts` |
| `backup-check` | `backup.backupStatus(tx, now)`; when `nudge` is true, an admin-only notice once a week | `src/server/backup.ts` |
| `deliver` | `deliver.deliverPending(asService)` | `src/server/deliver.ts` |
| `prune-job-log` | deletes `job_runs` older than 90 days | static |
| `heartbeat` | `errors.recordHeartbeat(tx, "daily")`, only if no earlier step failed | `src/server/errors.ts` |

Weekly: `notices` (`runWeekly`), `deliver`, `heartbeat` (`"weekly"`).

All seven outside functions exist in the tree now and the real daily route ran all nine steps in a test. **Tested**: step isolation with an injected failing step (its own write rolled back, later steps ran, rows recorded), the 500 path, and that a wrong or missing secret runs nothing and records nothing. **Built, not yet run**: Vercel actually calling the routes.

### Request for the integrator: make the imports static

The outside modules are loaded through `aging.optionalModule(name, "server" | "lib")`, which does `import(\`./${name}.ts\`)` or `import(\`../lib/${name}.ts\`)`. This works under vitest (Tested, including the "module is not there" case). **It has never been through a Next.js build.** A template import makes the bundler include every file in `src/server` and `src/lib` as a candidate, and I could not check how Turbopack treats it. Before deploying, replace the `optionalCall(...)` entries in `notify.defaultSteps` with ordinary imports of the functions in the table above, do the same for `dashboard.firstRun` (`intake.firstRunState`) and `notify.deliveryState` (`deliver.emailConnected`, `deliver.pushConnected`), then delete `optionalModule` and `optionalCall`.

## 6. Mobile polish

All **Built, not yet run** on a phone.

- Review daily tasks: on the session screen the task is at the top and every button (Do it, Done, Skip, Finish) sits in one block pinned to the bottom.
- Locate sold inventory: Home prints the first three sold pieces with their bins (no taps). "Sold, waiting to ship" opens a list where the bin is the largest thing in each row (one tap). The item page shows the bin at 48px or larger (two taps). The Orders screens are not mine and were not changed.
- Resolve missing information: the item page shows "N things left for this piece" with one row each for shelf, photos, product, size, and cost (cost only for owner and partners cleared for money). Each row is one tap to the place it is fixed; size has a new inline picker. A sold piece is only ever asked for its shelf.
- Minutes editor at `/work/minutes` (owner and partners), linked from Work. Limitation 61, first half, fixed and Tested at the function level.
- First run: with no items, Home shows a setup card. It links to `/welcome` when `intake.firstRunState` says `isFirstRun`, otherwise to `/recovery`. Tested for an owner and a helper.

## 7. Notifications

Tested as raw SQL under each role: an inventory assistant reads only `all` notices, cannot mark, change, delete or insert finance or admin ones; an accountant reads `all` and `finance`; the owner reads everything. The inbox and the unread badge no longer filter by kind themselves. `sold_elsewhere` notices set `notifications.urgent` when that column exists (it does now; Tested). The weekly job also raises a finance-only notice for open review items, linking to `/money/exceptions`. Limitation 63: the notices half is fixed; "a turned-off person can still read their own team row" is not mine and is unchanged.

The Heads Up pages now state the true alert state from `deliver.emailConnected()` / `pushConnected()`: not part of this build, built but not connected, or connected. "Connected" means configured; nothing was ever sent from here.

## Existing tests changed

- `tests/planning.test.ts`, "rejects a missing or wrong secret and runs nothing": the runner is now called once per step, so `expect(ran).toBe(1)` became a check of the step list.
- `tests/dashboard.test.ts`, "weekly trend agrees with reports.summary": week ranges now come from `dash.weekRanges` (business zone) instead of server-clock arithmetic.

Nothing else in an existing test was edited; new cases were appended.

## Limitations from `docs/11-limitations.md`

- Fixed in these files: 32, 33 (ops and inventory screens only), 34 (for my screens: the work queue keeps its 40-per-kind display cap on purpose, now with full totals beside it; the other lists are paged), 59 (the photo count; "marketplaces still owe me" and the Before I Buy margin are unchanged), 61 (minutes editor; the price-suggestion half is unchanged), 63 (notices half).
- Partly: 13 (the jobs are hardened and recorded; still never run by Vercel), 25 (wording only; delivery is another agent's).
- Unchanged and still open in my area: 12 (no button here has been pressed in a browser), 50 (capacity double counting and one-level nesting), 60.

## Behavior someone might not expect

- `inbox(tx, { canFin })` and `unreadCount(tx, canFin)` still accept the flag and ignore it.
- `searchItems` now returns `total` and makes a second query for it; pass `{ withTotal: false }` to skip it. On a very large inventory the count is the slower of the two queries. It was not timed at scale.
- `listProducts` still accepts `offset`, but the Products page no longer uses `?page=`; old links with `page=` show the first page.
- `tasks.buildQueue` runs more, smaller queries than before (a count and a bounded read per kind).
- On hold means status `reserved`. If holds ever stop using that status, the Home row and `/inventory?status=hold` need to follow.

## Still to verify for real

1. A Next.js build and a deploy, after the static-import change above.
2. Vercel calling `/api/cron/daily` and `/api/cron/weekly` with `CRON_SECRET`; then Heads Up settings should list each step under "Morning job".
3. Home on an iPhone at 390px: that the five blocks read well, the finder works, and "See more" opens.
4. The session screen's bottom button block on iOS Safari (safe-area padding, sticky positioning).
5. Migration `0270` on a Supabase project (only local Postgres 16 so far). Supabase grants new tables to `anon` and `authenticated` by default; the migration revokes and re-grants explicitly, which should hold there but has not been run there.
6. Change the time zone in Settings on the live site and confirm Home's "today" follows it.
