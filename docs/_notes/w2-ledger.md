# Wave 2: ledger (core, reports, purchases, accounting, sales / purchases / money screens)

Labels: **Tested** = I ran it here (vitest against real local Postgres with every migration and row level security). **Built, not yet run** = needs a browser, a real marketplace or bank file, or a real deployment. **Not built** = not done.

Nothing in this note was run in a browser, under `next dev` / `next build`, on Supabase, or against a real Whatnot report, bank file or tax filing. Screens were rendered with `react-dom/server` inside vitest and their form actions called directly; that proves the server side, not taps, focus, layout or client-side behavior.

## Result lines

- `npx vitest run` (whole repo, last run): `Test Files  25 passed (25)` / `Tests  546 passed (546)`.
- `npx tsc --noEmit`: no output (clean for the whole repo at the time of the last run).
- `npx eslint` on every file I own: no errors, no warnings.
- `tests/imports.test.ts` failed twice in earlier full runs with `database "rs_test_imports" is being accessed by other users`: another agent was running the same file at that moment. It passes alone (29 passed) and in the last full run.

## Files changed

- `supabase/migrations/0210_ledger.sql` (new; applied twice on a scratch database, then to `resale_dev`).
- `src/server/core.ts`, `src/server/reports.ts`, `src/server/accounting.ts`, `src/server/purchases.ts`.
- `src/app/(app)/money/**`: `page.tsx`, `reports`, `expenses`, `payouts`, `owner`, `bank`, `bank/match`, `audit`, `actions.ts`, `_ui/bits.tsx`, `_ui/format.ts`, `_ui/bank-import.tsx`; new `exceptions/`, `adjustments/`, `writeoffs/`, `tax/`.
- `src/app/(app)/sales/**`: `page.tsx`, `[id]/page.tsx`, `new/page.tsx`, `_ui/sale-form.tsx`, `actions.ts`.
- `src/app/(app)/purchases/**`: `page.tsx`, `[id]/page.tsx`, `[id]/edit/page.tsx`, `costs/page.tsx`, `receipts/page.tsx`, `_ui/purchase-form.tsx`, `actions.ts`.
- `tests/ledger.test.ts` (new, 31 tests), `tests/core.test.ts` (+1 test), `tests/accounting.test.ts` (3 small edits, below).
- `docs/08-financial-calculations.md` (rewritten), this file.

## Exported signatures other agents call (exact)

`src/server/core.ts`

```ts
raiseException(tx: Tx, e: { source: string; kind: string; summary: string; raw?: unknown; amountCents?: number | null; externalRef?: string | null; dedupeKey?: string | null }): Promise<string>
  // returns the id; on a dedupeKey conflict returns the existing id and inserts nothing
resolveException(tx: Tx, id: string, r: { resolution: string; status?: "resolved" | "dismissed"; userId?: string | null; linkedEntity?: string | null; linkedId?: string | null; saleId?: string | null }): Promise<void>

recordSale(tx: Tx, a: SaleInput): Promise<{ saleId: string; orderId: string | null; delistTasks: number; cogsKnown: boolean; needsUnit: boolean }>
  // SaleInput: itemId is now optional. New optional fields: productId, variantId, allowOversell, overrideHold, salesTaxCents (number | null; null = unknown)
bindSaleItem(tx: Tx, saleId: string, itemId: string, opts?: { userId?: string | null; allowMismatch?: boolean; overrideHold?: boolean }): Promise<{ cogsKnown: boolean; delistTasks: number; mismatch: boolean }>
unbindSaleItem(tx: Tx, saleId: string): Promise<{ itemId: string | null }>

updateSale(tx: Tx, saleId: string, patch: SalePatch, o: { reason?: string | null; userId?: string | null }): Promise<{ changed: string[]; status: string }>
reverseRefund(tx: Tx, refundId: string, o: { reason?: string | null; userId?: string | null }): Promise<{ saleId: string; saleStatus: string; itemStatus: string | null }>
updateRefund(tx: Tx, refundId: string, patch: { amountCents?; feeRefundCents?; returnShippingCents?; salesTaxRefundCents?; refundedAt?; note? }, o): Promise<{ saleStatus: string }>
cancelSale(tx: Tx, saleId: string, o?: { reason?: string | null; userId?: string | null; restoreQuantityListings?: boolean }): Promise<{ itemId: string | null; orderCanceled: boolean }>
  // itemId is now string | null (null for a sale that was still waiting for its unit)
recordRefund(tx, a)  // unchanged, plus optional salesTaxRefundCents; itemStatus is "not_matched" for a sale with no unit
setItemCost(tx, itemId, cents, status, userId?, opts?: { reason?: string | null })
writeOffItem(tx: Tx, itemId: string, kind: "donated" | "disposed" | "damaged" | "lost", o?: { note?: string | null; date?: string | null; userId?: string | null }): Promise<{ writeOffId: string; costCents: number | null; costStatus: string; delistTasks: number }>
undoWriteOff(tx: Tx, writeOffId: string, o?: { reason?; userId? }): Promise<{ itemId: string; itemStatus: string }>
recordAdjustment(tx: Tx, a: { saleId?; orderRef?; channelId?; kind: "tip" | "shipping_adjustment" | "carrier_adjustment" | "fee_adjustment" | "other"; amountCents: number; happenedAt?; externalRef?; note?; userId?; exceptionId? }): Promise<{ id: string; duplicate: boolean; saleId: string | null }>
deleteAdjustment(tx, id, o)
beginCorrection / endCorrection / withCorrection(tx, { entity, entityId, action, reason, userId }, fn)
```

