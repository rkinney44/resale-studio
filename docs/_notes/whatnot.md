# Whatnot integration and Live Sale mode: build notes

Written 2026-12-15. Everything under "Research" was read from official Whatnot sources on that date.

## 1. Research findings

### 1.1 Seller API: what exists now

Sources (all fetched 2026-12-15):

| Source | URL |
| --- | --- |
| Developer site home | https://developers.whatnot.com/ |
| Introduction | https://developers.whatnot.com/getting-started/introduction |
| Authentication | https://developers.whatnot.com/getting-started/authentication |
| Rate limits | https://developers.whatnot.com/getting-started/rate-limits |
| Webhooks | https://developers.whatnot.com/getting-started/webhooks |
| Errors | https://developers.whatnot.com/errors |
| Reports and Statements (CSV columns) | https://developers.whatnot.com/reports |
| Changelog (latest entry 2026-12-11) | https://developers.whatnot.com/changelog |
| API reference index | https://developers.whatnot.com/api-reference |
| OpenAPI description (3.1.0, "Whatnot Seller API" 2.0.0) | https://developers.whatnot.com/api-reference/openapi.json |
| Full docs as text | https://developers.whatnot.com/llms-full.txt |
| Legacy GraphQL docs | https://developers.old.whatnot.com/docs/getting-started/introduction |

What the current docs say:

