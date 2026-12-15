# Ops module notes: Home, Work Session, Move It Along, Before I Buy, Heads Up, scheduled jobs

## Routes built
| Route | Who | What |
|---|---|---|
| `/` | everyone signed in | Home. Owner/financial view has money; floor roles get a work-focused home with no money queries. |
| `/work` | everyone | Queue overview, session length picker (15 / 30 / 60 / other), own to-dos, past sessions. |
| `/work/run?s=<id>` | session owner | One to-do at a time: Do it / Done / Skip, gentle timer, Finish. Full-screen (the shell hides nav for paths ending in `/run`). |
| `/work/[id]` | session owner | Session summary: what got done, backlog before and after. |
| `/aging` (`?bucket=<key>&show=<id>`) | everyone; cost columns only for `canFin` | Age ranges, recommended idea, item list with bulk actions, price suggestions awaiting approval. |
| `/aging/settings` | owner/partner (`requireAdmin`) | Edit idea per range and the range ends. |
| `/aging/liquidation` | `requireFin` | Up to three what-if scenarios side by side. Reads only. |
| `/planning` | `requireFin`; budget editor owner only | "Before I Buy" evaluation and the owner's buying guide. |
| `/notifications` | everyone | Inbox: unread state, mark read, mark all read, "Take me there". |
| `/notifications/settings` | owner/partner | Per-type toggles, daily/weekly summary toggles, honest delivery status. |
| `/notifications/supplies` | everyone reads; owner/partner/inventory assistant edit | Supplies mini-manager. |
| `/api/cron/daily`, `/api/cron/weekly` | `Authorization: Bearer $CRON_SECRET` | Notice generators under service access. |

`vercel.json`: daily `0 11 * * *` UTC (5:00 am Central standard, 6:00 am Central daylight), weekly `30 11 * * 1` UTC (Monday).

## Migration
`supabase/migrations/0160_ops.sql`: `alter table tasks add column if not exists data jsonb` (old/new price for price suggestions; item lists for bundle to-dos). Applied to `resale_dev`. No new tables, no policy changes.

## Settings keys used
`aging_buckets`, `aging_actions`, `purchasing`, `notifications` (all seeded), plus new optional keys `task_minutes` (per-kind minutes: `ship_order, delist, photo, list, unpack, cost, shelve, missing, return_deadline, aged, live_show, custom`; there is no editor screen for it, it is read if present), `notify_last_run` (`{at}`), and `business.timezone` (optional; default `America/Chicago`).

## Server functions
- `src/server/aging.ts`: `getSetting`, `setSetting`, `businessTz`, `localDay`, `weekKey`, `makeBuckets`, `getBuckets`, `getActions`, `saveAgingConfig`, `agingSummary`, `agedItems`, `onHandFacets`, `planningShows`, `addToShow`, `proposeMarkdown`, `openProposals`, `resolveProposal`, `markGone`, `createBundleTask`, `createActionTask`, `liquidationScenario` (pure), `channelFeeList`.
- `src/server/dashboard.ts`: `storageUse`, `performance`, `weeklyTrend`, `weekStart`, `breakdowns`, `moneyTiles`, `homeData`.
- `src/server/tasks.ts`: `getMinutes`, `buildQueue`, `fitQueue` (pure), `startSession`, `refreshSession`, `markEntry`, `endSession`, `getSession`, `openSession`, `summarize` (pure), `sessionHistory`, `openTodos`, `addTodo`, `completeTask`.
- `src/server/planning.ts`: `RULES`, `getPurchasing`, `savePurchasing`, `evaluatePurchase`, `planningPickers`.
- `src/server/notify.ts`: `getPrefs`, `savePrefs`, `gen*` generators, `deliver`, `runDaily`, `runWeekly`, `runIfDue`, `handleCron`, `inbox`, `unreadCount`, `markRead`, `markAllRead`, supplies CRUD.

## Exact definition of every Home number
"On hand" everywhere = item status in `in_stock, processing, listed, reserved, returned` (same list as `reports.inventorySnapshot`). Periods come from `reports.periodFor` (server clock; see limitations).