`src/server/reports.ts`: `summary` (same fields plus `tipsCents`, `feeAdjustmentsCents`, `shippingAdjustmentsCents`, `otherAdjustmentsCents`, `adjustmentsCount`, `writeOffsCount`, `writeOffsKnownCents`, `writeOffsUnknownCount`, `writeOffsEstimatedCount`, `unboundSales`, `salesTaxCollectedCents`, `salesTaxUnknownSales`, `openExceptions`, `completeness: { status: "verified" | "estimated" | "incomplete"; reasons: string[] }`), `completenessOf`, `marketplaceReconciliation(tx, period)`, `salesTaxSummary(tx, period)`, `salesTaxSettings(tx)`, `writeOffsByKind(tx, period)`, `openProfitExceptions(tx)`. `cashSummary` gained `directSalesCents`, `ownerInCents`, `salesTaxRemittedCents`, `cashReceiptsCents`, `netCashWithDirectCents`; `inventorySnapshot` gained `damaged`, `onHold`. No existing field was removed or renamed.

Sign rule for `recordAdjustment.amountCents`: from the seller's side. Positive = money to her (tip, fee credit, shipping credit). Negative = money taken (extra carrier charge, extra fee). Tips must be positive.

Database, for the fulfillment agent:

- `order_lines` (money-free): `sale_id, order_id, item_id, pick_scanned_at, pack_scanned_at, status, product_id, variant_id, needs_unit, display_name`. `display_name` reads like "Sage / M Wrap Dress". `app.mark_scanned` is unchanged.
- `v_availability` (money-free, any active team member): one row per product and variant: `product_id, variant_id, product_code, product_name, brand, size, color, pattern, display_name, on_hand, on_hold, listed, unbound_sold, available, in_stock, processing, returned, sold, shipped, missing, damaged, donated, disposed`.
- `app.bind_sale_item(sale, item, allow_mismatch, override_hold)`, `app.unbind_sale_item(sale)`, `app.sale_takedown(sale)`: security definer, allowed for owner, partner and fulfillment assistant (like `app.mark_scanned`), so the person packing can scan the unit without access to money tables. Messages meant for the screen use error code `RS001`; `core.bindSaleItem` turns them into `UserError`.

## What was delivered, by item

1. **Corrections with history. Tested.** `corrections` table (entity, id, action, typed reason, who, when) and two new columns on `audit_log` (`reason`, `correction_id`). While a correction runs, every change-history row written by the existing triggers carries its reason. A correction's reason cannot be edited or deleted (no update or delete policy). Sale edit (price, discount, shipping charged, both fees, seller shipping, where sold, date, buyer, order number, reference, sales tax), cost correction after sale, refund edit, refund reversal, sale undo and purchase edit / delete / detach all go through it. Screens: "Fix a mistake" on the sale page, reason field on purchase edit, delete on the purchase page, "History of this sale", and a "corrections only" filter on the change history.
2. **Write-offs. Tested.** `write_offs` table, `items.status` gains `damaged`. The line "Inventory written off" sits between profit from selling and operating profit. Unknown cost is counted, never valued. A written-off item that comes back (found, sold) ends its write-off by trigger so its cost is not counted twice. Items already marked donated / disposed / damaged get no write-off automatically; they are listed on `/money/writeoffs` to confirm one by one.
3. **Sales tax. Tested.** `sales.sales_tax_cents` (null = unknown), `refunds.sales_tax_refund_cents`, `sales_tax_remittances`, `channels.marketplace_remits_tax`, settings key `sales_tax`. Never in revenue. Screen `/money/tax`. The screen says "ask your accountant whether the marketplace collects and remits for you" and states no law; a test checks for that sentence.
4. **Adjustments. Tested.** `sale_adjustments`, unique per marketplace and `external_ref`. Screen `/money/adjustments`.
5. **Review list. Tested.** `finance_exceptions`, `/money/exceptions` (paged; plain-language explanation; the source row; record as adjustment, link to a sale, record as expense, dismiss with a required reason, reopen; "add it" for a probable duplicate bank line). Count shown on `/money`.
6. **Bank matching protection. Tested.** One record, one bank line (checked in code and by a partial unique index); explicit split that must add up exactly; wrong direction refused; different amount needs a typed reason; refund and sales tax match kinds; probable duplicates across re-exports go to the review list.
7. **Earned / paid out / cash. Tested** (figures), **Built, not yet run** (layout). Three numbered sections on `/money`; per-marketplace owed at start, earned, paid out, owed at end for the period, next to all time.
8. **Completeness. Tested.** On `summary`, on every `profitBy` row, on each sale, in the sales export (`profit_status`) and in the accountant read-me.
9. **Deferred unit binding. Tested**, including by a fulfillment-assistant account.
10. **Holds. Tested.** See "Holds" below.
11. **Paging. Tested** for the server functions; page links **Built, not yet run** in a browser. Purchases, sales, expenses, payouts, owner entries, change history (keyset, with a true total), cost queue (grouped and counted in SQL), receipts, bank lines waiting, matched bank lines, bank imports, review list, write-offs, adjustments, tax payments, inventory item list on reports. A page number past the end shows the last page. Exports read in 2,000-row chunks until the data ends; the 50,000 and 100,000 caps are gone.
12. **Scenarios. Tested.** `tests/ledger.test.ts`: January, February, March 2026. Each has a comment table with the arithmetic, `toEqual` on the whole summary object, and the per-marketplace rows. `docs/08-financial-calculations.md` carries the same three months.

