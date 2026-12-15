# Testing

For Rob. What was tested, how, and what still needs a real account or device.

## Summary (2026-12-15)

| Check | Result |
|---|---|
| Automated tests (`npm test`) | 291 tests in 17 files, all passing, run 2026-12-15 against local Postgres 16 with every migration applied |
| Typecheck (`npm run typecheck`) | Clean |
| Production build (`npm run build`) | Succeeds, 95 routes |
| Browser crawl (`node e2e/crawl.mjs`) | 111 addresses (74 fixed, 37 with seeded data) load with no crash, console error or sideways overflow at iPhone 14, iPad landscape and 1280 px desktop sizes, in headless Chromium against a production build on a seeded local database (wave 2 integration, 2026-12-15) |
| Browser walkthroughs (`e2e/flow1.mjs`, `flow2.mjs`, `flow3.mjs`) | All steps passed (wave 2 integration). Listed below. |
| Real iPhone or iPad, Safari, camera, printers, scanners | Not run |
| Supabase sign-in, Supabase storage, Vercel, Whatnot API, AI | Not run |

Labels used below: **Tested** (an automated test or a browser walkthrough ran here), **Built, not yet run** (code exists, never run against the real service or device), **Not built**.

## How the automated tests work

- Test runner: Vitest. Files: `tests/*.test.ts`. Helper: `tests/helpers.ts`.
- **Real database, no mocks.** Each test file calls `testDb("<name>")` once. That runs `scripts/localdb.sh`, which creates a fresh Postgres 16 database named `rs_test_<name>` and applies every file in `supabase/migrations/`.
- **Real security rules.** Queries run as real team members through `asUser(userId, ...)`, which sets the database role to `authenticated` with that user's id, the same way the app does. So row level security is what is being tested, not app-side checks.
- Test files run one at a time (`fileParallelism: false`).
- What is replaced in a few screen and route tests: the sign-in lookup (`@/lib/auth`, because a test has no cookie) and `revalidatePath`. The database is never replaced.
- Local stand-ins: sign-in is local mode, files go to a temporary folder. `supabase/storage.sql` is not applied, because local Postgres has no `storage` schema.

Run them:

```bash
npm test                              # everything
npx vitest run tests/core.test.ts     # one file
```

Needs PostgreSQL 16 programs at `/usr/lib/postgresql/16/bin` and `psql`.

| Test file | Tests | Area |
|---|---|---|
| `core.test.ts` | 19 | Money math, items, costs, sales, refunds, imports, access, time zone, helper expiry, quantity listings |
| `inventory.test.ts` | 29 | Intake, search, item detail, scan to shelve, Get Organized, roles, products |
| `labels.test.ts` | 19 | Label PDFs, barcodes decoded back, CSV, label routes |
| `locations.test.ts` | 14 | Shelves and bins, counting, photos, AI suggestion rules |
| `purchases.test.ts` | 19 | Purchases, receipts, cost splitting, cost queue |
| `accounting.test.ts` | 20 | Bank import, expenses, payouts, reports, exports, change history |
| `totals.test.ts` | 1 | Financial totals from a controlled dataset |
| `orders.test.ts` | 15 | Pick, pack, ship, take-downs, holds, cancel, labels |
| `listings.test.ts` | 24 | Where I Sell, listing queue, drafts, approval, price ideas |
| `whatnot.test.ts` | 21 | Whatnot listing file, sales and payout imports, API request builders |
| `live.test.ts` | 18 | Show planning, selling, undo, reconciliation |
| `dashboard.test.ts` | 21 | Home figures, work queue and sessions |
| `aging.test.ts` | 15 | Move It Along, approval rules, what-if math |
| `planning.test.ts` | 21 | Before I Buy, notices, scheduled job security |
| `imports.test.ts` | 17 | Spreadsheet imports and rollback |
| `exports.test.ts` | 8 | Exports, complete download, restore |
| `team.test.ts` | 10 | Team, access, settings, system check |

## Browser checks

All in headless Chromium (Playwright) with device emulation. Not a real phone.

**Crawl.** `node e2e/crawl.mjs <base url> <mobile | ipad | desktop> <paths file>` signs in and opens every address in `e2e/static-paths.txt` (every page of the last build with no `[id]` in it, written by `node e2e/gen-static-paths.mjs`) and `e2e/dynamic-paths.txt` (pages with seeded ids, written as `{name}` and filled from `e2e/.seed.json`). It fails a page on a non-200 status, crash text, a browser console error, or more than 4 px of sideways overflow. It proves each screen loads. It does not press buttons.

**Walkthroughs in the real screens** (`e2e/flow1.mjs`, `flow2.mjs`, `flow3.mjs`; each prints PASS or FAIL per step):

