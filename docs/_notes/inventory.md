# Inventory, products, intake, scanning, Get Organized: module notes

## Verification status in one line

Server logic is tested against a real Postgres database (29 tests, all passing). **None of the pages or server actions were run in a browser or under Next.js**: the build rules forbid `next dev` / `next build`, so the UI is verified only by `tsc` and `eslint` (both clean for this module's files). Treat every screen as "compiles, not yet clicked through".

## Routes built

| Route | What it does |
| --- | --- |
| `/inventory` | One search box plus filter chips (status groups, No photos, No shelf, Cost unknown for financial viewers only, shelf/bin picker). Photo grid, 48 per page, "Show more" keyset paging on item number. Typing an item number always surfaces that exact item. |
| `/inventory/[code]` | Item detail by item number (`ITM-000123`, `itm123` and `123` all resolve; non-canonical forms redirect). Location shown first and large (amber "Sold. Go get it from:" block for sold items, with order state). Move (scan, type or pick). Photos with upload. Product link, or "Match it to a product" for quick-name items. Edit condition, flaws, measurements, notes. Status changes. Cost block and sales/returns for financial viewers only. Listings. Movement history. Print label link to `/labels?items=<code>`. A reserved label redirects to `/recovery?label=<code>`. |
| `/products` | List, search, In use / Hidden toggle, counts per product, offset paging (40 per page). |
| `/products/new` | Create a product (accepts `?upc=`). |
| `/products/[id]` | Edit all product fields including photo style, hide or bring back, manage sizes/colors (size, color, pattern, material, style), item counts by status per size/color with links into `/inventory`. |
| `/add` | Two tabs: "One item" and "A batch of the same thing". Handles `?upc=`, `?product=`, `?mode=batch`. |
| `/scan` | Universal scanner with "Look up" and "Put away" modes. |
| `/recovery` | "Get Organized": steps 1 and 2 link to `/locations` and `/labels`, step 3 is the fast loop, then the progress dashboard. Accepts `?label=<code>`. |

## Files

- `src/server/inventory.ts`: all query and mutation logic, functions taking `(tx, ...)`.
- `src/app/(app)/inventory/shared.ts`: plain constants (conditions, status labels and groups, allowed manual status changes, photo styles). Imported by both the server file and client components.
- `src/app/(app)/inventory/ui.tsx`: shared client pieces (`Chips`, `BinPicker`, `PhotoInput`, `ProductChooser`, `VariantPicker`, `uploadPhotosFor`).
- `src/app/(app)/inventory/actions.ts`, `products/actions.ts`, `add/actions.ts`, `recovery/actions.ts`: server actions. `/scan` uses the inventory actions.
- `supabase/migrations/0110_inventory.sql`: applied to `resale_dev`.
- `tests/inventory.test.ts`.

## Server functions (`src/server/inventory.ts`)

Search and read: `searchItems`, `getItemDetail`, `normalizeItemCode`, `listLocations`, `listPurchases`, `listProducts`, `getProduct`, `searchProducts`, `getProductPick`, `findProductByUpc`, `intakeSuggestions`, `scanLookup`, `recoveryCheckLabel`, `recoveryProgress`.

Write: `intakeSingle`, `intakeBatch` (wraps `core.createBatch`), `moveToBin` (wraps `core.moveItems`), `resolveBin`, `updateItemDetails`, `changeItemStatus`, `saveItemCost` (wraps `core.setItemCost`), `addPhoto`, `linkItemToProduct`, `createProduct`, `updateProduct`, `setProductArchived`, `findOrCreateVariant`, `updateVariant`, `deleteVariant`, `recoverySave`, `composeQuickName`, `cleanMeasurements`.

Permission helpers: `requireInventoryWrite`, `requireFloorWrite`. These exist only to give a readable message. Row level security remains the real gate; the tests prove the database refuses on its own.

## Migration `0110_inventory.sql`

- `create extension if not exists pg_trgm`.
- New column `items.quick_attrs jsonb not null default '{}'`: the brand / category / size tapped in Get Organized before a product exists. The readable version also goes into `items.quick_name`.
- Indexes: trigram on product text (brand, name, model, category), trigram on `items.quick_name`, trigram on variant color/pattern/material/style, `lower(variants.size)`, `lower(variants.color)`, `lower(products.brand)`, `lower(items.quick_attrs->>'size')`, `items(status, item_seq desc)`, `items(location_id, item_seq desc)`, partial `items(item_seq desc) where location_id is null`, `items(product_id, variant_id, status)`, partial `listings(item_id) where status = 'active'`.
- Two `security definer` functions, execute granted to `authenticated` only:
  - `app.inv_search_ids(jsonb)` returns one page of matching item ids.
  - `app.inv_progress()` returns the Get Organized counts.

### Why search is a database function (shared issue, please read)

The policies in `0002_security.sql` call `app.is_active()` once per row scanned, and Postgres will not use an index for a non-leakproof operator (`ilike`, `lower()`) underneath a row level security policy. Measured on a throwaway database with 404,000 items, 8,000 products and 96,000 size/color rows, running as a normal signed-in user:

- First version (plain queries under the policies): 0.7 to 10.7 seconds per search; `select count(*) from items` alone took 2.1 seconds.
- Current version (the two functions): 3 to 71 ms per search across 24 query shapes; progress counts 318 ms.

Both functions check `app.is_active()` once and raise 42501 otherwise. They return only item ids and counts that every active team member may already read; the page then reads the rows under the normal policies. The cost-unknown filter and the two money counts are answered only when `app.can_fin()` is true, and that is tested.

**This affects every module, not just this one.** Any page that counts or scans a large share of `items`, `photos`, `sales` and so on as a signed-in user pays roughly 5 microseconds per row. The usual fix is to write the policies as `using ((select app.is_active()))` so the check runs once per statement. I did not change the shared policies; that is a decision for whoever owns `0002`.

## How search matches

Every word typed must match something. A word matches an item when it is: the item number (`ITM-000123`, `itm123` or bare `123`), a product number (`PRD-000012`), a purchase number (`LOT-000003`), an exact barcode (8 or 12 to 14 digits), part of the brand / product name / model / category, an exact size, part of the color / pattern / material / style, or part of the quick name. Words of one or two characters match exactly only (size, color, brand or model), so "L" does not return XL and "m" does not match every name containing an m.

## What was tested, and how

`npx vitest run tests/inventory.test.ts` against a fresh Postgres with all migrations applied, as real users under row level security. Last run: `Test Files 1 passed (1)`, `Tests 29 passed (29)`.

Covered: single intake with new product, size/color reuse, bin; readable validation errors and no partial saves; batch of 100 from a size x color grid with 100 distinct numbers, one product, 8 size/color records, all moved to a bin in one call; merged duplicate rows, empty / oversized / fractional batches refused; search by brand, size (exact), color, product name, model, item number in three spellings, product number, barcode, multi-word; keyset paging over 103 results with no duplicates; filters for bin, no shelf, no photos, cost unknown; a sold item's shelf found through the sold filter and on the detail record, with the order state and no money for the assistant; editing details; status changes with audit entries, delist task creation without duplicates, delete still refused; cost set only by the owner and unknown kept apart from zero; scan-to-shelve item then bin, movement recorded; reserved label activation (status, received date, quick info, bin, movement reason), refusing a reused or never-printed label, generating a new number with nothing typed; linking a quick-name item to a product; progress counts with money counts withheld from non-financial users; inventory assistant doing single intake, batch intake, purchase selection from the money-free list and recovery with no access to costs; accountant refused on every write both by the friendly check and by the database; the two new functions refusing inactive users, strangers and the anon role, ignoring the cost filter for non-financial callers, and treating hostile input as plain text; product list / edit / hide, size and color rename and removal rules; barcode lookup and suggestions.

Also run: `npx tsc --noEmit` (no errors in this module's files) and `eslint` on this module's files (clean). `tests/core.test.ts` still passes with the new migration applied.

The 404,000-item timing check was a one-off script against a scratch database, since deleted. It is not part of the test suite.

## Not verified

- **Every page and every server action at runtime.** Nothing was loaded in a browser. Layout at 390 px, tap targets, focus order, the camera scanner, the tab switch on `/add`, and all client state machines (put-away mode, the recovery loop, batch result screen) are unexercised.
- **Photo upload end to end.** `addPhoto` (the database row) is tested. The `uploadItemPhotos` action (file type and size checks, `putFile` to `photos/<item_code>/<uuid>.<ext>`) has not been run. Needs a real phone to confirm `capture="environment"` opens the rear camera.
- **Camera and hardware scanners.** `<Scanner>` is shared code; nothing here was tried with a camera, a Bluetooth scanner or a USB scanner.
- **Links into other modules.** I confirmed `/labels` reads `items`, `from` and `to`, and `/locations` reads `new`. I did not confirm `/orders/<id>`, `/listings/<id>`, `/purchases/<id>` or `/purchases` exist with those shapes.
- **pg_trgm on Supabase.** Confirmed available on the local Postgres 16 only. On Supabase the extension may already live in the `extensions` schema; the migration relies on that schema being on the search path for `gin_trgm_ops`, which is the Supabase default but was not tested there.

## Known limitations

- `/labels?batch=` is not used. Batch label links use `/labels?from=..&to=..`. If another person adds items at the same instant the numbers can interleave: for batches of 150 or fewer the link switches to `/labels?items=<list>`; above that it stays a range, may include someone else's items, and the result screen says so.
- A photo is uploaded one file per request after the item is saved, so a failed upload leaves a saved item with a warning rather than losing the item. Limit 20 MB per photo, 12 per request. HEIC files are stored untouched but most non-Apple browsers cannot display them.
- Storing a photo and inserting its row are two steps. If the insert fails after the file is written, the file is left behind with no row.
- When a floor account ties an item to a purchase, the purchase's received count is not updated (they cannot write to purchases; the statement updates zero rows). It is corrected the next time an owner or partner adds to that purchase.
- No result counts on `/inventory` ("showing 48 of N"). Counting every match on a large table was left out on purpose.
- Marking an item missing, donated or disposed creates an urgent "take it down" to-do for each live listing but does not change the listing itself, because floor accounts cannot edit listings.
- A sold or shipped item cannot have its status changed by hand; that has to happen through its order or a return.
- Sizes and colors can only be removed by the owner or a partner, and only when no item uses them.
- Dates and times on the item page are formatted on the server, so they appear in the server's time zone (UTC on Vercel), not the phone's.
- Products list uses offset paging and reads under the normal policies with no index for "contains" matching. Fine for thousands of products (39 ms at 8,000); it would slow down at hundreds of thousands.
- Brand, category and size tapped in Get Organized are free text until the item is matched to a product.
- No AI identification is wired into these screens.
- "Default acquisition cost" from spec section 4 is intentionally not on products; cost lives on items.

## Shared code observations (nothing shared was edited)

- Row level security cost, described above.
- A postgres.js query fragment is thenable. Returning one from an `async` function executes it as a standalone query. Worth knowing for anyone composing `where` clauses in helpers; wrap it in an object.
- `core.moveItems` silently updates zero rows for a role with no write access. `moveToBin` adds an explicit role check so the person gets a message.
