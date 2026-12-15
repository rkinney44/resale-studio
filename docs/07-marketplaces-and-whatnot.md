# Marketplaces and Whatnot

For Kaitlyn and Rob.

**Status in one line:** Whatnot works today through files: the listing file you upload to Whatnot, and Whatnot's reports you upload here. The Whatnot connection (API) is built but has **never been run against a real Whatnot account**, so every part of it is "Built, not yet run". Nothing on any other marketplace is automatic.

Labels used: **Tested** (run here, against a real local database), **Built, not yet run** (needs a real Whatnot account, token or file), **Not built**. Automated tests are never proof that the Whatnot integration works: the API tests run against a fake server written from Whatnot's documentation, and the report tests use files built from Whatnot's documented columns.

## Sources (read 2026-12-15)

Whatnot developer documentation:
- Introduction: https://developers.whatnot.com/getting-started/introduction (base URL `https://api.whatnot.com/seller-api/rest/v2`; links the legacy GraphQL docs)
- Authentication: https://developers.whatnot.com/getting-started/authentication (personal access tokens, "Only the account owner can create and manage tokens"; no statement about seller eligibility)
- Rate limits: https://developers.whatnot.com/getting-started/rate-limits (10 requests per second per seller per app; `Retry-After`; `RateLimit-*` headers; exponential backoff with jitter)
- Errors: https://developers.whatnot.com/errors (problem types such as `seller-not-approved`, `product-creation-disabled`, `inventory-writes-disabled`, `missing-scope`, `unauthenticated`, `rate-limited`)
- OpenAPI description, version 2.0.0: https://developers.whatnot.com/api-reference/openapi.json (orders, order items, shipments, shipment items, products, variants, inventory set/adjust, merchandising, shows, reports)
- Reports and the Financial report layout: https://developers.whatnot.com/reports (32 columns; nine `transaction_type` values; "transaction_amount … Negative for charges and refunds"; `coupon_cost` negative when a coupon applied; the sign of the fee columns is **not** stated)

Whatnot Help Center:
- Bulk listing: https://help.whatnot.com/hc/en-us/articles/7440530071821 (exact-match values, public https image links, drafts vs temporary listings, re-upload makes duplicates, desktop web only; no row limit stated)
- Seller Weekly Orders Report: https://help.whatnot.com/hc/en-us/articles/36772664621837 (same transaction rows as the Financial report, spaced column names; excludes payouts)
- Ledger / Transactions page: https://help.whatnot.com/hc/en-us/articles/44413003987981 (export of up to 31 days including payouts; the export's columns are not listed)
- Seller Statements: https://help.whatnot.com/hc/en-us/articles/25660406868109
- Export livestream report: https://help.whatnot.com/hc/en-us/articles/36107067835533 (CSV with fees per show; columns not listed)

Still unknown after reading them: whether Kaitlyn's seller account can create a token at all (the legacy site says applications are closed; the current site says nothing either way), the sign of fee columns in a real report, and what an appealed refund row means for her money.

## Integration matrix

"API" and "Report file" say what Whatnot officially offers. "Here today" says how Resale Studio does it. "Status" is what has actually been verified.