| Script | What it does |
|---|---|
| flow1 | Guided floor flow on Add Item: new number, skip photo, a recent product, "The label is on it", scan a bin, done. A batch of 100. Its labels through a tracked print run: open the file, PDF is 100 pages of 62.0 x 29.0 mm, "They printed fine" marks them printed. |
| flow2 | Scan, Put away; a 3 MB photo; record a sale; a second sale refused; pack an order (wrong item refused, right item enables Packed). |
| flow3 | First run on an empty studio lands on /welcome; an inventory assistant lands on Get Organized and can't open Money; a hold blocks a sale and "Sell it anyway" with a reason works and is in the change history; a fee correction with a reason is in the change history; a full refund with the item returned, then the inspection puts it back in stock; a write-off; a quantity to-do on Listings to Update; a receipt added offline waits in the shell's status chip and uploads when back online; a full backup with part 1 downloaded and opened as a zip. |

Codes are typed into the scan box by the script. No camera, scanner or printer is involved.

To rerun: build (`rm -rf .next && npx next build`), run `e2e/reseed.sh` (a fresh seeded `resale_dev` with an owner and an inventory assistant, and an empty `resale_empty`), start `PORT=3111 npx next start` and, for flow3's first step, `DATABASE_URL=postgres://postgres@127.0.0.1:54329/resale_empty LOCAL_STORAGE_DIR=/tmp/resale-storage-empty PORT=3112 npx next start`. Then `node e2e/flow1.mjs`, `node e2e/flow2.mjs` (needs a large photo at `/tmp/big.jpg`), `E2E_EMPTY_BASE=http://localhost:3112 node e2e/flow3.mjs`, and `node e2e/w2-shots.mjs` for phone screenshots in /tmp/shots. The seed is not repeatable on the same database; reseed before each full run. `e2e/mobile-scan.mjs` and `e2e/mobile-queue.mjs` run the client code in their own small harness (see their headers), not against the app server.

**Not verified in a browser:** every other form and button beyond those five flows. They are covered by the server-level tests only.

## Acceptance criteria (spec section 25)

| # | Criterion | How verified | Status |
|---|---|---|---|
| 1 | Create 100 individual inventory records from one batch purchase | `core.test.ts` "creates 100 individual records from one batch purchase with 100 distinct IDs". `inventory.test.ts` "creates a batch of 100 from one size x color grid, each with its own number". Browser walkthrough 1. | Tested |
| 2 | Generate 100 distinct printable inventory labels | `labels.test.ts` "makes a 100 page PDF on Brother DK-1209 paper with 100 different scannable barcodes" and "decodes a generated Code 128 back to the item number". Browser walkthrough 1 (100 page PDF, 62.0 x 29.0 mm). | Tested for the PDF. Printing them on a real printer: Built, not yet run. |
| 3 | Scan an item and assign it to a storage location | `core.test.ts` "scans an item into a bin and keeps movement history". `inventory.test.ts` "scans an item, then a bin, and records the move". Browser walkthrough 2 with typed codes. | Tested with typed codes. Camera and handheld scanner: Built, not yet run. |
| 4 | Capture and save individual item photographs | `locations.test.ts` "saves originals byte for byte, in order, against the scanned item". Browser walkthrough 3 (file chosen from disk, local storage). | Saving is Tested. Taking the photo with a phone camera, and saving to Supabase storage: Built, not yet run. |
| 5 | Search inventory by brand, size, color, product and SKU | `inventory.test.ts` "finds items by brand", "finds items by size, exactly", "finds items by color", "finds items by product name and model", "finds an item by its number, with or without the prefix", "finds items by product number and barcode, and combines words". Crawl loaded two search result pages. | Tested |
| 6 | Locate a sold item without searching physical inventory manually | `inventory.test.ts` "locates a sold item's shelf without searching". `orders.test.ts` "orders the picking list by shelf/bin and lists items with no shelf separately". | Tested (server). Not clicked through in a browser. |
| 7 | Import a historical receipt | `purchases.test.ts` group "acceptance: importing a historical receipt" (5 tests) and "uploads a receipt through the form action, refuses the same file again, and only creates a purchase after she confirms". | Tested with details entered by hand (server and form action). Uploading a receipt in a browser, and AI reading of receipts: Built, not yet run. |
| 8 | Correctly allocate acquisition costs | `core.test.ts` "allocates exactly" and "allocates landed cost exactly and keeps unknown separate from zero". `purchases.test.ts` group "acceptance: allocating costs" (5 tests). | Tested |
| 9 | Record a sale and calculate actual item profit | `core.test.ts` "records a sale and calculates actual item profit". `accounting.test.ts` "records a sale and a refund through the form actions and shows the breakdown from v_sale_profit". Browser walkthrough 4. | Tested |
| 10 | Prevent duplicate inventory IDs | `core.test.ts` "prevents duplicate inventory IDs and never reuses one". `imports.test.ts` "honors item numbers: attaches reserved labels, claims unused numbers, never duplicates or reuses". | Tested |
| 11 | Detect duplicate transaction imports | `core.test.ts` "detects duplicate transaction imports". `accounting.test.ts` "acceptance: importing the same file twice imports zero the second time". `imports.test.ts` "is idempotent: the same file again adds no sales". `whatnot.test.ts` "is idempotent: importing the same file again creates nothing". | Tested |
| 12 | Correctly process refunds and returns | `core.test.ts` "processes a full refund with return and restock, then allows resale" and "handles a partial refund where the buyer keeps the item". `accounting.test.ts` sale and refund form actions. | Tested (server). Refund form not clicked through in a browser. |
| 13 | Prevent unauthorized access | `core.test.ts` "blocks unauthorized access" (stranger, turned-off user, assistant, accountant, fulfillment, anonymous role). `team.test.ts` "a deactivated user is denied everything, immediately, and can be turned back on". `inventory.test.ts` "refuse people who aren't on the team, and anyone not signed in". `labels.test.ts` "refuses people who aren't signed in". `accounting.test.ts` "acceptance: the download route serves the accountant and refuses floor staff and signed-out visitors". | Database rules and routes Tested locally. The real Supabase sign-in, the same rules on a Supabase database, and the private bucket: Built, not yet run. |
| 14 | Distinguish missing costs from zero costs | `core.test.ts` "leaves profit empty, not wrong, when cost is unknown". `purchases.test.ts` "an 'I don't know what I paid' purchase leaves its items unknown". `imports.test.ts` "rejects a zero cost unless 'zero means free' is ticked...". `accounting.test.ts` "sales export matches the report and leaves unknown cost blank, not zero". `dashboard.test.ts` "has honest empty numbers: unknown, not zero dollars". | Tested |
| 15 | Generate Whatnot CSV exports based on current official specifications | `whatnot.test.ts` "ships with the column names of Whatnot's own template", "exports 3 one-of-a-kind items as one row each with the item number as SKU", "exports a 4-variant product as one quantity row per size", "never invents a price". The header and value lists were compared with Whatnot's US template file on 2026-12-15 (one-off check by the builder). | File format Tested against the template. **A file has never been uploaded to Whatnot**, so acceptance by Whatnot is Built, not yet run. |
| 16 | Produce accurate financial totals from controlled test datasets | `totals.test.ts` "produces accurate totals from a controlled dataset". `accounting.test.ts` "profit by where sold, supplier, brand, category and live show each add up to reports.summary". `dashboard.test.ts` "weekly trend agrees with the one definition of profit in reports.summary". | Tested |