## Decisions another agent needs to know

- **Holds.** `recordSale` and `bindSaleItem` refuse an item with status `reserved` unless `overrideHold: true`. One exception, so the live show flow keeps working without changes to `live.ts`: when the sale carries a `showId` and that show has a `show_items` row for the item with `result = 'sold'`, the hold is that show's own and no override is needed. Any other show, or no show, is refused. An override writes a `corrections` row (`override_hold`) and the status change in the change history carries the reason. `whatnot.ts` and `imports.ts` do not pass `overrideHold`, so a sales file row for a held item now fails with "is on hold" instead of selling it; their tests pass as they are.
- **Availability and returned items (integrator request 2). Tested.** `available = on_hand - on_hold - returned - unbound_sold`. A returned item is on hand but not available until it is inspected and put back in stock, the same rule as `/stock`. `recordSale` for an unmatched sale uses the same count. This differs from the first contract I was given (which did not subtract returned). One inconsistency remains on purpose, from the original assignment: `bindSaleItem` still accepts an item whose status is `returned`. Say if that should be refused too.
- **`cancelSale` and quantity listings (integrator request 1). Partly done.** The restore logic is in `core.ts` (copied SQL, no import from `listings.ts`) and tested in `tests/core.test.ts`, but it is **off by default**: `cancelSale(tx, id, { restoreQuantityListings: true })`. Reason: `orders.ts` (two places) and the `undo` helper in `tests/listings.test.ts` call `listings.restoreListingsAfterCancel` right after `cancelSale`. With both running, two tests in `tests/listings.test.ts` fail, and it is a real fault, not only a test expectation: when she had already lowered a count, the first pass raises "Raise the quantity", and the second pass dismisses it and does not raise it again. I may not edit those files. The sale page passes `true`. `live.ts` (`undoSold`) and `imports.ts` (rollback) do not, so those two paths are **not fixed**. One deviation from the copied logic: before raising a "check / raise the quantity" to-do, older open "change the quantity" to-dos for that listing are dismissed, so only the current count is shown.
- **Sale-date basis.** A refund counts in the period of its sale, as before. Tips and adjustments count on their own date.
- **`operatingProfitCents` now subtracts inventory written off** (known cost). Identical to before when there are no write-offs.
- **`revenueCents` now includes tips.** Identical to before when there are none.
- **`provisional` is now `completeness.status !== "verified"`**, so open review items (other than bank-only ones) make a report provisional.
- **`netCashCents` is unchanged.** Money collected straight from buyers and sales tax sent in are separate fields, to avoid double counting a deposit she also records as a payout.
- **`recordSale` take-down logic moved into `app.sale_takedown`** (SQL) so `bindSaleItem` runs exactly the same logic. Behavior is unchanged; the existing listing tests pass.
- **Purchase-linked cost corrections** re-spread the rest of the purchase, so correcting one item can change the cost on other items' sales. The February scenario shows it.

## Tests changed that I own

