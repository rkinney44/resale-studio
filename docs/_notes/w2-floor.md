# Wave 2, floor: labels, intake, scan, recovery, shelves and bins

Written 2026-12-15. Honest status first: **everything below is tested at the server level against real Postgres with real row level security. No screen was opened in a browser, and no printer, scanner, iPhone or iPad was involved.** Screens are type checked and linted only.

## Results (exact lines)

- `npx vitest run tests/labels.test.ts tests/locations.test.ts tests/intake.test.ts`: `Test Files 3 passed (3)`, `Tests 59 passed (59)` (28 labels, 18 locations, 13 intake; 33 of these existed before and still pass unchanged).
- Full suite, `npx vitest run`, last run: `Test Files 3 failed | 21 passed (24)`, `Tests 4 failed | 493 passed | 31 skipped (528)`. The 4 failures and 1 failed file are all in other agents' files and were changing between runs while they worked:
  - `tests/exports.test.ts` (2): the expected table list contains `schema_migrations` and the export does not.
  - `tests/uploads.test.ts` (2): `duplicate key ... suppliers_name_key`, and a cleanup count.
  - `tests/ledger.test.ts`: `database "rs_test_ledger" does not exist` (another run of the same file was going at the same time).
  - An earlier full run had `tests/imports.test.ts` fail at database setup instead; it passed on the next run. None of the failures mention a table, function or file of this module. Rerun the full suite once the other agents are done.
- `npx tsc --noEmit`: one error, `tests/ledger.test.ts(842,68): error TS2871` (not my file). Nothing in my files.
- `npx eslint` on every file listed below: clean.

## What changed (files)

New: `supabase/migrations/0230_floor.sql`, `src/server/intake.ts`, `tests/intake.test.ts`, `src/app/(app)/add/floor-flow.tsx`, `src/app/(app)/add/fix/{page,fix-client}.tsx`, `src/app/(app)/welcome/{page.tsx,actions.ts}`, `src/app/(app)/recovery/{trend,estimate-form}.tsx`, `src/app/(app)/labels/{mark-labeled.tsx,job/[id]/page.tsx,job/[id]/job-client.tsx,purchases/page.tsx,purchases/lot-print.tsx,blank/void-form.tsx}`, `src/app/api/labels/{job,lots,shipping}/route.ts`, `docs/12-helper-guide.md`, `docs/13-hardware-shopping-list.md`.

Rewritten or edited: `src/server/labels.ts`, `src/server/locations.ts`, `src/app/api/labels/{_lib.ts,items/route.ts,csv/route.ts}`, `src/app/(app)/labels/{actions.ts,page.tsx,items-page.tsx,print-panel.tsx,blank/page.tsx,blank/reserve-form.tsx,reprint/reprint.tsx,bins/bin-picker.tsx,show/page.tsx,help/page.tsx}`, `src/app/(app)/add/{actions.ts,page.tsx,add-client.tsx}`, `src/app/(app)/recovery/{page.tsx,actions.ts}`, `src/app/(app)/locations/{actions.ts,page.tsx,[code]/page.tsx,audit/page.tsx,audit/audit.tsx,new/new-forms.tsx}`, `src/app/(app)/scan/scan-client.tsx`, `tests/labels.test.ts`, `tests/locations.test.ts`, `docs/04-hardware-and-printing.md`, `docs/05-inventory-recovery.md`.

Removed: `src/app/(app)/recovery/loop-client.tsx` (replaced by the shared guided flow). `recoveryScanAction` and `recoverySaveAction` are gone with it; nothing else imported them.

Not touched: `core.ts`, `inventory.ts`, `inventory/**`, `photo/**`, the orders route, nav, Home.

## Migration 0230_floor.sql

Built and run twice on a scratch database, then in true file order on a fresh one, before saving. Applied to `resale_dev`.