The spec also asks for testing "on actual mobile and desktop browser configurations". What was done is headless Chromium emulating iPhone 14, iPad landscape and a 1280 px desktop. No real device and no Safari. That part is not met yet.

## What needs credentials to verify

| Thing | Needs | First check |
|---|---|---|
| Supabase sign-in, first-owner rule on Supabase | A Supabase project | [03 Deployment](03-deployment.md), checklist 2 |
| All 12 migrations and `storage.sql` on Supabase | A Supabase project | Deployment step 2 |
| Supabase storage: upload, signed viewing links, delete | Project and service role key | Checklist 3 to 7 |
| Large uploads through a signed upload link | Same | Checklist 4 |
| Adding people, password reset and change in Supabase mode | Service role key | Checklist 9 to 11 |
| Scheduled jobs called by Vercel | Vercel project, `CRON_SECRET` | Checklist 12 |
| Request size and time limits on the live host (exports, photo backup parts, label PDFs of 1,000) | Vercel project | Try the largest real export |
| Restore of the data download on Supabase | A scratch Supabase project | [09 Backup and recovery](09-backup-and-recovery.md), practice run |
| Whatnot API | A Whatnot token | "Test connection" on the Whatnot page |
| Whatnot accepting the listing file | A Whatnot seller account | Upload a 2 or 3 row file |
| A real Whatnot Financial report | A real report file | Import one and check a few sales by hand |
| AI help: identify from photos, write a listing, read a receipt | `ANTHROPIC_API_KEY` and `AI_MODEL` | Try each once and check the suggestions are labeled and need approval |
| Supabase's newer publishable and secret keys | A project using them | Not tried |

## What needs physical hardware to verify

| Thing | Needs |
|---|---|
| Layout, tap targets and scrolling in real Safari | iPhone and iPad |
| Install to Home Screen, service worker, offline message | iPhone and iPad |
| Camera scanning of printed labels | iPhone or iPad, printed labels |
| Camera capture for photos (rear camera opening, HEIC files, upload time) | iPhone |
| Wrong-scan sound and vibration on the packing screen | iPhone. iOS Safari does not support vibration, so the red banner may be the only signal. |
| Label printing at true size, darkness, scannability | Each printer with its label stock. See [04 Hardware and printing](04-hardware-and-printing.md), first print test. |
| 4 x 6 shipping label printing from an uploaded file | Rollo or similar |
| Bluetooth and USB scanners (Enter suffix, the `:` in bin labels) | The scanner |
| P-touch Editor merge from the label CSV | A computer with P-touch Editor |
| The live show screen on an iPad through a real show | iPad |

Until each row here has been run once, describe that capability as built, not as working.