- `tests/accounting.test.ts`: (a) custom report dates are now whole days in the business time zone, so the expected instants changed from server-local midnight to `06:00Z`; this is the directive's "one business time zone" and limitation 32. (b) `item_code` can be null on a sale row, so two calls got a `!`. (c) the export test seeds one adjustment, write-off, tax payment and review item (dated 2025) so the four new files have rows.
- `tests/core.test.ts`: one new test for `cancelSale` with `restoreQuantityListings`.
- No test in a file I don't own was edited.

## Limitations from docs/11-limitations.md

| # | Now |
|---|---|
| 23 | **Open.** The core part exists behind `restoreQuantityListings` (above); `imports.ts` rollback does not pass it and single-item listings were already handled by `cancelSale`. |
| 28 | **Core part fixed, Tested:** tips, shipping, carrier and fee adjustments and the review list exist for the Whatnot import to call. The import itself is not mine and I did not change it. |
| 29 | **Fixed for sales, fees, refunds, purchases. Tested.** Order steps, buyer and ship-by on the order screens belong to the selling agent. |
| 30 | **Open.** `updateSale` makes a one-tap "use Whatnot's price" possible; no button was built in the Whatnot screens. |
| 31 | **Core part fixed, Tested.** A held item can't be sold without an override. Pausing the marketplace listing is the selling agent's. |
| 32 | **Fixed on my screens** (sales, purchases, money): every date goes through `src/lib/time.ts`. Server render only; not seen in a browser. |
| 34 | **Fixed** for every list I own (item 11 above). `purchaseOptions` (a dropdown) still lists the newest 300 purchases and the screen says so. Listing queue and work queue are not mine. |
| 36 | **Fixed. Tested.** |
| 56 | **Fixed** for splitting, double matching, amount checks, refund kind and re-export duplicates. **Open:** a bank file still needs a header row. |
| 57 | **Open:** by-weight splitting, receipt lines creating items, purchase open/closed status, repeated identical receipt uploads. **Fixed:** a purchase can be deleted when empty. |
| 59 | **Fixed** for receivables (period and all time). Still an estimate. The other two parts of 59 are not mine. |
| 60 | **Unchanged.** |

## Requests for the integrator

1. Remove the explicit `restoreListingsAfterCancel` calls after `cancelSale` in `src/server/orders.ts` (lines near 231 and 575) and in the `undo` helper of `tests/listings.test.ts`, then either flip the default in `core.cancelSale` (`o?.restoreQuantityListings` to `o?.restoreQuantityListings !== false`) or pass `{ restoreQuantityListings: true }` from `live.ts` `undoSold` and `imports.ts` rollback. Until then those two paths leave quantity listings unrestored.
2. `src/lib/nav.ts`: the four new screens (`/money/exceptions`, `/money/adjustments`, `/money/writeoffs`, `/money/tax`) are reachable only from the Money section tabs and from links on `/money`.
3. Whatnot and sales imports: call `core.raiseException` for rows they skip today (limitation 28), pass `{ productId, variantId }` with no `itemId` to `recordSale` when several units match (limitation 22), and decide whether an imported sale of a held item should pass `overrideHold`.
4. `app.audit_row()` and `app.audit_item_status()` are redefined in `0210` to capture reasons. A later migration that redefines them again would silently drop reasons.
5. `/inventory` item page: no "write off" button was added (not my file). `/money/writeoffs?item=ITM-000123` prefills the form.

## Not verified, and what would verify it

- Every screen and form in a real browser at phone width, including the new review list, the split box on bank matching and the long "Correct this sale" form. A click-through on the development site.
- A real Whatnot report against the adjustment kinds and the review list wording.
- A real bank export and a real re-export from the same bank, to see whether its ids change and whether descriptions stay identical (the duplicate check needs the same account name, date, amount and description).
- Her accountant reading `docs/08-financial-calculations.md`, in particular: refunds counted in the period of the sale, write-offs as their own line at cost, sales tax as a running "may owe" total, and "collected straight from buyers" kept out of net cash.
- `0210_ledger.sql` on Supabase. It ran twice on local Postgres 16 only. It replaces two views and redefines three trigger functions.
- Speed with a large history: `marketplaceReconciliation` and `salesTaxSummary` read all sales each time; `summary` now runs five queries instead of two. Not measured.

## Known gaps in my own work

- Changing where a sale sold (`updateSale` with `channelId`) updates the sale and its single-sale order but does not redo listing statuses or take-down to-dos.
- The review list's "link to a sale" only records the link and her note; the refund or fee fix is then made on the sale page by hand.
- Bank matching "more choices" offers records within 45 days of the bank line (up to 30 purchases, 20 expenses, 20 refunds, 10 tax payments, 20 payouts), not every record.
- The trend chart shows at most the latest 60 weeks or months of the chosen period and says so when it cuts.
- `purchasesVsSales` shows the latest 36 months of the period.
- No migration backfills `sales_tax_cents` for existing sales: they are 0 (the column default), not unknown.