| Area | Whatnot API | Whatnot report file | Here today | Status |
|---|---|---|---|---|
| Product synchronization | Yes: create, read, update, delete products (`/products`) | Bulk listing CSV (upload on whatnot.com) | **File:** the listing file. **API (optional):** create prepared listings, after the owner approves a dry-run list, only with `WHATNOT_LIVE_SYNC=enabled` | File columns: Tested against Whatnot's template. Upload to Whatnot: Built, not yet run. API push: Built, not yet run |
| Product variants | Yes: up to 3 options; variants read and patched (SKU, external id, price), not created one by one | No variant columns; one row per size/color | **File:** one row per product + size/color. **API:** SKU and price patch for linked variants, after approval | File: Tested. API: Built, not yet run |
| Inventory quantities | Yes: `/inventory/set` and `/inventory/adjust`, 10 per call, idempotency keys | Quantity column on upload only | **By hand** (Listings to update) or **API** set-quantity after approval, from what is available here | API: Built, not yet run |
| Individual item identification | SKU per variant; order items report the SKU sold | `sku` column (blank unless a SKU was entered on the listing) | One-of-a-kind items use the item number as SKU; identical items use the product + size SKU, and the physical unit is **scanned at picking** | Tested (matching, scan-to-assign) |
| Listing preparation | Draft = a product not yet merchandised | Inventory import arrives as drafts | **File**, with "Needs your choice" for required values the app can't work out, and a first-upload checklist | Tested (file); Whatnot's acceptance: Built, not yet run |
| Live show preparation | Read shows; add/remove products to shows. No endpoint creates a show | Show import makes temporary listings | **File:** a show's lineup as a listing file with label numbers in titles | Tested (file); upload: Built, not yet run |
| Orders | Yes: list, read, items, cancel | Each row has `order_id` | **File** (Financial or Weekly Orders report) and **API** "Read orders from Whatnot". Both use the same order-line keys, so an order is never counted twice | File and API pipeline: Tested on files built from the docs and a fake server. Real: Built, not yet run |
| Sales transactions | Orders carry price, no fees | `ORDER_EARNINGS` rows | Every sale through `core.recordSale`; a sale recorded live gets its real numbers filled in | Tested on documented layout; real file: Built, not yet run |
| Marketplace fees | Not on orders | `commission_fee`, `commission_tax`, `processing_fee`, `processing_fee_tax` (sign undocumented) | **File only.** Checked against the row's own total; otherwise shown "Please check" and needs her OK | Tested; real signs unconfirmed |
| Refunds | Not documented as a resource | `ORDER_REFUND` (negative) | `core.recordRefund` on the order's sale; several items on the order → Needs review | Tested; real file: Built, not yet run |
| Shipping adjustments | Shipments carry `seller_paid_shipping_cost` | `SHIPPING_CHARGE`, `ORDER_REFUND_SHIPPING_COSTS`, `CARRIER_ADJUSTMENT`, `CARRIER_ADJUSTMENT_REFUND`; `seller_shipping_charge` on earnings rows | `core.recordAdjustment` (signed from her side). A shipping charge equal to the earnings row's shipping is counted once. API shipment cost is compared, never added | Tested; real file: Built, not yet run |
| Fulfillment records | Shipments: tracking, label, status | `shipment_id` only | **API:** tracking number onto the order when it has none. **Here:** pick and pack by scanning; Packed only when every line has its unit and was scanned | Pick/pack: Tested (server). API: Built, not yet run |
| Inventory reconciliation | Variant quantities readable | None | **Needs review**: sold on Whatnot but listed elsewhere, Whatnot listing quantity ≠ available units, report rows with no match, show sales missing from a later report | Tested |
| Tips | No | `TIP` rows | `core.recordAdjustment` (tip, adds to revenue) | Tested |
| Payouts | **No** | Not in the Financial or Weekly report. The Ledger export includes them, columns undocumented | By hand, or the generic payout import (choose the date and amount columns) | Tested as a generic import |
| Appealed refunds | No | `APPEALED_ORDER_REFUND(_SHIPPING_COSTS)`, meaning undocumented | **Needs review**, never assumed | Tested |

## Automatic or by hand (what the Whatnot page shows)

The **Connection** tab on the Whatnot page has an "Automatic or by hand" panel. A row says **Automatic** only after a real call to Whatnot for that job has worked at least once (recorded with the time). Until then every row says **Manual** and explains the file or hand step. Today, with no token, everything is Manual. There is no timer: "Read orders" and "Read shipments" run when tapped.

## Files: the listing file