- `intake_batches` (`batch_code` like `BAT-000001` from `intake_batch_seq`, `kind` intake or label_roll, product, purchase, who, when, `item_count`, note) and `items.intake_batch_id`.
- `items.label_printed_at` (first confirmed print), `items.label_void_reason`.
- `label_jobs` (the frozen list of labels in one print run, status ready / printed / not_printed) and `label_prints` (one row per confirmed label: item or location or purchase, kind item|hangtag|location|lot|show, format, when, who, reprint, reason). `label_prints` has a `lot_id` column in addition to the item and location columns asked for, so purchase labels have something to point at.
- `app.natural_key(text)` and an index on `locations` for shelf order.
- `app.report_missing(item, location)` and `app.undo_intake(item)`, both security definer, both checked for role inside.
- Two extra policies so photographers and fulfillment assistants can insert and update `inventory_audits`. Before this, a count by either role failed at the final insert.
- Row level security on the three new tables in the 0002 style; 0900 rewrites them afterwards as usual.

`0910` replaces `v_items`, so nothing new was added to that view; the label queries join `items` for the two new columns.

## A. Labels (DIRECTIVE 7)

| Asked | Built | Tested how |
|---|---|---|
| Batches, print by batch | `recordBatch`, `intakeBatchTracked` (intake.ts), `reserveLabelRun` records a roll. `?batch=<id or BAT code>` on `/labels`, `/labels/items`, `/api/labels/items`, `/api/labels/csv`. `?from=&to=` and `?items=` unchanged. | Two overlapping transactions: A is paused after its first group of items (a proxy on the transaction delays A's first `insert into items`), B creates and commits a whole batch, A finishes. Asserts the numbers really interleave, the old range picks up 10 labels, and each batch prints exactly its own 6 and 4. |
| Printed tracking with confirm | `createLabelJob` freezes the list; `/labels/job/[id]` shows parts and "Did these print?"; `confirmLabelJob` records. A GET never writes. | Route download leaves `label_printed_at` null; No records nothing; Yes records once; second Yes records nothing more. |
| Unprinted only, per batch, purchase, shelf range | `unprintedOnly`, `batch`, `lotId`, `shelfFrom/shelfTo` on `ItemQuery`; `printedSplit`; `markAlreadyLabeled` for items labeled before tracking existed | Counts checked per list, per purchase (100, then 60 left after printing 40), per shelf range including bins inside the last shelf |
| Reprint with reason | Reprint screen requires a reason; `label_prints.reprint` and `reason`; `printHistory` | History order and reasons asserted; first-print time does not move |
| Purchase labels | `LotLabel`, `loadLotLabels` (reads `lot_labels` only), `/labels/purchases`, `/api/labels/lots` | All 4 sticker formats x 2 barcode styles; barcode decoded with zxing back to the purchase number; `core.resolveScan` returns kind lot; text contains no money |
| 4 x 6 shipping label | `shippingLabelPdf`, `/api/labels/shipping?order=` | Page is 288 x 432 pt; drawing matrix read back from the PDF for an upright, a square and a sideways picture; PDF passed through byte for byte; 401 signed out, 403 inventory assistant and photographer, 200 fulfillment assistant, partner without money access and owner, 404 for no label and for a document that is not a shipping label |
| Bigger runs | 5,000 per job, parts of 500; legacy GET over 1,000 returns a parts page; `?part=N` | 1,200-label roll: three parts cover every number once, part 3 rendered through the route is 200 pages |
| Characters outside WinAnsi | `printable()`: keep what the font has, strip accents the font lacks, one `?` for anything else; `unprintableCount` drives a warning on the print screen | Western, Polish and Czech names, emoji (including a multi-part one), CJK, Cyrillic |
| Rolls | `listRolls`, `labelsLeft`, `voidLabel`; `/labels/blank` | Reserve 1,200, use 3, void 1: counts, next unused, voided label refused forever, next roll starts after the last number |
| Hardware research and docs | `docs/04`, `docs/13` | Sources below |

Unicode font decision: `node_modules/@fontsource-variable` holds only `dm-sans` and `fraunces`, and pdf-lib cannot embed a custom font without `@pdf-lib/fontkit`, which is not installed. So transliteration it is. Documented in `docs/04`.

A real bug found while testing: pdf-lib reads an image from the start of the underlying memory block, and a Node `Buffer` can sit in the middle of a shared one, which made a JPEG fail with "SOI not found". `shippingLabelPdf` now copies the bytes first.

JPEG labels with a rotation flag inside the file (EXIF) are placed as stored, not turned. Not handled.

## B. The floor workflow

`FloorFlow` (`add/floor-flow.tsx`) is the one guided screen, used on `/add` ("One at a time") and on `/recovery`. Six steps in a strip that stays on screen: Scan, Photo, Details, Label, Bin, Done. No navigation between steps; the Done card moves on by itself after 1.8 seconds; Undo is on screen after every save.

- One server save: `intake.floorSave` calls `inventory.recoverySave`, `intakeSingle` and `linkItemToProduct`; it does not duplicate them.
- Photos: held until the item exists, then sent with `uploadPhotosFor` from `inventory/ui.tsx`, which is `prepareUploads` plus the `uploadItemPhotos` action. They upload in the background so the flow does not wait.
- Shared attributes: scanning a known tag barcode or product label, or picking a product, fills in everything known (`productPrefill` adds the last condition used). Only size and color, condition, flaws, photos and bin are asked.
- Batch: the existing grid, now recorded as a batch with a by-batch label link, still one screen (the label link opens in a new tab).
- Undo (`app.undo_intake`): own save only, 15 minutes, not if listed or sold. A preprinted label is released; a made-up number is retired. Photos are removed from the record and from storage.
- `/add/fix`: bin, photo, product, size queues, one item at a time, with skip.

Not done: the flow does not remember a half-finished item across a reload (the item is saved at step 3, so at most a photo and a few taps are lost). The retry queue for failed uploads belongs to the mobile agent; this flow reports a failed photo and carries on.

## C. First run and the helper

- `/welcome`: five steps with the unit wizard embedded (`UnitForm` is now exported and takes `next="welcome"`), bin labels, a roll, the helper explanation, the scan loop. Each step can be skipped; "Not now" sets a flag.
- `intake.firstRunState(tx)` returns `{ isFirstRun, step }`. `isFirstRun` is true only for the owner of a studio with no items and no shelves who has not tapped "Not now".
- `/recovery` for an inventory assistant is a short page: the loop, today's count, labels left, four buttons. No setup, no receipts, no costs.
- Backlog: `intake.backlog` gives 14 days by the business calendar (`app.today()`, `app.tz()`), counting an item on the day it was labeled in, not the day its blank label was made. "About N left" only when `recovery.estimated_total` is set (owner or partner sets it on the page).
- Helper proof: one test revokes the signed-in role's table rights on every table whose read policy mentions `can_fin` (it checks the list includes purchase_lots, item_costs, sales, refunds, expenses, payouts, owner_equity, bank_transactions, documents, audit_log), then runs the helper's day: page loads, scan, save, photo row, bin, purchase label, batch tied to a purchase, undo, the fix queue, a print run with confirm, a count, report missing. Any statement that names a financial table would fail with "permission denied". All pass.
  - To make that true, `intakeBatchTracked` and `floorSave` attach a purchase themselves and call `app.sync_lot_received`, instead of passing the purchase into `inventory.intakeBatch` / `intakeSingle`, which run an `update purchase_lots` (harmless for a helper, zero rows, but it names the table). Side effect: the purchase's received count is now right when a helper adds items.

## D. Shelves and bins

| # | Fix | Test |
|---|---|---|
| 50 | `capacityTotals`: a limit counts at the most specific level that has one. Used by `storageOverview`, `buildMap` and the new `locationDetail().rollup`, which also makes a shelf's page reflect its bins. `/recovery` uses these numbers instead of `app.inv_progress`'s capacity (that function is in 0110 and still double counts). | Shelf 30 + three bins of 10 + unit 40 totals 30, not 100 |
| 51 | `app.natural_key(code)` in SQL, `naturalKey` / `naturalCompare` / `binOrder(tx, column)` exported from `locations.ts`. Used in every ordering in my files. | N-1, N-2, N-2-9, N-2-10, N-10, N-100 |
| 52 | The count draft is an `inventory_audits` row (`finished_at` null, `detail = {status: "draft", scanned}`), saved after every scan. `startAuditDraft`, `saveAuditDraft`, `openAuditDraft`, `discardAuditDraft`; `saveAudit({auditId})` finishes the same row. | Reopened from a fresh transaction, finished as one row, hidden from "recent counts" until finished |
| 53 | `markMissing` now goes through `app.report_missing` for every role. | Fulfillment assistant and photographer report; they still cannot insert tasks or notifications directly; accountant and a turned-off person are refused |

## Limitations from docs/11-limitations.md

| # | Status |
|---|---|
| 46 | Fixed. Printed tracking; "today" is now her calendar day. |
| 47 | Fixed. Labels print by batch. |
| 49 | Fixed. 5,000 per run in parts of 500; unprintable characters are marked, not dropped. Not every script prints (no fontkit). |
| 50 | Fixed in my module. `app.inv_progress` (0110) still double counts; see requests. |
| 51 | Fixed in my module. The picking list is in `orders.ts`; see requests. |
| 52 | Fixed. |
| 53 | First half fixed (report missing). The photographer and AI suggestion half is in the photos module: unchanged. |
| 7, 8 | Still open. No printer or scanner tried. `docs/04` now has the acceptance test to close them. |
| 26 | Still open by design. `docs/04` documents why (b-PAC Windows only, Brother SDK native only, WebUSB opposed by WebKit). |
| 24 | Unchanged (shipping label upload size is the orders route). |
| 32 | Fixed in my files only: every date in labels, locations, add, recovery and welcome goes through `src/lib/time.ts`. |
| 6, 12 | Still open. None of my screens was opened in a browser. |

Behavior changes to existing tests: none were edited to pass. The `getCtx` stand-in in `tests/labels.test.ts` gained `profile`, `canFin` and a `can()` with the real rule, for the shipping route.

## Requests for the integrator

1. **Home** (`src/app/(app)/page.tsx`): `const fr = await ctx.db((tx) => firstRunState(tx)); if (fr.isFirstRun) redirect("/welcome");` from `@/server/intake`. Optionally a "carry on setting up" card when `fr.step < 6`. Until then `/recovery` shows a "Start here" notice that links to `/welcome`.
2. **Helper landing**: send `inventory_assistant` to `/recovery` after sign-in (or from Home). `MODES` in `nav.ts` already points the assistant mode there. Until then a helper opens More, Get Organized; the helper guide says so.
3. **Orders screen**: add a "Print as 4 x 6" link to `/api/labels/shipping?order=<id>` next to the existing label link.
4. **Pick list** (`src/server/orders.ts`): order by `binOrder(tx, "l.code")` from `@/server/locations`, or `app.natural_key(l.code) collate "C"`.
5. **`app.inv_progress`** (0110): its `capacity_total` sums every limit. Either drop the capacity fields or use the rule in `capacityTotals`.
6. **Inventory item page**: could show `printHistory(tx, code)` and `items.label_printed_at`. The link `/labels?items=<code>` still works and now goes through a tracked run.
7. **Backup and export**: three new tables (`intake_batches`, `label_jobs`, `label_prints`) and three new `items` columns. Check the export and the restore script include them.
8. **`e2e/samples.mjs`** scrapes `/api/labels/...` links out of `/labels/items`. That page now creates a print run first, so the only direct link left on it is the CSV. The direct PDF links still work if built by hand. `e2e/flow1.mjs` follows the batch label link, which is now `/labels?batch=BAT-...`; its query string works unchanged against `/api/labels/items`.
9. **Navigation**: `/welcome`, `/add/fix` and `/labels/purchases` are reached by links only. Nothing was added to `nav.ts`.
10. `docs/04` says the order screen's 4 x 6 link is pending; update it when request 3 lands.

## Research sources (all read 2026-12-15; copy dates where the reader reported one)

| Claim | Source |
|---|---|
| QL-800: USB is the only interface; 300 dpi | https://support.brother.com/g/b/spec.aspx?c=us&lang=en&prod=lpql800eus |
| QL-800: "Interface Types: USB"; no wireless, AirPrint or Bluetooth mentioned | https://www.brother-usa.com/p/thermal-printers-labelers/QL800 |
| QL-810W: Wi-Fi and USB; AirPrint and iPrint&Label; needs a wireless network | https://www.brother-usa.com/p/thermal-printers-labelers/QL810W |
| QL-820NWB: Wi-Fi, Ethernet, Bluetooth (iAP/MFi), USB; AirPrint and iPrint&Label on a wireless network; 62 mm | https://www.brother-usa.com/p/thermal-printers-labelers/QL820NWB |
| QL-820NWB iOS apps: iPrint&Label "via Wi-Fi", Mobile Transfer Express | https://support.brother.com/g/b/faqend.aspx?c=us&lang=en&prod=lpql820nwbeus&faqid=faqp00100210_000 |
| QL-820NWB Bluetooth pairing page; silent on which app prints | https://support.brother.com/g/b/faqend.aspx?c=us&lang=en&prod=lpql820nwbeus&faqid=faqp00100217_002 (copy 2026-11-04) |
| QL-1110NWB: interfaces, AirPrint, 4 inch | https://www.brother-usa.com/p/thermal-printers-labelers/QL1110NWB (copy 2026-12-12) |
| Brother AirPrint: over a network; photos and PDF pages; nothing on label sizes | https://support.brother.com/g/s/es/dev/en/print/airprint/index.html?navi=offall |
| DK-1209: 28.9 x 62 mm die-cut, 800 per roll, fits QL-800, QL-810W, QL-820NWB, QL-1110NWB | https://www.brother-usa.com/p/label-printer-rolls/DK1209 |
| b-PAC: Windows only | https://support.brother.com/g/s/es/dev/en/bpac/environment/index.html?c=eu_ot&lang=en&navi=offall&comple=on&redirect=on |
| Brother SDKs: Windows, Android, iOS apps; no web SDK | https://developerprogram.brother-usa.com/sdk-download |
| WebUSB: WebKit position "oppose" | https://github.com/WebKit/standards-positions/issues/68 (copy 2026-09-27) |
| Apple "About AirPrint" has no printer list | https://support.apple.com/en-us/102895 (published 2026-03-17) |
| Rollo Wireless X1040: AirPrint certified, devices, 203 dpi, widths | https://www.rollo.com/product/rollo-wireless-printer/ |
| Rollo USB X1038: USB only, needs a computer | https://www.rollo.com/product/rollo-printer/ |
| Rollo AirPrint: PDFs print, pictures do not; label size in print menu | https://support.rollo.com/support/solutions/articles/29000051198-airprint-with-rollo-what-works-and-what-does-not (modified 2026-10-23; copy 2026-12-06) |
| Wired Rollo does not print from phones | https://support.rollo.com/support/solutions/articles/29000015570-can-i-print-from-ipad-iphone-android- (modified 2023-09-11) |
| Rollo 4 x 6 stack labels, 500 per pack | https://www.rollo.com/product/stack-label/ |
| Socket Mobile S720: 1D and 2D, Basic Mode (HID), iPhone and iPad | https://www.socketmobile.com/products/s720 |
| Socket 700 series guide: Basic keyboard mode on iOS, works with Safari | https://www.socketmobile.com/readers-accessories/guides/socketscan-700-series |
| Avery 12200 strung tags, 3-1/4 x 1-15/16 in, 1,000, handwrite only | https://www.avery.com/products/tags/12200 |
| Uline H-863 tag gun; S-7105 fasteners; S-15578 label holders | https://www.uline.com/Product/Detail/H-863/Retail-Marking-Guns/Standard-Price-Tag-Gun , https://www.uline.com/Product/Detail/S-7105/Retail-Marking-Products/1-Price-Tag-Fasteners , https://www.uline.com/Product/Detail/S-15578/Plastic-Bins/Label-Holders-and-Inserts-for-Stackable-Bins-4-x-1-3-4 (copies 2026-10-09 and 2026-10-14) |

Unverified, and said so in the docs: whether AirPrint from an iPhone prints a 62 x 29 mm PDF page at actual size on a Brother QL; whether the QL-820NWB prints from iOS over Bluetooth and with which app; Apple's own AirPrint listing for any of these printers; whether the Socket S720 sends Enter by default. One Brother help page (help.brother-usa.com answer 131457, AirPrint on a mobile device) refused automated reading and may answer the first point.

## Remaining real-world verification

1. Open every screen listed above on the development site. Nothing here was seen in a browser. The riskiest are the guided flow (camera input, auto-advance, the sticky progress strip under the app header) and the print run page.
2. Run the hardware acceptance test in `docs/04` (parts A to F), then the 100-item trial there.
3. Part C of that test settles the one open hardware question before more than one wireless Brother is bought.
4. Check that links opened with `target="_blank"` (the label PDF, "Print its label") behave inside the installed Home Screen app on iOS.
5. Time a 500-label part on the live host (it took a few seconds here; the host has a time limit).
6. Supabase: migration 0230 has only run on local Postgres 16.
