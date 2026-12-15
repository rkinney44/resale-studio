# Wave 2 integration

Written 2026-12-15. Labels: **Tested** (run here), **Built, not yet run** (needs a real service or device), **Not built**.

## Starting state found

Nothing was committed after 5d1ffd4. All seven builders' work and the previous integrator's partial edits were uncommitted in one working tree (262 changed paths), so the two could not be told apart by git. Each item below was checked by reading the code and running it.

First checks, before any change: `npx tsc --noEmit` clean; `npx vitest run`: `Test Files 25 passed (25)`, `Tests 545 passed | 1 skipped (546)`.

## Per item: state found, what was done

**A1. cancelSale restores quantity listings.** Found done: `core.cancelSale` restores by default (`restoreQuantityListings !== false`), the explicit calls in `orders.ts` and the `undo` helper of `tests/listings.test.ts` were already gone. Left as is. Orders, listings, live, imports and core tests pass in the full run.

**A2. Guarded lookups to static imports.** Found mostly done: `aging.optionalModule` / `optionalCall` deleted, `notify.defaultSteps` and `deliveryState` on static imports, `imports.ts` imports `raiseException` / `resolveException` directly, `dashboard.firstRun` uses `intake.firstRunState`. Done here: one leftover `await import("@/lib/storage")` in `purchases/actions.ts` made static. The two remaining `to_regclass` uses are not guards (the migration runner and the health check test for the migrations table). Remaining dynamic imports are deliberate: `instrumentation.ts` (Next's runtime split), `api/backup/_lib.ts` (keeps cookie code off the token path), `upload-client.ts` (loads supabase-js in the browser only when needed).

**A3. Migration 0920_integration2.sql.** Not started; done. `v_items.photo_path` is the first photo's display copy (`coalesce(display_path, storage_path)`), `original_photo_path` and `keywords` appended at the end. `app.inv_progress` counts shelf space once per spot by the `capacityTotals` rule (a limit counts only where nothing inside it has one). `app.inv_search_ids` dropped: nothing in the app called it (0270's page/total pair replaced it); the one test that used it now uses `app.inv_search_page`. `app.bind_sale_item` gains `p_allow_returned` (see A4). Built on scratch database `rs_scratch_integ`, run twice there (both clean), then saved; applied by every test database and by `npm run db:local`. Photo deletion: the floor undo (`add/actions.ts`) now removes `.view.jpg` and `.ai.jpg` with the original (the photo screen already did); the database function only returns paths, the app deletes files. Places that need the original (photo zip, backups) read the `photos` table directly, not `v_items`.

**A4. One definition of available.** Found: `v_availability` (0210) already subtracts returned items, so it and /stock agree; the stale comment in `listings.ts` saying otherwise was corrected. Done: `app.bind_sale_item` refuses an uninspected returned item unless `p_allow_returned` is true; `core.bindSaleItem` takes `allowUninspectedReturn`. This is also the Whatnot agent's request 5 (the database function itself refuses). Tests in `tests/integration.test.ts`.

**A5. Generic sales import and holds.** Found: a held item's row failed inside `recordSale` and reached the review list with kind `unreadable_row`, and validation showed it as ready. Done: `prepareSales` sends it to Needs review with kind `item_on_hold` and the reason "ITM-… is on hold, so this sale wasn't recorded…"; the hold is never overridden. Test added.

**B6. Navigation and landing.** Not started; done. `nav.ts` adds What's Available (/stock), Listings to Update (/listings/tasks), Needs Review (/money/exceptions, financial), AI Help (/ai, admin). `tests/nav.test.ts` checks every href is a page. Home redirects the owner to /welcome when `firstRunState` says first run. After sign-in the login action sends inventory_assistant to /recovery, fulfillment_assistant to /orders, photographer to /photo, accountant to /money (`landingFor` in nav.ts, looked up in `src/lib/landing.ts`). A first attempt (Home redirecting on `?signin=1`) did not work in the browser after a server-action redirect; the decision moved into the sign-in action. Whatnot request (a): Home shows "N Whatnot rows need a look" for owner/partner, and More shows counts on Whatnot and Needs Review.

**B7. PendingWork in the shell.** Done. Its floating position was raised (6.75rem) because at 5.5rem it overlapped the raised Add button by a few pixels (measured in flow3); page bottom padding raised to match. The chip now says "receipt" for receipts instead of "photo".