On the Whatnot page, **Files and imports**. Columns and allowed values are Whatnot's US bulk-listing template (read 2026-12-15). One-of-a-kind items are one row each with the item number as SKU; "Combine" puts identical items of the same product and size/color in one row with a quantity.

- **Needs your choice.** Whatnot requires category, sub category (when the category has them), shipping weight, a price and, for clothing-type categories, a condition. When Resale Studio can't work one out, the row is listed as "Needs your choice" with a box to fill it. The download stays locked until they are chosen or she ticks "Download anyway, I'll fill these in on Whatnot". Nothing is guessed.
- **Empty on purpose:** Image URL columns (photos are private here; Whatnot needs public links) and Cost Per Item (costs stay private). The screen says so.
- **First upload checklist** with a box to paste Whatnot's exact refusal message; it is saved with the date.

## Files: Whatnot's reports

Upload the Financial report (developers.whatnot.com/reports) or the Weekly Orders report (help article 36772664621837). Any other layout works after matching columns by hand.

The same report can also be dropped into **Add from a file** (`/inbox`). It is recognized from its columns (`whatnot.detectSalesMapping`, the same check the Whatnot page uses) and opened in this same preview with the file already loaded; nothing below changes. When the import is saved, the file is marked done in the inbox with a link to the import. Status: Tested with built files (tests/inbox.test.ts and the browser flow in e2e/inbox-flow.mjs use a bank file; the Whatnot hand-off shares the same code path). A real Whatnot report through the inbox is Built, not yet run (see limitation 15).

1. **Preview (changes nothing):** every row is listed by type with its count and file amount, the net effect on revenue, fees and shipping you paid, and per row what it will do.
2. **Every row type is handled:**
   - `ORDER_EARNINGS`: a new sale, or the real fees and order number for a sale already recorded (live show, by hand, or an earlier API read). One physical item named by item number is tied to that item. "One of these" (several identical units available) is recorded with no unit: **you'll scan the one you actually pick.** Exactly one available unit is tied directly.
   - `ORDER_REFUND`: a refund on the order's sale.
   - `TIP`, `SHIPPING_CHARGE`, `ORDER_REFUND_SHIPPING_COSTS`, `CARRIER_ADJUSTMENT`, `CARRIER_ADJUSTMENT_REFUND`: adjustments, signed from her side.
   - `APPEALED_ORDER_REFUND`, `APPEALED_ORDER_REFUND_SHIPPING_COSTS`, any unknown type, unmatched orders, unreadable rows: **Needs review**, with the raw row.
3. **Please check:** rows whose reading the documentation doesn't settle (fees with no total to check against, refunds, shipping charges, a multi-quantity price) are marked; the import waits until she ticks "These look right". A sale whose numbers don't add up to Whatnot's own total is refused and goes to Needs review.
4. **Price differences** against a sale recorded during a show: per row (or for all) "Use Whatnot's number", applied through the sale-correction path with a reason in its history. Unticked, her number stays and the difference goes to Needs review, where the same button is offered.
5. **Re-importing** the same file creates nothing. Sales, refunds and adjustments have separate keys, so a refund never collides with its sale.
6. **Undo an import** (Imports list): shows each change and whether it can be undone. Sales it created are undone (item, order and listings put back), filled-in numbers are put back, prices it changed go back, refunds are reversed, adjustments removed, review items set aside. A change that is no longer safe (the order shipped, the sale was changed afterwards) is left as it is with the reason. The file can then be imported again.

## Needs review

The **Needs review** tab (also counted for Home through `needsReviewCount`). Items and their actions: **Match to an item** (records the report row with that item), **Match to a sale or order** (a refund goes onto it, anything else becomes an adjustment on it), **Record as an adjustment**, **Use Whatnot's number**, **Mark expected** with a reason. Listing findings (sold on Whatnot but still listed elsewhere; Whatnot quantity ≠ available) are visible to anyone who can open the page; money items only to people with money access.

## Picking and packing "one of these"