Money tiles (only when `ctx.canFin`):
- **Sales today / last 7 days / this month** = `reports.summary(period).revenueCents` = gross − discounts + shipping charged − refunds. "Last 7 days" is today and the six days before.
- **Profit today** = `summary(today).contributionCents` = revenue − known cost − fees − seller-paid shipping (before business expenses).
- **Profit this month** = `summary(month).operatingProfitCents` = contribution − expenses dated this month.
- **Business cash** = `reports.cashSummary(all time).netCashCents` = payouts − purchase totals − expenses + owner money in − owner money out. Shows "Unknown" when zero payouts, expenses, owner-money entries and dated purchases exist. Not a bank balance; purchases with no date are not included (count shown); purchases with unknown total make it "about".
- **Marketplaces owe you** = sum of positive `outstanding` from `reports.receivables` (sales net of fees and shipping minus recorded payouts, per marketplace, excluding direct sales). "Nothing recorded yet" when that list is empty. Always shown as "about", whole dollars.
- **Bought vs sold this month** = `cashSummary(month).purchasesCents` next to `summary(month).revenueCents`.
- **Invested in inventory** = `inventorySnapshot.costKnownCents` (sum of known and estimated costs on hand); items with unknown cost are counted separately, never added as zero.
- **Could sell for** = `inventorySnapshot.resaleEstimateCents`: per on-hand item, the highest price on its draft/ready/active listings, else the product's suggested price; items with neither are left out. Shown with "priced: X of Y items"; null shows "Not enough prices yet".
- **Costs to fill in** = on-hand items with cost status unknown. **Bank lines to match** = `bank_transactions` where `matched_kind is null`.
- **Provisional banner** = `summary(month).provisionalReasons` plus a line when any purchase has no known total. When a figure is provisional it is shown as "about $N" in whole dollars.

Unit tiles (all roles): items on hand, listed (`status = listed`), not listed (`in_stock, processing, returned`), sold so far (`sold, shipped`), from `inventorySnapshot(tx, withCosts)`.

Performance (`dashboard.performance`):
- **Average profit per item** = sum of `v_sale_profit.profit_cents` ÷ number of sales where it is not null, all time. Sales with unknown cost are excluded and counted ("N left out"). Refunded sales are included with their real (possibly negative) profit.
- **Average days to sell** = mean of `sold_at − coalesce(received_at, created_at)` in days, floored at 0, over all non-canceled sales not later returned-and-restocked. Displayed as whole days.
- **Sold in the last 30 days (sell-through)** = sales in the trailing 30 days (not restocked) ÷ (items on hand now + those sales).
- **Inventory turnover** = (known cost of goods on sales in the trailing 90 days × 365 ÷ 90) ÷ current on-hand inventory at known cost, one decimal. "Not enough data" when either side is zero, or more than half of those sales, or more than half of on-hand items, have unknown cost.
- **Came back (return rate)** = sales in the trailing 90 days having any refund with `item_returned` ÷ sales in that window.

Trends (`weeklyTrend`, 12 Monday-start weeks ending with the current one): sales = sum of `net_revenue_cents`; profit = sum of `net_revenue − fees − shipping − coalesce(cost, 0)`, i.e. exactly `summary().contributionCents` for that week (a test holds them equal for all 12 weeks); added = items whose `coalesce(received_at, created_at)` falls in the week (excluding unused labels and removed); sold = items with status sold/shipped whose `sold_at` falls in the week.

Breakdowns (`breakdowns`, all time, top 5 by profit): by where it sold, supplier (item → purchase → supplier), brand, category, live show. Same per-sale profit expression as above; rows with unknown-cost sales are flagged and shown as "about".

Aging (`agingSummary`): on-hand items grouped by `v_items.age_days` into ranges built from `aging_buckets` (default 0–30, 31–60, 61–90, 91–180, 181–365, over 365); known cost and unknown-cost count per range for `canFin` only.