- The Seller API is a **REST API**. Base URL `https://api.whatnot.com/seller-api/rest/v2`. JSON bodies.
- **Auth**: `Authorization: Bearer <token>`. Personal access tokens (prefix `wn_pat_tk_`) are created on the "Personal access tokens" tab of the developer dashboard (https://www.whatnot.com/dashboard/developer?tab=tokens). "Only the account owner can create and manage tokens." Tokens have a name, optional expiration (7/30/60/90 days, custom, or none) and scopes. The token is shown once. There is also an OAuth 2.0 authorization-code flow for apps (tokens prefixed `wn_access_tk_`); not used here.
- **Scopes** (from the OpenAPI file): `read:inventory`, `write:inventory`, `read:merchandising`, `write:merchandising`, `read:orders`, `write:orders`, `read:shipments`, `write:shipments`, `read:customers`, `read:reports`, `write:reports`, `read:shows`.
- **Rate limit**: 10 requests per second per seller per connected app; `429` with `Retry-After` and `RateLimit-*` headers.
- **Paging**: `limit` 1 to 50 (default 10), `cursor`, `reverse` (default true = newest first); responses are `{ data: [...], next_cursor }`.
- **Errors**: RFC 9457 problem JSON (`type`, `title`, `status`, `detail`); `422` validation errors are `{ detail: [{ loc, msg, type }] }`.
- **Webhooks** exist (Standard Webhooks format; subscriptions are set up in the developer dashboard, there is no REST endpoint for them). Not built here.
- A hosted MCP server exists at `https://mcp.whatnot.com`. Not used here.

Endpoints in the OpenAPI file (35 operations): `GET /` (health), `GET /users/me`, `POST /users/disconnect`, products (`POST/GET /products`, `GET/PATCH/DELETE /products/{id}`, `GET/PATCH /products/{id}/variants`, `GET /products/{id}/variants/{id}`), inventory (`POST /inventory/set`, `POST /inventory/adjust`), merchandising (`GET/POST /merchandising/products/{id}`, `GET /merchandising/products/{id}/shows`), orders (`GET /orders`, `GET /orders/{id}`, `GET /orders/{id}/items`, `GET /orders/{id}/items/{item_id}`, `POST /orders/{id}/cancel`), shipments (`GET /shipments`, `GET /shipments/{id}`, items, `POST /shipments/add_tracking_code`, `POST /shipments/{id}/generate_label`), shipping (`GET /shipping/dimension_profiles`, `GET .../{id}`), shows (`GET /shows`, `GET /shows/{id}`), analytics (`GET /analytics/shows/{id}`), reports (`GET /reports`, `GET /reports/{id}`, `POST /reports`).

Support for the areas in spec section 10, per the documentation:

| Area | Documented? | Notes |
| --- | --- | --- |
| Products | Yes | Create/read/update/delete. `403 seller-not-approved`, `product-creation-disabled`, `product-update-disabled` are documented refusals, so not every account can write. |
| Variants | Yes | Up to 3 options per product; Whatnot creates one variant per combination. Variants are read and patched (`sku`, `external_id`, `price`, media), not created individually. |
| SKUs | Yes | `variant.sku` (max 255), `external_id`; order items report `purchased_item.sku`. |
| Inventory quantities | Yes | `/inventory/set` and `/inventory/adjust`, up to 10 variants per call, each with an idempotency key. |
| Buy It Now listings | Yes | Merchandising `transaction_type: buy_it_now`; listed on the profile shop unless `reserve_for_live`. |
| Auctions | Yes | Merchandising `transaction_type: auction`; auctions sell only in shows; variant `price` is the start price. |
| Draft listings | Partly | No draft-listing resource. A new product is a draft until the first merchandising call publishes it. |
| Live shows | Partly | Read shows and show analytics; add/remove products to shows. No endpoint creates or schedules a show. |
| Orders | Yes | List/get orders and items; cancel. `buyer` needs `read:customers` and extra approval from Whatnot. |
| Shipments | Yes | Read, generate label, add tracking code. |
| Sales reporting | Yes | `POST /reports` generates `seller_financial_report`, `analytics_overview_report`, `analytics_livestreams_report` as CSV (`report_url`). Financial data "can lag by up to 24 hours". |
| Fees | Partly | Not on the Order object. Only in the Financial report CSV (`commission_fee`, `commission_tax`, `processing_fee`, `processing_fee_tax`). |
| Payouts | No | Nothing about payouts or bank transfers appears anywhere in the docs or OpenAPI file. |

### 1.2 The conflict in Whatnot's docs (still present)

- The **current** site (developers.whatnot.com) documents the REST v2 API with personal access tokens and says nothing about "Developer Preview" or about applications being closed.
- The **legacy** site (developers.old.whatnot.com), which the current Introduction links to as "the old GraphQL docs", still says: the Seller API "is currently in Developer Preview", "We are not accepting new applicants for access at this time", and describes a GraphQL endpoint `https://api.whatnot.com/seller-api/graphql`. Its own banner says "These are the legacy GraphQL docs. Most sellers should use the new REST Seller API docs instead."
- My reading: the "not accepting applicants" text belongs to the legacy GraphQL program. **I could not verify from the docs whether every seller account can open the developer dashboard and create a token**, and the documented `seller-not-approved` / `product-creation-disabled` errors show that write access is gated per account. Seller eligibility is therefore **unknown until the owner tries it**. This app does not use GraphQL at all.

### 1.3 Bulk listing CSV (official template)

Sources (fetched 2026-12-15):
- Whatnot Help Center, "Bulk import products from a CSV file": https://help.whatnot.com/hc/en-us/articles/7440530071821 (read through the fetch tool; the help site refuses direct downloads with 403).
- The template that article links for the United States, Australia and the Netherlands (non-coins): Google Sheet `1UNxbyQoXjpjuqYcCE_Ie94OTCEB7lXR7Yz84aynILW4`. I downloaded it as .xlsx and read the header row, the "Values" tab and the dropdown rules directly.

Verified from the template file itself:
- Header row, in order: `Category, Sub Category, Title, Description, Quantity, Type, Price, Shipping Profile, Offerable, Hazmat, Condition, Cost Per Item, SKU, Image URL 1 … Image URL 8`.
- `Type` dropdown: `Auction`, `Buy it Now`, `Giveaway`.
- `Hazmat`: `Not Hazmat`, `Hazmat - Standard`, `Hazmat - Lithium Battery`.
- 35 categories, 23 shipping profiles, 279 subcategories, and condition lists that differ by category/subcategory (162 groups). All categories, shipping profiles, hazmat values and subcategories are embedded in `DEFAULT_PROFILE`; condition lists are embedded only for Women's Fashion, Men's Fashion, Baby & Kids, Bags & Accessories, Jewelry, Sneakers & Streetwear and their subcategories.

From the help article: Category, Sub Category, Type, Condition and Shipping Profile "must exactly match" the Values tab; a custom shipping profile name may be used instead; `Offerable` = `TRUE` allows offers; up to eight https, publicly reachable image URLs; inventory imports arrive as drafts; a show import creates temporary listings (show → Add → Create Temporary Listing → Upload CSV); imports work only on whatnot.com on a computer; re-uploading creates duplicates; each listing needs an image before publishing.

**Not documented anywhere I could find**: maximum rows per file, title/description limits for the CSV, whether an auction `Price` must be whole dollars, whether quantity > 1 is accepted on auctions, any variant columns (the template has none), and templates for other countries (the article links separate UK, Germany, France/Belgium, Japan and Coins templates; only the US one was read).

### 1.4 Sales and payout files

- **Verified**: the columns of the Financial report CSV (`seller_financial_report`), from https://developers.whatnot.com/reports: `transaction_completed_at_utc, order_placed_at_utc, seller_id, transaction_type, transaction_message, order_id, listing_title, listing_description, product_category, buy_format, sale_type, quantity_sold, sku, cost_of_goods, livestream_id, livestream_title, buyer_name, buyer_state, buyer_country, shipment_id, transaction_currency, transaction_amount, buyer_paid, original_item_price, coupon_cost, post_coupon_price, seller_shipping_charge, commission_fee, commission_tax, processing_fee, processing_fee_tax, ledger_transaction_id`. `transaction_type` values: ORDER_EARNINGS, SHIPPING_CHARGE, CARRIER_ADJUSTMENT, CARRIER_ADJUSTMENT_REFUND, ORDER_REFUND, ORDER_REFUND_SHIPPING_COSTS, APPEALED_ORDER_REFUND, APPEALED_ORDER_REFUND_SHIPPING_COSTS, TIP.
- **Not verified**: I have not seen a real Financial report file. The docs give column names and meanings but no sample rows, so the sign of fee columns, date formatting, and whether `original_item_price` on a multi-quantity line is per item or per line are unknown. Whether the Seller Hub's own download buttons produce this same layout is also unknown.
- **Payout file**: Whatnot publishes no payout CSV layout that I could find. The payout import is generic (pick the date and amount columns).

## 2. What was built

### Routes
- `/whatnot` (owner/partner): connection card, "Test connection", API support table, listing file builder, template upload, sales import (money access + owner/partner), payout import (same).
- `POST` and `GET /api/whatnot/export`: downloads the listing CSV (owner/partner; 401/403 otherwise).
- `/live`: list shows, create show (Whatnot by default).
- `/live/[id]`: before the show: add by scan/search/ideas, lineup with up/down/move-to/remove, starting bid and hoped-for price, private cost/break-even/expected profit, renumber labels, links to `/labels?show=<id>` and `/whatnot?show=<id>#export`, mark ready. After the show: totals, profit breakdown with provisional reasons, record pending sales, reconcile with Whatnot's report, packing list, mark finished.
- `/live/[id]/run`: full-screen show screen.

### Server functions
- `src/server/whatnot.ts`: `getProfile/saveProfile/resetProfile`, `readTemplateFile` (.csv or .xlsx), `profileFromTemplate`, `buildExport`, `exportCandidates`, `detectSalesMapping`, `previewSalesImport`, `commitSalesImport`, `applyActualsToSale`, `previewPayoutImport`, `commitPayoutImport`, `getStatus/saveStatus`, plus `csvCell`, `toCsv`, `parseCsv`, `fileMoneyToCents`, `plainMoney`, `variantSku`, `lotFromTitle`.
- `src/server/whatnot-api.ts`: pure builders/mappers (`buildRequest`, `pageQuery`, `mapFailure`, `mapPage`, `moneyToCents`, `centsToMoney`, `mapOrder`, `mapOrderItem`, `buildCreateProduct`, `buildVariantPatch`, `buildSetInventory`, `buildMerchandise`, `buildFinancialReport`), reads (`getMe`, `listProducts`, `getProduct`, `listVariants`, `listOrders`, `getOrder`, `listOrderItems`, `listShows`, `getShow`, `getShowAnalytics`, `listReports`, `getReport`, `testConnection`, `pullRecentOrders`), guarded writes (`createProduct`, `updateVariants`, `setInventory`, `merchandiseProduct`, `requestFinancialReport`), `API_SUPPORT`, `explainFailure`.
- `src/server/live.ts`: `listShows`, `getShow`, `createShow`, `updateShow`, `setReady`, `breakEvenCents`, `feesAreSet`, `getQueue`, `addItems`, `addByCode`, `searchInventory`, `suggestItems`, `removeItem`, `moveItem`, `nudgeItem`, `renumber`, `setBids`, `applyRuleBids`, `startShow`, `markSold`, `markResult`, `undoSold`, `runTotals`, `endShow`, `pendingSales`, `recordPendingSales`, `showProfit`, `packingCount`, `showOrders`, `markReconciled`.

### Schema
- `supabase/migrations/0150_whatnot.sql`: adds `show_items.planned_price_cents` (nullable). Applied to `resale_dev`.
- Settings keys used: `whatnot_csv_profile`, `whatnot_status`, `whatnot_export_defaults` (last choices in the file builder).

### How the pieces behave (decisions worth knowing)
- **Export**: one-of-a-kind = one row, SKU = item number, quantity 1. "Combine" mode groups items of the same product + variant + condition into one row with a quantity and SKU `PRD-000012-M-SAGE`. The template has no variant columns, so each size/color is its own row. Auction price = the show line's starting bid, else the default typed on screen, else blank. Buy It Now price = hoped-for price, else listing price, else the product's suggested price, else the default, else blank. Blank prices are reported, never invented. `Cost Per Item` is always left blank (costs stay private). Image URL columns are always blank because photos are private and Whatnot needs public links. For a show export, titles are prefixed with the label number (`#12 …`) so Whatnot's report can be matched back by label number.
- **Sales import**: matching order is by hand → item number → product/variant SKU (picks the oldest on-shelf units) → show label number (only when a show is chosen; from a mapped column or a `#12` / `Lot 12` / `12 - ` title prefix). Idempotency key is `order id | ledger_transaction_id` (falling back to SKU, label number, then title). Fee columns are taken as absolute values; the two tax columns are added to their fees. Only `ORDER_EARNINGS` rows (or files with no type column) are treated as sales.
- **Sold during a show**: with money access the sale is created immediately through `core.recordSale` with estimated fees (`fees_estimated = true`), so the item is `sold` and cannot be sold again. A partner without money access cannot insert sales (row level security), so the item is set to `reserved` and the owner records the sale afterwards ("Record sales taken during the show").
- **Reconciliation**: a file row that matches an item with an existing Whatnot sale updates only `marketplace_fee_cents`, `processing_fee_cents`, `fees_estimated`, `shipping_cost_cents`, `shipping_charged_cents`, `external_ref`, the order's `external_order_id`/`buyer`, and the show line's order ref. **The sold price is never changed**; a difference is listed for the owner to fix by hand. When Whatnot put several items in one order, the sales are moved onto one order and the placeholder orders made during the show are set to `canceled` with a note.
- **Break-even**: exact integer search using `core.estimateFees` on the show's channel settings (tested against a cent-by-cent search).
- **Show profit**: sums `v_sale_profit` only.

## 3. What was tested and how

`npx vitest run tests/whatnot.test.ts tests/live.test.ts` → 2 files, 39 tests, all passing, against real local Postgres databases with all migrations applied. `npx tsc --noEmit` shows no errors in this module's files; `npx eslint` on this module's files is clean.

Covered: CSV quoting (commas, quotes, line breaks) and round-trip through a CSV parser; default profile equals the official header row; 3 one-of-a-kind items → 3 rows with SKU = item number; a 4-variant product → 4 quantity rows; mixed export; no invented price; uploaded template changes columns and drops the "official" label; Financial report detection; preview changes nothing; import creates sales with real fees and exact splitting of a 2-quantity line; re-import is a no-op; manual matching; a non-Whatnot layout with manual column mapping (fees then estimated); non-financial user cannot import; payout import idempotent with and without a payout number; API pure functions against the example payloads in Whatnot's OpenAPI file; "not connected" for every API call when no token; show numbering, reorder, renumber, remove; break-even exact; private numbers hidden without money access; sold-in-show reserves the item and a second sale is rejected; retry of the same tap is harmless; undo; partner-without-money flow; end show returns unsold items; reconciliation updates fees without duplicating and is idempotent; show profit equals the sum of `v_sale_profit`.

One-off check (not in the test suite because it needs the downloaded file): `readTemplateFile` parsed Whatnot's real template .xlsx and reproduced the embedded header row, Type values, categories, shipping profiles, hazmat values and subcategories exactly.

## 4. Verified vs written from documentation

| Thing | Status |
| --- | --- |
| Listing CSV column names, Type/Hazmat/category/shipping values | **Verified** against Whatnot's US template file on 2026-12-15 |
| A generated file actually being accepted by Whatnot's importer | **Not verified** (needs a Whatnot seller account) |
| Financial report column names | **Verified** against Whatnot's published docs |
| Importing a real Financial report file | **Not verified** (no real file available; tests use files built from the documented columns) |
| Payout file layout | **Unknown**: no official spec found |
| Every function in `whatnot-api.ts` that talks to Whatnot (`getMe`, `listProducts`, `getProduct`, `listVariants`, `listOrders`, `getOrder`, `listOrderItems`, `listShows`, `getShow`, `getShowAnalytics`, `listReports`, `getReport`, `testConnection`, `pullRecentOrders`, `createProduct`, `updateVariants`, `setInventory`, `merchandiseProduct`, `requestFinancialReport`) | **Written from documentation, not yet run against Whatnot** |
| Pure request builders and response mappers | Unit tested against documented example payloads only |
| All screens (`/whatnot`, `/live`, `/live/[id]`, `/live/[id]/run`) | Typechecked and linted. **Never opened in a browser** (running the dev server or a build was not allowed during this work). Not tested on an iPad or iPhone. |
| Camera scanning on the show screen | Needs a physical device |

## 5. Not done / known limitations

- No screen sends anything to Whatnot. The write functions exist but nothing calls them; they also need `WHATNOT_LIVE_SYNC=enabled` and a per-call confirm. Listing is by CSV file only.
- Not built from the API: deleting products, cancelling orders, shipments/labels/tracking, webhooks, OAuth, turning API orders into sales (orders carry no fees), downloading the report CSV from `report_url` automatically.
- The API client has no throttling or automatic retry for the 10 requests/second limit. `pullRecentOrders` makes at most 11 sequential requests.
- Refund, tip, shipping-charge and carrier-adjustment rows in the Financial report are skipped. Seller shipping cost is taken only from `seller_shipping_charge` on the earnings row; if Whatnot reports it only as separate `SHIPPING_CHARGE` rows, it will be missed. Check against a real file.
- Multi-quantity lines: when the file has `transaction_amount`, it is used to tell whether the price is per item or per line; otherwise the price is treated as the line total and the row is flagged.
- Reconciliation never changes a recorded sold price (by design, per the assignment). Price differences are listed; there is no one-tap "use Whatnot's price".
- Photos are not exported. Giveaway rows are not offered. Only the US template was read. Condition wording is mapped only for the fashion-type categories listed above; elsewhere Condition is left blank with a warning.
- `/orders?show=<id>`: the Orders page (another module) did not read a `show` filter when I checked, so the after-show page also lists the show's orders itself, linking to `/orders/<id>`.
- `/labels?show=<id>` belongs to the labels module (it redirected to `/labels/show?show=` when I checked); not verified end to end.
- The show screen keeps unsent taps in the browser's local storage and retries every 4 seconds. It needs the page to stay open; it is not a full offline mode (the page itself cannot load without a connection).
- Show photo links are signed for 8 hours when the show screen loads; a show left open longer needs a reload.

### Workarounds in shared-code territory (no shared file was edited)
- `core` has no "cancel sale". `live.undoSold` sets `sales.status = 'canceled'` directly (only while fees are still estimates and the order has not shipped), cancels the placeholder order, returns the item to `in_stock` and sets the Whatnot listing back to `ready`. Listings on other channels that `recordSale` marked `delist_needed` or `ended`, and the "take it down" tasks it raised, are **not** restored. A `core.cancelSale` would be the right home for this.
- `whatnot.applyActualsToSale` updates fee/shipping/order columns on `sales` directly, as the assignment specified.

## 6. Steps for the owner to connect Whatnot

1. On a computer, signed in to Whatnot as the account owner, open https://www.whatnot.com/dashboard/developer?tab=tokens (Personal access tokens). If that page is not available for the account, the API is not open to it yet; keep using the files.
2. Generate new token. Name: Resale Studio. Permissions: read for inventory, merchandising, orders, shows, reports. Leave every write permission off for now. Pick an expiration you are comfortable with.
3. Copy the token immediately (Whatnot shows it once).
4. In Vercel: the project → Settings → Environment Variables → add `WHATNOT_API_TOKEN` with the token as the value (Production). Redeploy.
5. In Resale Studio open Whatnot and tap **Test connection**. The result and time are saved (settings key `whatnot_status`) and shown on the card.
6. Leave `WHATNOT_LIVE_SYNC` unset. Nothing in the app needs it today.

Never paste the token into a chat, an email, the app, or the code repository. If it leaks, open it in the Whatnot developer dashboard and Regenerate or Delete it; the old one stops working at once.