`/orders/pick` and the pack step of each order. A line tied to an item shows its shelf/bin in large type and only accepts that item. A "one of these" line shows the product, size and color and every bin holding a matching available unit. Scanning one ties it to the order for good (until "Put it back" before shipping). A different product or size is refused with what was expected, with an explicit "It's the right item, the record is wrong" button that uses it anyway and raises a review item. Held, damaged, returned-but-not-checked and sold units are refused with the reason. **Packed** stays off until every line has its unit and was scanned; a link prints the 4 x 6 label. Scans made without a connection are kept on the phone and sent later. Works for a fulfillment assistant with no money access (Tested at the server level; Built, not yet run on a phone).

## Live shows

Before: build the lineup, print show labels, make the show's listing file. During: taps are kept on the device (the app's offline queue) and survive a reload, a closed tab or a restart of the iPad; undo uses the standard sale undo. A partner without money access can still run the show. After: end the show, import Whatnot's report on the show page, then "How the show did" shows Complete, Uses estimates or Incomplete, with reasons (the same rule as the reports).

## Connecting the API (optional)

1. On a computer, signed in to Whatnot as the account owner, open the developer dashboard's Personal access tokens tab (https://www.whatnot.com/dashboard/developer?tab=tokens). If it isn't available for the account, the API isn't open to it. Keep using files.
2. Generate a token named "Resale Studio" with **read** permission for orders, shipments, inventory, merchandising, shows and reports. Leave write permissions off unless you want to try sending quantities.
3. Copy it (shown once). Rob adds `WHATNOT_API_TOKEN` in Vercel's Environment Variables for Production and redeploys.
4. On the Whatnot page, Connection tab: **Test connection**.
5. **Read orders from Whatnot**. Check the result against Whatnot's order list. Then import the Financial report for the same days; those orders should say "Fills in a recorded sale", never "New sale".
6. Only if you want quantities sent: give the token `write:inventory`, set `WHATNOT_LIVE_SYNC=enabled`, then "Show what would change", read the list, and approve. Each batch needs its own approval.

Never paste the token into a chat, an email, the app or the code. If it leaks, delete it in Whatnot's dashboard.

## Supervised first real import (do this once, with Rob)

Use the development site first, with a short date range (one show or a few days).

1. Download the Financial report from Whatnot for those days. Also open Whatnot's own totals for the same days (Seller Hub statements or the Ledger page).
2. Upload it. Before importing, write down from the preview: the rows by type, and the revenue, fees and shipping totals.
3. Check by hand against Whatnot, for at least three sales: price, coupon, commission plus its tax, processing fee plus its tax, shipping you paid. Are fees positive or negative in the file? Does the preview say "Checked against Whatnot's own total" on those rows? If any row says "numbers don't add up", stop and send Rob that row.
4. Check one refund row, one shipping charge row and one tip if the file has them: does the effect shown match what Whatnot's Ledger shows for that order?
5. Import. Then compare: the sum of fees on those sales on the Money page with Whatnot's fees for the period; tips; shipping. Differences go in a note to Rob.
6. Open Needs review and look at each item. Appealed refunds and unknown row types are expected there.
7. Import the same file again: it must say everything is already imported.
8. If anything is wrong: Imports, Undo this import. Check that the sales and items are back as before.
9. Note in the app (first-upload checklist box, or a note to Rob) what was confirmed: fee sign, date format, how shipping showed up.

## Other marketplaces

Everything is by hand or by file: listing drafts, approval, "Take these down now" and "Listings to update" to-dos, sales and inventory spreadsheets (see [06](06-data-import-export.md)). Nothing is posted, changed or removed on any marketplace by Resale Studio except the approved Whatnot API batches above.

## What Resale Studio never does

No scraping, no driving a browser session against Whatnot or any marketplace, no bots, nothing that hides commercial activity. Whatnot is reached only through its documented API with the owner's own token, and through files she downloads and uploads herself.