Storage (`storageUse`): capacity = sum of `capacity` over non-archived shelves/bins that have a capacity and no child with a capacity (so a shelf and its bins are not double counted). Used = on-hand items sitting directly in such a place, or in a child of it that has no capacity of its own. Also: items on shelves with no capacity set, items with no shelf, and bins over capacity.

## Work queue rules
Priority order (lower first): overdue orders 0; urgent take-down to-dos 1; orders due today 2; return windows closing within 2 days 3; other urgent to-dos 5; other orders 10; missing items 20; returns closing within 7 days 25; purchases to unpack 30; photos 40; ready to list 50; ordinary to-dos 55; shelving 60; costs 70 (`canFin` only); next live show 80; older inventory 90; low-priority to-dos 95. "Today" and "overdue" use the business time zone.
`fitQueue(entries, minutes)`: urgent entries in priority order while they fit, then one entry per kind of work in rotation while anything fits; the total never exceeds the minutes; entries that don't fit are left out. Nothing fits → a friendly message, no session row.
Completion: on returning to a session the data behind each pending entry is re-checked (order no longer awaiting shipment, to-do closed, photos exist, listing exists, shelf set, cost set, item no longer missing, purchase fully received, show line-up grew). Return-window and older-inventory entries can only be marked done by hand. Backlog reduction = queue counts per kind at session start vs. at end.
No streaks, goals or rankings exist anywhere.

## Approval rules implemented
- Markdown: draft/ready listing → `markdown_proposal` to-do; price changes only on Approve (owner/partner; enforced by listing row security). Active listing → `update_price` to-do titled "Update price on <marketplace>: <item>"; the app's stored price changes only when she taps "I changed it". A listing's `min_price_cents` is respected as a floor.
- Donated/disposed: owner/partner only, browser confirm, status change only; draft/ready listings are ended, live listings become `delist_needed` with an urgent take-down to-do.
- Add to show: inserts `show_items` for a show in `planning`/`ready`; requires owner/partner (show_items row security).
- Liquidation calculator and Before I Buy are read-only. A hard purchasing limit only changes the wording of a notice.

## Notifications
Dedupe keys: `ship:<day>`, `delist-open:<day>`, `return:<purchase>:<7|2>`, `cap-bins:<week>`, `cap-all:<week>`, `supply:<id>:<week>`, `missing:<week>`, `aged:<range>:<week>`, `unrec:<week>`, `summary:daily:<day>`, `summary:weekly:<week>`. Cap: 6 non-summary notices per business day; held-back ones are created on a later run. Notices contain counts only, never dollar amounts, because the `notifications` table is readable by every active team member. The bank-matching notice is hidden from non-financial users in the inbox query (it is still readable at the database level; it carries only a count).
Opportunistic run: when an owner/partner with financial access opens Home, `runIfDue` runs daily + weekly generators at most once an hour, in its own transaction, errors swallowed and logged.
Email and push delivery are NOT built; the settings page says "In the app only, for now".

## Tests (real Postgres, no mocks)
`npx vitest run tests/dashboard.test.ts tests/aging.test.ts tests/planning.test.ts` → `Test Files 3 passed (3)`, `Tests 57 passed (57)`.
- `tests/dashboard.test.ts` (21): empty-account nulls; average profit excludes unknown cost; days to sell; sell-through; return rate; turnover and its "not enough data" case; weekly trend equals `reports.summary` for all 12 weeks; brand breakdown; cash unknown-then-known; storage capacity rule; floor-role home has no money keys and does not error; queue ordering (overdue order first); 15-minute fit; fixed-list fit arithmetic; `task_minutes` override; full session lifecycle with auto-detected completion and backlog before/after; floor user session.
- `tests/aging.test.ts` (15): bucket boundaries 30/31, 60/61, 365/366 via `received_at`; cost per range and none for floor roles; idea editor and changed ranges; markdown proposal does not change price until approved, non-owner cannot approve; live listing never changed automatically; add to show; bundle/return eligibility; donate permissions and record kept; scenario math exact (percent, flat price, donate, unknown cost).
- `tests/planning.test.ts` (21): not-enough-history case; similar stock, history, supplier, velocity; recovery weeks at 27000 vs 27001 cents; velocity warning at 26 vs 27 weeks; storage 20 vs 21 into 20 free; margin at 50.00% vs 49.95%; budget and hard limit never block; substantial at 9 vs 10 units and 12 vs 13 weeks; unknown-cost warning; owner-only budget; generators' content; daily cap; second run creates nothing; weekly dedupe; next-day carry-over; preferences; hourly opportunistic guard; inbox; supplies; cron rejects unset secret (503) and missing/wrong secret (401) and runs nothing; the real `GET` route handlers reject wrong secrets and accept the right one.
- `npx tsc --noEmit` and `npx eslint` are clean for this module's files.