**B8. sw.js push.** Done as written in the infra notes (check inside the existing message listener), `CACHE` bumped to v3, fetch handler unchanged (only static build files cached, pages never stored), update flow unchanged. Push delivery itself is **Built, not yet run** (no push provider, no device).

**B9. Daily and weekly jobs.** Found done by the previous integrator: every listed function imported statically and called once (snapshots test asserts the step list against the real route). Done here: Settings > System check states "Nightly file cleanup: Looking only" until `maintenance.orphan_cleanup_live` is true, and a `heic-copies` step (see 16).

**B10. /api/backup public.** Done only after `tests/backup-routes.test.ts`: it finds every handler under `src/app/api/backup` (5) and calls each with no session, a malformed token, a well-formed wrong token, a bare token without "Bearer", and a signed-in helper. All refused (401/403); the real token gets 200. Then `/api/backup/` added to `PUBLIC_PREFIXES`, expected list in `tests/infra.test.ts` updated, docs 03 and 09 updated.

**B11. storage.listFiles.** Done for both modes. Backups in the app now use `appStore()` in new `src/server/app-store.ts`, built on storage.ts (listing, reading, writing with upsert, removing; the secret key comes through `env.ts`). It is a separate file because storage.ts is server-only and backup.ts is also loaded by the command-line tools, which keep their own `localStore` / `supabaseStore`. The key-mirroring hack in env.ts and its allowance in infra.test.ts are removed.

**B12. vercel.json buildCommand.** Done. Manifest regenerated after the last migration: 21 files, including 0280_whatnot.sql.

**B13. Pick order and listing to-dos.** Pick list and order lines sort with `locations.binOrder`. In `tasks.ts`, `delist`, `update_quantity`, `pause_listing`, `resume_listing` link to /listings/tasks, are left out of the generic to-do list, and `completeTask` refuses them (they are finished on Listings to Update, which records the count). Behaviour change: finishing a take-down in a Work session no longer ends the listing by itself. Test added.

**B14. AI userId and confidence.** `draftListing` and both `extractReceipt` calls pass `userId`. `applyAiDraft` stores the confidence per field (`ai_fields._confidence`), the listing editor shows "AI is fairly sure / somewhat sure / unsure" beside each AI field. Test added. Not done: adding `items.keywords` to the facts sent for a draft (mobile request 7c).

**B15. Receipt queue and /scan.** The prerequisite was small: `uploadReceiptAction` skips its redirect when sent from the queue (`queued=1`). The receipt form tries the upload directly (keeping the duplicate notice and review page) and, only when there is no connection, hands the file to `enqueueReceipt`. Tested in flow3 H in the real app. /scan put-away: `queuedAssignBin` runs under `withIdempotency`, so it is safe to repeat; a move that fails for lack of connection is queued per item. A scan that can't reach the server to look the code up at all still shows the old "check your connection" message (the lookup itself needs the server). Pick and pack pages: not touched.

**B16. HEIC server display copy.** Built and Tested locally. `npm install heic-convert` worked (with `--legacy-peer-deps`, needed because of an existing peer conflict between vitest 5 and @types/node 20, unrelated to this package). A real HEIC was made with pillow-heif (pip) and decoded. heic-convert has no resize, so its two parts are used directly: `heic-decode` (libheif as WebAssembly, LGPL-3.0 via libheif-js; heic-decode itself ISC) and `jpeg-js` (BSD-3-Clause); heic-convert was then removed. `serverDisplayCopy` decodes, shrinks to 2048 on the longest side, saves JPEG 85; `savePhoto` uses it when the phone sent no copy; a daily `heic-copies` step converts up to 25 waiting photos. Fixture `tests/fixtures/sample-3000x1500.heic` (11 KB). The three packages are in `serverExternalPackages`. **Built, not yet run** on Vercel (WebAssembly memory and time on a 12 MP iPhone photo there are unmeasured; the 3000x1500 sample decoded in about 130 ms here). Licence note for the owner: libheif-js is LGPL-3.0, used unmodified as a separate package. Known limit: a HEIC that can never be decoded stays first in line; 25 such photos would block the nightly step for the rest.

**B17. Test databases.** Found done: per-process suffix (`RS_TEST_DB_SUFFIX` or pid), databases and storage folders dropped after each file (`tests/setup.ts`), 25,000-row test runs with `RUN_SLOW=1` or `CI`.

