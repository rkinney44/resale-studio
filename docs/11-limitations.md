# Remaining limitations

For Rob. One list, merged from every builder note, the integration pass and a read of the code on 2026-12-15.

**Read this first.** The app has never been deployed. It has run only on a local computer, with a local sign-in and local file storage standing in for Supabase. 291 automated tests pass and 85 screens load in a headless browser, but no real phone, printer, scanner, Supabase project, Vercel project, Whatnot account or AI key has ever been involved.

Priorities:

- **P1** blocks real use until resolved or verified.
- **P2** is important. Real use can start, with care.
- **P3** is minor.

Labels: **Tested**, **Built, not yet run**, **Not built**, as defined in the [README](../README.md).

## P1: blocks real use until resolved or verified

| # | Limitation | What it means for Kaitlyn | What would fix it |
|---|---|---|---|
| 1 | **Nothing is deployed.** No Supabase project, Vercel project or GitHub repository exists. | There is no app to open yet. | Follow [03 Deployment](03-deployment.md), steps 1 to 8. |
| 2 | **Migrations have never run on Supabase.** All 12 files and `storage.sql` ran only on local Postgres 16. Known soft spots: the `pg_trgm` indexes in `0110`, and Supabase's default grants to the anonymous role. | Setup could stop partway with an error. | Apply to the development project first. Run the checks in Deployment step 2. Fix before touching production. |
| 3 | **Supabase sign-in has never run** (sign in, session refresh, the first-owner rule, "not invited", adding people, password reset and change). Built, not yet run. | She may not be able to sign in, or add a helper, on day one. | First-run checklist items 2 and 9 to 11. |
| 4 | **Supabase file storage has never run** (saving, signed viewing links, deleting, the system check's storage test). Built, not yet run. | Photos and receipts may not save or display. | First-run checklist items 3 to 7. |
| 5 | **Large uploads through Supabase are unverified.** Files over 3 MB go from the browser straight to storage with a signed upload link. Verified locally only. The host refuses request bodies over about 4.5 MB, so there is no fallback for big files. | Phone photos or receipt scans over about 4 MB could fail to save. | First-run checklist item 4 with a real phone photo. If it fails, debug `src/lib/uploads.ts` against Supabase before any photo work starts. |
| 6 | **No real iPhone or iPad has been used.** Safari layout, Add to Home Screen, the service worker, camera scanning and camera photos are all Built, not yet run. | The device she will use all day is the least tested part. | First-run checklist item 13, then an hour of real use on each device with Rob available. |
| 7 | **No printer has been tried.** Label PDFs are Tested in software only. | Labels might print at the wrong size or not scan. A bad label run wastes stock and time. | The first print test in [04 Hardware and printing](04-hardware-and-printing.md), once per printer, before any batch. |
| 8 | **No handheld scanner has been tried.** | Scans might not submit, or bin labels might misread. | Same first print test, steps 6 to 8. |
| 9 | **The first person to sign in becomes the owner.** If the address is shared, or public sign-ups are left open in Supabase, before Kaitlyn signs in, someone else could become owner. | A stranger could own the studio's data. | Deployment step 1 item 6 (close sign-ups) and step 3 (create her sign-in, she signs in first). |
| 10 | **Backups are unproven and incomplete.** Supabase's backup page (cited in [09](09-backup-and-recovery.md)) does not promise backups on the Free plan. Restoring the app's data download has only been run on local Postgres. Restore inside the app is Not built. | A database loss could be permanent, or recovery could take days. | Choose a plan with backups (check current terms). Do the practice restore in [09](09-backup-and-recovery.md). Start the monthly download routine at once. |
| 11 | **Receipt files are in no export, and database backups do not include stored files.** Photos have the photo backup. Receipts and uploaded shipping labels have nothing. | Losing storage loses every receipt image. Her cost records would have no paper behind them. | Keep original receipts outside the app. Rob copies the bucket's `documents/` folder periodically. Proper fix: add receipts to the photo backup export. |

## P2: important

### Never run against the real service

| # | Limitation | What it means for Kaitlyn | What would fix it |
|---|---|---|---|
| 12 | **Most forms and buttons have not been pressed in a browser.** Only five flows were walked through (batch of 100, scan to shelve, large photo, record a sale, pack an order). Everything else is covered by server-level tests only. | A button could fail on screen even though its logic is tested. | A click-through of every screen on the development site, noting failures. |
| 13 | **Vercel scheduled jobs have never run.** | Daily and weekly reminders may not appear by themselves. They still appear when she opens Home (owner or partner with money access, at most hourly). Helper end dates are enforced by the database either way. | Set `CRON_SECRET`, deploy, check the cron log the next morning. |
| 14 | **A Whatnot listing file has never been uploaded to Whatnot.** Columns were checked against Whatnot's US template only. Row limits and price rules are undocumented. | The first show file could be rejected or come in wrong. | Upload a 2 or 3 row file first and check the result. |
| 15 | **A real Whatnot Financial report has never been imported.** Tests used files built from the documented columns. Fee signs, date format and how shipping is reported are unconfirmed. | Fees or shipping could import wrong on the first real file. | Import one real report on the development site and check several sales by hand. |
| 16 | **Whatnot API never called. Seller eligibility unknown.** Whatnot's older developer site says it is not accepting applicants. The current one does not. | The connection may not be available to her account. Files work without it. | Try the connection steps in [07](07-marketplaces-and-whatnot.md). |
| 17 | **AI help never called** (identify from photos, write a listing, read a receipt). No key was available. Real output shape, HEIC and PDF handling, speed and failures are untested. | AI features may not work when first switched on. Everything works by hand without them. | Set `ANTHROPIC_API_KEY` and `AI_MODEL` on development and try each feature. |
| 18 | **Supabase's legacy `anon` and `service_role` keys are what `.env.example` names.** Supabase's API keys page (https://supabase.com/docs/guides/api/api-keys, read 2026-12-15) says they are being deprecated in early 2027. The newer keys are untested with this app. | Sign-in and photos could stop working when Supabase retires the old keys. | Check key names when creating the projects. Test the newer keys on development well before the cutoff. |
| 19 | **Nothing measured on the live host.** Export and photo-backup downloads must finish inside the host's time limit. A 150 MB photo part, a 1,000 label PDF and a listing photo zip (built in memory) have not been timed there. Database speed was measured locally only (400,000 items: count 38 ms, lookup by item number 3.5 ms). | A big download could time out. | Try the largest real export after go-live. Lower the part size in `photoChunks` if needed. |
| 20 | **Restore steps for sign-ins and photos are written, not run.** `restore.sql` uses `session_replication_role`, which Supabase may not allow. Re-uploading photos has no tool. | Recovery after a loss would be slow and partly manual. | The practice run in [09](09-backup-and-recovery.md). A small script to re-upload photos by path. |

### Not built, or works differently than you might expect

| # | Limitation | What it means for Kaitlyn | What would fix it |
|---|---|---|---|
| 21 | **Nothing is sent to any marketplace.** Listing, changing a price, lowering a quantity, taking a listing down and marking shipped are all done by her on the marketplace. The app raises to-dos. | Double-selling is prevented only if she acts on "Take these down now" quickly. | An authorized integration per marketplace. None is built. |
| 22 | **Quantity listings: reminders only.** When one unit sells, the code raises an urgent "lower the quantity" or take-down to-do for other places (Tested in `tests/core.test.ts`). It was never seen in a browser, and a builder note and the integration summary describe this as not handled, so treat it as unconfirmed. Whatnot sales imports that match by product SKU pick the oldest unit, which may not be the one physically sent. | She must still update counts on other marketplaces herself. | Browser check of the flow. Then decide whether to trust it. |
| 23 | **Rolling back a sales import does not restore listings or remove take-down to-dos** those sales created. | After undoing a bad sales import, some listings stay marked for take-down. | Fix by hand, or make rollback call `core.cancelSale`. |
| 24 | **Uploads that still go through the server are limited to about 4 MB:** order shipping label files and every spreadsheet import (inventory, purchases, sales, bank, Whatnot). The bank file is sent twice (preview, then import). | A large label PDF or a long spreadsheet is refused. | Split the file. Proper fix: move these to the direct upload path. |
| 25 | **No email or push notifications.** Heads Up is in the app only. | She sees reminders only when she opens the app. | Build delivery (needs an email or push service). |
| 26 | **No printing straight from the browser.** PDF and CSV only. A USB Brother QL-800 cannot print from an iPhone or iPad at all. | Printing may need a computer, depending on the printer. | A wireless printer with AirPrint, or a printer SDK integration (not built). |
| 27 | **Whatnot payouts are not available from their API,** and no official payout file layout was found. | Payouts are typed by hand or imported from whatever file she has. | Nothing on the app side. |
| 28 | **Whatnot report rows for refunds, tips, shipping charges and carrier adjustments are skipped.** Seller shipping is read only from the earnings row. | Refunds from Whatnot must be recorded by hand. Shipping cost may be missed. | Check against a real file (item 15), then extend the import. |
| 29 | **Records are hard to correct.** A sale cannot be edited. Fees cannot be changed after recording except by Whatnot reconciliation. A refund cannot be undone. A purchase cannot be deleted. Order steps (packed, shipped, delivered) cannot be undone, and an order's buyer and ship-by date cannot be edited. | A typo in a sale price means undoing the sale (if not shipped or refunded) and recording it again. | Add edit screens with audit entries. |
| 30 | **Reconciliation never changes a sold price.** Differences from Whatnot's file are listed only. | She fixes price differences by hand. | A one-tap "use Whatnot's price". |
| 31 | **A hold is internal only.** It does not pause marketplace listings, and a held item can still be recorded as sold. | A held item can still sell elsewhere. | Take the listing down by hand when holding. |
| 32 | **Timestamps on many screens are formatted on the server** without the business time zone. On Vercel that is UTC. Reports, "today", item age and access expiry do use the business time zone (Tested). | An evening event can display with tomorrow's date or a time several hours ahead. Totals are right. | Pass the business time zone to the date formatters. |
| 33 | **The business time zone is set in two places** (`BUSINESS_TZ` for the app, a database setting for SQL) with no screen. `BUSINESS_TZ` is missing from `.env.example`. | None while she stays in Central time. | One source of truth and a Settings field. |
| 34 | **Lists are capped with no paging:** purchases 200, sales 300, expenses, payouts and owner entries 1,000, cost queue 5,000 items and 40 groups, bank matching 40 lines, listing queue 100 per tab, work queue 40 per kind. Exports contain everything. | With a large history, older rows are not shown on screen. Search or export instead. | Add paging. |
| 35 | **The listing queue loads every unlisted item at once.** Fine for a few thousand items. | The Listings screen may slow down as inventory grows. | Page it in the database. |
| 36 | **Sales tax is not tracked,** and donated or disposed items are a status change only (no write-off entry). | Her accountant needs those from elsewhere. | Review with the accountant ([08](08-financial-calculations.md)). |
| 37 | **A turned-off person's Supabase sign-in still exists.** They can sign in and see "not invited", nothing else. Changing a password does not sign out other devices. | A former helper cannot see data, but their sign-in is not deleted. | Delete the user in Supabase, or ban on turn-off. |
| 38 | **`.env.example` says `AUTH_SECRET` is development only.** The app also uses it to sign upload tickets on the live site, and falls back to the service role key when it is missing. | None directly. | Set `AUTH_SECRET` in Vercel (Deployment step 4). Update the comment. |
| 39 | **No error-reporting service and no migration tracking table.** | Problems are found by her noticing them. | Add an error tracker. Keep a written log of applied migrations. |
| 40 | **Preview deployment protection was not checked.** Previews require sign-in and use the development database. | None if development holds no real data. | Check current Vercel terms. Never put real data in development. |

### Add from a file (`/inbox`, migration `0930_inbox.sql`)

| # | Limitation | What it means for Kaitlyn | What would fix it |
|---|---|---|---|
| 67 | **Reading photos and PDFs with a real AI key: Built, not yet run.** The request shape, the "document" usage kind, the 100 page PDF cut and the handling of null fields, a multi-transaction answer, a failed answer and the spreadsheet guess are Tested against a stand-in server only (`tests/inbox.test.ts`). How well the real model reads her receipts, statements and reports is unknown. | Suggestions may be poor or missing at first. Every file still works by hand. | Set `ANTHROPIC_API_KEY` and `AI_MODEL` on development and add ten real files of each kind. |
| 68 | **iPhone share sheet: Not built, and not possible today.** Safari does not support the web share target for home screen apps, so files can't be sent to the app from Mail or Files. Not built for Android either. | She opens the app and taps Add files. | Nothing on the app side for iPhone. |
| 69 | **Old Excel (.xls) is not read.** Only the first sheet of an .xlsx is read (the screen says so). Excel dates are converted only when the cell is formatted as a date. | Save as .xlsx or CSV. | A spreadsheet library. |
| 70 | **Spreadsheets handed to the bank and Whatnot importers still travel through the server** (item 24): the inbox stores the file directly, but those two importers send the file in their own request, so files over about 4 MB are refused there. The inventory, purchases and sales importer uses the direct upload path. | Split very large bank or Whatnot files. | Move those two importers to the direct upload path. |
| 71 | **Photos larger than about 4.5 MB (or HEIC) are read through a smaller JPEG copy** made on the phone, or on the server for HEIC. PNG or WebP over 4.5 MB with no copy are not sent to the AI (the screen says to fill it in by hand). PDFs over 22 MB are not sent. | Very large files are typed in by hand. | Server-side resizing for PNG and WebP. |
| 72 | **A sale is matched to an item only by item number or exact title.** Order numbers are used to spot a sale already recorded, not to find the item. | Many sales from a report go to Needs Review. Use the Whatnot report import for Whatnot sales instead. | Fuzzy matching with a review step. |
| 73 | **The accountant role can look at files here but can't add or save them**, the same as every other money screen (only owner or partner with money access can change money records). | | |
| 74 | **No Heads Up or work session to-do for files waiting in Needs a look.** The count shows on the tab only. | She checks the screen herself. | Add a to-do kind. |
| 75 | **Real use on an iPhone, and through Supabase storage, is Built, not yet run.** The browser flow (`e2e/inbox-flow.mjs`) ran on a simulated iPhone screen against local storage. Loading a stored spreadsheet into an import preview fetches its signed storage link from the browser, which has not been tried against Supabase. | | First-run checklist on development. |

### Barcode lookup online (`src/server/barcode-lookup.ts`, migration `0940_barcode_lookup.sql`)

| # | Limitation | What it means for Kaitlyn | What would fix it |
|---|---|---|---|
| 76 | **A real "found" answer from UPCitemdb has never been read: Built, not yet run.** On 2026-12-15 the build machine did reach the free address once: a made-up barcode came back as not found (cached as a miss) with real rate limit headers. A second try got a real 429 (`EXCEED_LIMIT`, `Retry-After` in fractional seconds, `X-RateLimit-Reset` as a time stamp), and the app handled that shape (now a test). The mapping of a real product (title, brand, category, pictures, offers) is Tested only against answers written from the documented fields. | Prefills may be thinner or odder than expected at first. The form always works by hand. | Scan five real store barcodes (a shoe box, a cosmetic, a book, a kids' toy, a clothing tag) on the development site and check what fills in. |
| 77 | **The free plan's 100 lookups a day are counted per internet address, not per studio.** The live site runs on Vercel, whose outgoing addresses are shared with other sites. On the build machine the shared address had already used all 100 for the day within a minute. | She may often see "Online lookup is used up for today", even on a quiet day. | If it shows up often, buy a UPCitemdb plan and set `UPCITEMDB_KEY` (the paid address and key headers are built and Tested with a stand-in, never with a real key). |
| 78 | **Clothing and resale pieces are often missing from barcode databases.** Store barcodes on apparel are frequently per size and color, or private to the store; vintage, handmade and thrifted items usually have none. | Expect "Not found online" for much of her stock. Each barcode only needs filling in once. | Nothing in the app. Another provider could be added behind the same interface. |
| 79 | **The original retail price is only filled from an offer's `list_price`.** The documented UPCitemdb fields have no MSRP field, and `list_price` inside `offers` was not confirmed against a real answer. Marketplace low and high prices are shown as a hint, never used as retail. | Retail price will usually be left for her. | Check a real answer (item 76) and adjust the mapping if a better labeled field exists. |
| 80 | **"Not found" is remembered for 30 days; found barcodes are kept for good.** A product added to the database later is not seen until then. Failures (timeout, 429, odd answer) are not remembered, so the next scan tries again. | Rarely, a barcode stays "not found" for up to a month. | Delete its row in `barcode_lookups` to recheck sooner. |
| 81 | **The picture from the web is loaded by her browser straight from the database's image address** (with no referrer). It is never stored or added to her photos. | If that address is down, the picture is just missing. | None needed. |

## P3: minor

| # | Limitation | What it means for Kaitlyn | What would fix it |
|---|---|---|---|
| 41 | Removing an unmatched receipt deletes its record but not the stored file. A failed photo save can leave a file with no record. Deleting a photo does remove its file and its small AI copy. | Nothing visible. A little wasted storage. | Call `deleteFile` in those paths. A periodic cleanup. |
| 42 | HEIC photos are stored untouched but most non-Apple browsers cannot display them. | A photo may not show on a Windows computer. | Convert a display copy on upload. |
| 43 | Receipt PDF preview inside the page was fixed for the app's own pages (`X-Frame-Options: SAMEORIGIN`) but is unverified when files come from Supabase. | The preview pane may be blank. "Open the receipt full size" still works. | Check on the live site. |
| 44 | Wrong-scan sound and vibration are untested. iOS Safari does not support vibration. | On an iPhone the red banner may be the only wrong-item signal. | Test on device. |
| 45 | The live show screen keeps unsent taps and retries only while the page stays open. It is not an offline mode. Photo links on it last 8 hours. | Do not close the show page mid-show. Reload if a show runs past 8 hours. | A real offline queue. |
| 46 | No "label printed" tracking. "Labels for new items" offers recent items and purchases. Its "today" shortcut means the last 24 hours. | She chooses what to print by time or purchase, not "not printed yet". | Add a printed flag. |
| 47 | When two people create batches at the same instant, item numbers can interleave. For batches over 150 the label link is a range and may include the other person's items. The screen says so. | Check the range before printing a very large batch made while someone else was adding. | Track items by batch. |
| 48 | Hand-claiming an item number during an import has a small race that can make the next automatic insert fail once. It cannot create a duplicate. | A rare "try again". | Retry in code. |
| 49 | Maximum 1,000 labels per PDF. Label text drops characters outside the standard Western set. | Print big runs in groups. | |
| 50 | Capacity totals double count if limits are set on both a shelf and its bins. Space used looks one level down only. | Set limits on bins only. | |
| 51 | The picking list sorts bin codes as text. `A-10` would sort before `A-2`. The app's own codes are zero padded and sort correctly. | Keep the padded pattern. | Natural sort. |
| 52 | An in-progress bin count lives in that browser tab. | Finish a count on the device where it started. | |
| 53 | Role gaps: a fulfillment assistant cannot mark items missing. A photographer cannot accept AI brand, type or size suggestions that need a new product. | They tell the owner instead. | Narrow extra permissions. |
| 54 | Photo list choice on the photo screen is per visit. Items without a product default to the clothing list. | Pick the list again next visit, or set the product's photo style. | Save the choice. |
| 55 | AI search keywords are shown but not saved to the item. AI listing drafts carry no confidence level. | | |
| 56 | Bank matching: needs a header row, no splitting one line across records, a line can be matched to a record another line already uses, amounts are not checked when she picks a purchase by hand. | Match with care. | |
| 57 | Purchases: "by weight" cost splitting is not offered. Receipt line items are kept as notes and do not create items. A purchase's open or closed status is not advanced. Identical re-uploads of a receipt each leave a trace row. | | |
| 58 | Pricing rules can be added, turned off or removed, not edited. "Use this price" saves from the last saved version of a draft, so save first. Listing drafts cannot override brand, size or condition per listing. | Fix details on the item. | |
| 59 | "Marketplaces still owe me" is all time and an estimate. Before I Buy margins are before fees and shipping. Home's "no photos" count and the photo to-do count can differ slightly. | Treat them as guides. | |
| 60 | The change history shows "A team member" for names the viewer may not see. The system check's Whatnot and background job lines only say a value exists. | | |
| 61 | Minutes per kind of to-do have defaults and no editor screen. A price-suggestion to-do marked done in a session stays open on Move It Along until approved or declined. | | |
| 62 | The Whatnot page is not in the More menu. It is reached from a show, Live Shows or Import & Export. The Whatnot API client has no throttling or retry for Whatnot's rate limit. Only the US listing template was read. Photos are never put in the Whatnot file. | Add photos on Whatnot. | |
| 63 | A turned-off person can still read their own team row. Notices are readable by every active team member (they carry counts only, never dollar amounts). | | |
| 64 | The Android install wording in Settings was not checked on a device. The app is light mode only. | | |
| 65 | The browser test scripts in `e2e/` hard-code record ids from one seed run and a local port. | Rob must edit them to rerun. | Read ids from the seed output. |
| 66 | The local git repository holds only the starter commit. The app's files are uncommitted. | None. | Commit before pushing (Deployment step 5). |

## Things that were fixed during integration

Listed so nobody chases an old note. Each was checked in the code on 2026-12-15.

| Old note | Now |
|---|---|
| End dates only took effect at the daily job | The database ends access when the end date passes (migration `0910`). Tested. |
| "Today" and week boundaries used the server clock | Reports, item age and expiry use the business time zone. Tested. Display timestamps are still server time (item 32). |
| Removing a photo left the file behind | The file and its AI copy are deleted (`src/app/(app)/photo/actions.ts`). |
| Undo sold in a live show did not restore other listings | It uses `core.cancelSale`, which restores the item, order and listings. Tested. |
| Security checks ran once per row | Once per query (migration `0900`). |
| `/api/health` was not reachable signed out | Public, returns only `{"ok":true}` (`src/proxy.ts`). |
| Receipt PDF blocked by `X-Frame-Options: DENY` | Now `SAMEORIGIN` (`next.config.ts`). |
| Service worker not registered. Daily job did not turn off expired helpers. `.gitignore` hid `.env.example`. Import & Export and Settings hidden from some roles. | All wired (`src/app/layout.tsx`, `src/app/api/cron/daily/route.ts`, `.gitignore`, `src/lib/nav.ts`). |
| A floor account adding items to a purchase did not update its received count | `app.sync_lot_received` exists (migration `0170`). Whether every screen calls it was not checked. |