## NOT verified (be careful)
- **No page was rendered.** `next dev`/`next build` were not run (per conventions), so every screen, form, link and chart is type-checked and lint-clean but has never been opened in a browser, on a phone or otherwise. Layout at 390px, the SVG charts' appearance, and tap-target sizes are unverified.
- The "Compare ways to clear the ticked items" button uses a native `formAction="/aging/liquidation" formMethod="get"` on a button inside a React action form. Not verified in a browser. With many ticked items the URL may get long (the page reads at most 500).
- Buttons that send `name="op"` values through `useActionState` forms (Done/Skip, bulk actions, +/−) rely on the submitter being included in the form data; not verified in a browser.
- Vercel cron delivery itself (that Vercel calls the routes with the bearer secret) needs a deployed project with `CRON_SECRET` set. Only the handlers were tested.
- Links into other modules assume these exist and accept these parameters: `/inventory?noshelf=1`, `/inventory?status=listed|missing`, `/inventory?q=<purchase code>`, `/inventory/[code]`, `/photo/[code]`, `/purchases/[id]`, `/purchases/costs`, `/money/reports`, `/money/bank`, `/orders`, `/orders/pick`, `/listings`, `/live`, `/locations`, `/sales`, `/add`, `/recovery`. The inventory parameters were read from that page's source; the rest were not checked.

## Known limitations
- `reports.periodFor` and `dashboard.weekStart` use the server's clock. On Vercel that is UTC, so "today" and week boundaries on Home roll over at 6 or 7 pm Central. (Shared file; not edited. Notices and the work queue use the business time zone.) `v_items.age_days` uses the database's `current_date` the same way.
- Breakdown "see all" links go to `/money/reports` without pre-selecting the grouping.
- Photo to-dos treat an item as needing photos when it has none of its own, unless its product allows shared photos and has product photos. `inventorySnapshot.noPhotos` (shared) uses the simpler rule, so the two counts can differ.
- Queue entries are capped at 40 per kind; counts are always the full totals.
- Marking a take-down to-do "Done" sets its listing from `delist_needed` to `ended` (only owner/partner have that right at the database; for others the to-do closes and the listing status stays).
- "Done" on a price-suggestion entry inside a session marks the entry done in the session but leaves the suggestion open until approved or declined on Move It Along.
- Storage capacity only looks one level down (a bin inside a shelf); deeper nesting with capacity on a grandparent is not attributed.
- Liquidation profit and percent recovered only use items with a known cost; items with no current price are left out of percent-based scenarios (both shown on screen).
- Before I Buy: expected margin is before fees and shipping. Velocity needs at least 3 similar sales ever. Similar = same product, else same brand and category (case-insensitive), else whichever of the two was given.
- A second weekly bank notice can be held back by the daily cap and arrive a day later.
- There is no screen to edit `task_minutes`; defaults are used unless the key is set directly.
- Chart colors `#2f7d4f` / `#c4873a` are not theme tokens: the muted brand sage and blush failed a color-blind separation and contrast check on the paper background, these two passed. Light mode only (the app has no dark mode).
- If another module adds a `data` column to `tasks`, `0160_ops.sql` uses `if not exists` and would not conflict, but the meaning must match.
