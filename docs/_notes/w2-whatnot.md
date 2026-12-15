# Wave 2: Whatnot (report import, review, API client, scan-to-assign, live show queue)

Labels: **Tested** = run here (vitest against real local Postgres with every migration and row level security, or a local fake HTTP server for the API client). **Built, not yet run** = needs a real Whatnot account, token, report file, phone or browser. **Not built**.

Nothing here was run against Whatnot, in a browser, under `next dev` / `next build`, on Supabase, or on a phone. No Whatnot token and no real Whatnot report exist in this environment. The API tests prove only that the client matches Whatnot's documentation. Screens were typechecked and linted only; none was rendered or clicked.

## Result lines (last runs)

- `npx vitest run` (whole repo): `Test Files  29 passed (29)` / `Tests  583 passed | 1 skipped (584)`
- `npx tsc --noEmit`: no output, exit 0.
- `npx vitest run tests/whatnot.test.ts tests/live.test.ts tests/fulfill.test.ts tests/orders.test.ts`: `Test Files  4 passed (4)` / `Tests  85 passed (85)`
- `npx eslint` on every file I own: clean.

## Sources re-verified on 2026-12-15 (web fetch worked)

developers.whatnot.com: introduction, authentication, rate limits, errors, OpenAPI (`/api-reference/openapi.json`, 2.0.0, read in three parts), reports. help.whatnot.com: 7440530071821 (bulk listing), 36772664621837 (Weekly Orders report), 44413003987981 (Ledger), 25660406868109 (Statements), 36107067835533 (livestream report). URLs and what each settles are in docs/07. Changes against the wave 1 research (docs/_notes/whatnot.md):
- The reports page states `transaction_amount` is "Negative for charges and refunds" and `coupon_cost` is negative when applied; fee column signs are still not stated. It no longer mentions a 24 hour lag (the show page's "lag by up to a day" sentence was removed).
- A Weekly Orders report exists with the same rows and spaced column names; it is now recognized.
- The Ledger page can export payouts, but its export columns are not documented (limitation 27 stays).
- The error page documents problem types (`seller-not-approved`, `product-creation-disabled`, `product-update-disabled`, `inventory-writes-disabled`, `missing-scope` with `required_scopes`, `unauthenticated`, `seller-verification-required`, `rate-limited`, `service-unavailable`, …); all are put into plain words.
- Authentication page: no statement about seller eligibility. Unknown until she tries.

## Files

| File | Change |
|---|---|
| `supabase/migrations/0280_whatnot.sql` | New. `whatnot_import_rows` (what each import row did, before/after snapshots, `seq` order, status applied / rolled_back / blocked), `whatnot_review_marks` (discrepancies marked expected), `whatnot_links` (local product/variant/item ↔ Whatnot product/variant). RLS: import rows money-only; marks and links readable by active users, written by owner/partner. Run twice on scratch database `rs_scratch_whatnot` (fresh, all migrations), then saved and applied to `resale_dev`. Note: I first wrote it straight into the folder for a few minutes before scratch-testing; it was moved out, tested, and saved back. |
| `src/server/whatnot.ts` | Report import rewritten (row types, keys, preview effect, confirmation, price choice, review), rollback, Needs review + resolve actions + count, API ingest (orders, shipments), sync log, export "needs your choice" + per-row overrides, dates via `src/lib/time.ts`. |
| `src/server/whatnot-api.ts` | `createClient` (injectable transport, 10/s throttle, Retry-After + exponential backoff with jitter, `RateLimit-Remaining`, pagination `listAll`), `defaultClient`, `pullOrders`, `pullShipments`, `planPush` / `executePush` (dry-run diff, plan hash, live-sync + owner confirmation), `explainFailure` covering documented problem types. Existing pure builders kept. |
| `src/server/fulfill.ts` | New. `pickLines`, `pickScan`, `pickListScan`, `unpick`, `packReady`. |
| `src/server/live.ts` | `showProfit` adds `completeness` (reports.completenessOf), adjustments tied to show sales, Needs review count; undo comment updated (it already used `core.cancelSale`). |
| `src/app/(app)/whatnot/**` | Tabs: Needs review / Files and imports / Connection. New panels: `ReviewList`, `ImportsList` (rollback), `SyncPanel` (Automatic/Manual, read orders/shipments, push dry-run + approve), `FirstUploadChecklist`; `SalesImport` rewritten; `ExportBuilder` shows "Needs your choice" and why image/cost columns are blank. New actions for all of these. |
| `src/app/api/whatnot/export/route.ts` | Refuses (400, plain text) while values need her choice, unless "Download anyway". |
| `src/app/(app)/orders/pick/**` | Rebuilt: `page.tsx`, new `fulfill-client.tsx` (shared with the pack step), `actions.ts`, `queue.ts`. `pick-client.tsx` deleted. |
| `src/app/(app)/orders/[id]/**` | Pack step uses `FulfillScan` (pack mode, Packed gated, 4x6 label link). Old `PackStep` removed. AddItem uses `scanFeedback`. Everything else in these files (from the selling agent) kept. |
| `src/app/(app)/live/**` | Runner taps go through the offline queue library (`run/live-queue.ts`), old localStorage outbox adopted once. Show page shows completeness and adjustments. `fmtWhen` uses `src/lib/time.ts`. |
| `tests/whatnot.test.ts`, `tests/live.test.ts`, new `tests/fulfill.test.ts` | See below. |
| `docs/07-marketplaces-and-whatnot.md` | Rewritten: sources, integration matrix, Automatic vs Manual, flows, connection steps, supervised first import. |

Previous agent's uncommitted edits: none in files I own except the four order screen files, which carried the selling agent's wave 2 work (order corrections, history, add/remove item). Kept; I replaced only the pack step and pick list.

## Decisions another agent needs to know

- **Keys.** Sale rows keep wave 1's `sales:whatnot` key (`order|ledger_transaction_id`, so files imported before still dedupe). Refunds: `whatnot:refund`, key `refund:<order>|<ledger id>`. Adjustments: `whatnot:adjustment`, key `<type>:<order>|<ledger id>`; their `sale_adjustments.external_ref` is `whatnot:<key>`. Rows with no ledger id use a fingerprint of the row. Review items: dedupe key `whatnot:<row key>`. **Order-line key** `whatnot:line` = `<order>|<sku or title>|<occurrence>|<unit>`, claimed by both the file and the API, so a line is created once whichever comes first.
- **Signs.** `transaction_amount` is taken as documented (from her side). Fees are read as costs; when the row has a total they must add up to it (±2 cents), else the row goes to review. Without a total the row is "Please check". A positive coupon is refused. A positive `ORDER_REFUND` or negative `CARRIER_ADJUSTMENT_REFUND` is refused.
- **Confirmation.** `commitSalesImport` throws until `confirmed: true` when any acting row is "Please check". Refund rows always need it (the report doesn't say whether fees were returned or the item came back; recorded with no fee refund, not returned).
- **Shipping charge vs earnings shipping.** A `SHIPPING_CHARGE` equal to the order's `seller_shipping_charge` is "already counted" (keyed, no money); a different non-zero amount goes to review; otherwise it is a shipping adjustment.
- **Unbound sales.** Product + size SKU with more than one available unit → `recordSale({ productId, variantId })`. Exactly one available unit → bound directly. Fewer than sold → review. Held units are never counted available (wave 1 counted `reserved`; changed).
- **API orders** create sales with estimated fees and no buyer shipping or tax (orders' shipping/tax are not split onto sales, to avoid a mismatch with the report). Pending orders are skipped and listed; canceled orders with a sale here go to review (never auto-undone). Shipments only add tracking and compare seller-paid shipping.
- **Rollback.** Newest change first. Blocked when the order shipped, the sale has a refund not made by this import, the sale's numbers changed since, or a refunded item was resold. Releases the import's keys so the file can be imported again. A review item dismissed by a rollback reopens on re-import.
- **Scan-to-assign** uses only `core.bindSaleItem` / `core.unbindSaleItem` and `app.mark_scanned`; it works as `fulfillment_assistant` with no access to `sales` or `item_costs` (Tested). **No new security definer function was needed.** Returned (uninspected) units are refused in `fulfill.ts` before binding, because `bindSaleItem` accepts them.
- **Offline.** `enqueueAction` (src/lib/offline) has fixed handlers that call `orders.scanPick/scanPack`, which cannot bind a unit. So: scans of lines that already have their unit use `enqueueAction("scan_pick"|"scan_pack")`; scans that may bind use a second queue built from the same library (`createQueue` + `idbStore(indexedDB, "rs-fulfill")`) with handlers calling my idempotent actions. The live show uses the same pattern (`rs-live`). These queues do not appear in the shared `<PendingWork />` list; each screen shows its own waiting count.
- **Show profit.** An open review item on a show's sales now makes the show provisional / incomplete.

## Tests (what each proves)

- `tests/whatnot.test.ts` (31): every documented row type plus an unknown type and an unmatched order and refund in one file (states, row types, keys, per-row effect, net totals, "Please check" rows, nothing written by preview); commit refused without confirmation; sales, unbound sales, refund and sale of the same order, five adjustments, six review items with raw rows and dedupe keys; idempotent re-import (counts in sales, refunds, adjustments and review unchanged); match from Needs review once; refund matched to a chosen sale, adjustment, "expected" needs a reason; other layout with mapping; numbers that don't add up refused; no money access refused; **rollback snapshot diff empty** (items, active sales, orders, refunds, adjustments, open review items, listings, open tasks, show lines, import keys) and re-import possible after; rollback blocked for a shipped order with the reason while the rest is undone; export "needs your choice" and overrides; API client against a local fake server: bearer token, pagination over 3 pages, 100 ms spacing, Retry-After 2 s twice then success, retries exhausted, `RateLimit-Remaining: 0` wait, six documented error shapes in plain words, not connected without token; push refused without live sync and with a wrong plan hash, sent with both; **API pull then file then API again: one sale**, fees filled in from the file.
- `tests/live.test.ts` (19): existing tests, now passing `confirmed: true` to the import; the price difference is listed and in Needs review, applied only by `useWhatnotPrice` with a correction reason; completeness incomplete → verified. Changed existing assertion: after the cost is known the show is still provisional because the price difference is open in review (directive: unknowns are never silently final).
- `tests/fulfill.test.ts` (9, all as `fulfillment_assistant` unless setting up): no access to `sales`/`item_costs`; unbound line with every bin in natural order (A-2, A-2-1, A-10, B-1, B-3); wrong product refused with override offered; held (with hold reason), damaged, returned, sold refused; Packed blocked while unbound; bind, idempotent repeat, cost taken, order Picked; pack step accepts only the bound unit and Packed then goes through; un-pick; pick-list scan finds the order; mismatch override binds and raises `unit_mismatch`; specific-item line accepts only that item.

## Limitations (docs/11-limitations.md)

| # | Now |
|---|---|
| 14 | **Open, improved.** Required values prompt "Needs your choice"; first-upload checklist with refusal text box. Still never uploaded to Whatnot. |
| 15 | **Open, improved.** Signs are checked against each row's own total, unsettled rows need her OK, supervised first import written in docs/07. Still no real file. |
| 16 | **Open.** Client hardened (throttle, backoff, paging, errors) and tested against a fake server only. Eligibility unknown. |
| 21 | **Partly.** Quantity, SKU/price and product creation can be sent to Whatnot after a per-batch owner approval with `WHATNOT_LIVE_SYNC=enabled` (Built, not yet run). Every other marketplace unchanged. |
| 27 | **Unchanged.** Ledger export includes payouts but its columns are undocumented. |
| 28 | **Fixed (Tested on documented layout).** Every row type is handled explicitly. Real file unconfirmed (item 15). |
| 30 | **Fixed. Tested.** "Use Whatnot's number" per row, for all, or from Needs review. |
| 45 | **Fixed in code (Built, not yet run in a browser).** Taps persist in IndexedDB through the offline queue library across reloads and restarts. Photo links still expire after 8 hours. |
| 22 | Whatnot part fixed: product SKUs no longer pick the oldest unit; the unit is scanned at picking (Tested). |
| 23 | Whatnot import rollback now goes through `core.cancelSale` (listings and take-down to-dos restored; Tested by the snapshot test). The generic sales import in `imports.ts` is not mine. |

## Requests for the integrator

1. Home page: show `needsReviewCount(tx, { fin: ctx.canFin })` from `@/server/whatnot` with a link to `/whatnot?tab=review` (only for owner/partner, since `/whatnot` needs `requireAdmin`).
2. Nav: `/whatnot` is still reached only from Where I Sell, Live Shows and Import & Export. A "Needs review" count somewhere visible would help.
3. `<PendingWork />` shows only the shared queue. If you want one list, the library would need a way to register extra handlers (today `handlers.ts` is a fixed map); then `rs-fulfill` and `rs-live` jobs could move into it.
4. `orders/actions.ts` `scanPickAction` / `scanPackAction` and `orders.scanPick` / `scanPack` are no longer used by my screens (still used by the offline queue handlers). Keep them.
5. `core.bindSaleItem` accepts `returned` items; `fulfill.ts` refuses them first. Consider refusing in `app.bind_sale_item` too.

## Remaining real-world verification

- Whatnot token: Test connection; Read orders; Read shipments; check orders against Whatnot; then import the report for the same days and confirm "Fills in a recorded sale" (docs/07, Connecting, step 5).
- A real Financial report: the supervised first import in docs/07, including fee sign, date format, shipping rows, refund rows.
- A real listing file upload of 2 or 3 rows.
- Phone: pick list and pack step (scanner, tones, large bin text, offline scan saved then sent), as a fulfillment assistant account.
- iPad: live show taps with Wi-Fi off, close the tab, reopen, Wi-Fi on: taps sent in order, nothing doubled.
- If `WHATNOT_LIVE_SYNC` is ever enabled: one quantity change on one variant, checked on Whatnot.

## Confirmed

Nothing in this module scrapes Whatnot, drives a browser session against Whatnot or any marketplace, or hides commercial activity. Whatnot is reached only through its documented REST API with the owner's own token, and through files she downloads and uploads herself.