**B18. e2e.** `static-paths.txt` is written from the build output by `e2e/gen-static-paths.mjs` (74 pages). `seed.ts` writes `e2e/.seed.json` (git-ignored); `e2e/lib.mjs` reads it and fills `{name}` paths; `dynamic-paths.txt` uses names only (37). `samples.mjs`, `flow1.mjs` (guided floor flow, print run), `flow2.mjs` read ids from it. New: `flow3.mjs`, `reseed.sh`, `w2-shots.mjs`. The seed adds a three-unit quantity listing and an inventory assistant sign-in (via reseed.sh).

## Other changes made along the way

- "Sell it anyway" on a held item now asks why; the reason is stored with the override in the change history (`SaleInput.overrideReason`).
- Order page (Whatnot agent's file, editable after its hand-off): "Print as 4 x 6" next to the label file (floor request 3); docs/04 updated.
- Sale page and Money: a known zero no longer shows as "-$0.00" or "+$0.00".

## The other agent's files

While they worked, `tsc` failed twice in their files (`whatnot/panels.tsx`, then `orders/pick/pick-client.tsx` missing and `live/[id]/run/live-queue.ts`); each cleared within minutes and nothing was changed by me there. No failures in their files after their hand-off: every route of theirs (including /whatnot tabs, /orders/pick, /orders/[id], /live/[id], /live/[id]/run) crawls clean at all three sizes, flow2's packing step passes on their order page. Their requests: (a) done; (b) scanPick/scanPack kept; (c) done in 0920; (d) see limitations.

## Not completed, and limitations

- Scans that bind a unit at picking use their own offline queue (`rs-fulfill`, and live shows `rs-live`) that does not appear in the shared waiting-work chip. Unifying needs a way to register handlers in `src/lib/offline/handlers.ts` (a fixed map today); not a small change, not done.
- Mobile request 7c (keywords into the listing draft facts) and 9 (item page photo message tone): not done.
- Infra request 3 (urgent "sold elsewhere" notice at sale time) and 4 (`notify.savePrefs` merge): not done; the infra agent's workaround stays.
- The floating chip covers page content behind it while visible (it floats); the page has extra bottom room so the last content can scroll clear.
- /scan: an item lookup with no connection is not queued (only the move is).

## Final results (exact lines, after the last change)

- Fresh `npm run db:local`: `postgres://postgres@127.0.0.1:54329/resale_dev`
- `npx tsc --noEmit`: exit 0, no output.
- `npx eslint src tests e2e tools scripts`: exit 0, no output.
- `npx vitest run`: `Test Files 29 passed (29)`, `Tests 583 passed | 1 skipped (584)`.
- `RUN_SLOW=1 npx vitest run` (run before the last UI-only changes): `Test Files 29 passed (29)`, `Tests 584 passed (584)`, `Duration 221.95s`.
- `rm -rf .next && npx next build`: `✓ Compiled successfully in 15.5s`, exit 0.
- Crawl, 111 addresses, production build on the seeded database: `111 of 111 pages clean at mobile`, `111 of 111 pages clean at ipad`, `111 of 111 pages clean at desktop`.
- `flow1.mjs`: 12 PASS, 0 FAIL (100 labels, 62.0 x 29.0 mm). `flow2.mjs`: every check true, second sale refused. `flow3.mjs`: 31 PASS, 0 FAIL, `flow3: all passed`.
- `mobile-scan.mjs`: `mobile-scan: 30 passed, 0 failed`. `mobile-queue.mjs`: `mobile-queue: 55 passed, 0 failed`. Both run the client code in their own harness, not against the app server; the real-app offline path is flow3 H.
- Screenshots at phone size in /tmp/shots: w2-home, w2-welcome, w2-floor-flow, w2-stock, w2-money, w2-money-exceptions, w2-listings-tasks (with a to-do) and -empty, w2-data and w2-data-backup, w2-settings, w2-more, w2-pending-chip. Looked at each; fixed the chip overlap, the chip's "photo" wording for receipts and the signed zero amounts.

## Unverified without real services or devices

Push alerts on a phone (service worker code only); email delivery; Supabase Storage listing/upload/delete through `listFiles` and `appStore` (written to the supabase-js API, run only in local mode); the scheduled backup pull with a token against a deployed site; Vercel running `npm run build` and the HEIC WebAssembly decoder there; camera scanning, printers and Rollo output on real hardware; Safari/iPhone behaviour of the waiting-work queue.
