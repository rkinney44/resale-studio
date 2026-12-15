# Money module notes: purchases, receipts, cost reconciliation, sales screens, money dashboard, accounting

Everything below is what was actually built and what was actually run. "Tested" means a vitest test against a real local
Postgres with the real migrations and row level security. Nothing here was run in a browser or under `next dev` / `next build`
(the build conventions forbid running them), so every screen is **unverified in a real browser**. See "Not verified".

## Routes built

Purchases (all call `requireFin()`; every write action needs `can(ctx, "finance")`)

| Route | What it does |
| --- | --- |
| `/purchases` | List: supplier, date, total (Unknown when not known), items added vs bought, cost badge (Exact cost / Best guess / Cost unknown), receipt badge, return deadline warnings, search. |
| `/purchases/new` | Quick entry: supplier (create-on-type via datalist), date, items/shipping/tax/discounts with live total, quantity, paid with, returnable + deadline, notes. "I don't know what I paid" (unknown, stored as NULL) and "This is my best guess" (estimated). Warns on a probable duplicate before saving. |
| `/purchases/[id]` | Detail: cost summary, "does it add up" check, split method tabs (evenly / by retail price / by hand) with a per-item preview and a button that runs `core.allocateLotCosts`, per-item by-hand cost via `core.setItemCost`, undo by-hand, remove from purchase, attach existing items (scan, item numbers, ranges), receipts with upload. |
| `/purchases/[id]/edit` | Edit the purchase; item costs are re-spread afterwards. |
| `/purchases/receipts` | Upload a receipt / invoice / order confirmation; list of receipts not yet matched to a purchase. |
| `/purchases/receipts/[id]` | Receipt on one side, editable details on the other (AI suggestions with confidence when present, plain manual form otherwise), probable-duplicate decision, attach to an existing purchase, remove. |
| `/purchases/costs` | Cost reconciliation queue: progress (exact / best guess / unknown), groups by purchase / product / name, set a cost for the group (each or split a total; exact or best guess), link to a purchase, "still unknown" set-aside, unmatched receipts. |

Sales

| Route | What it does |
| --- | --- |
| `/sales` | List with search, filter by where sold and dates; photo, price, profit or "Cost unknown". |
| `/sales/new` | Scan or type an item number, price, discount, where sold, in-person option (`noOrder`), shipping charged / paid, buyer, order number, fees prefilled from `core.estimateFees` and labeled an estimate (or typed actuals), date. Uses `core.recordSale`. Accepts `?item=ITM-000123`. |
| `/sales/[id]` | Full breakdown from `v_sale_profit`, refunds list, refund / return form using `core.recordRefund` with the rules in plain words. |

Money

| Route | What it does |
| --- | --- |
| `/money` | Dashboard: period switcher (today, 7 days, month, year, all, custom), revenue, gross / contribution / operating profit, cash in and out, inventory at cost (unknown-cost items counted separately), marketplace receivables, bank lines to match, provisional notice, report label, inline SVG trend chart. |
| `/money/reports` | Profit and loss for a period, profit by where sold / supplier / brand / category / live show, buying vs selling by month, inventory valuation, export links. |
| `/money/expenses`, `/money/payouts`, `/money/owner` | Add, edit, delete. Payouts page explains a payout is not income again. |
| `/money/bank` | CSV upload, auto-detected column mapping, preview, import result (added / already had / couldn't read), recent imports, unreconciled count. |
| `/money/bank/match` | Each unmatched line: suggested matches (same amount, within 7 days), one-tap expense with category, payout, owner money, match to a purchase, ignore; recently matched with undo. |
| `/money/audit` | Audit trail in plain words (who, when, before and after), filter by record type, paging. |
| `/money/method` | Accounting method explanation (specific identification only) and the "reviewed with my accountant" switch. Extra route, not in the original list. |
| `GET /api/money/export/[name]` | CSV for `sales`, `refunds`, `purchases`, `expenses`, `payouts`, `owner`, `bank`, `inventory`, `audit`; `everything` returns a zip (fflate) with all nine plus `READ-ME-FIRST.txt`. 401 signed out, 403 without financial access. |

## Files

- `src/server/purchases.ts`, `src/server/accounting.ts`: all logic, `(tx, ...)` functions, no Next.js imports.
- `src/app/(app)/purchases/**`, `src/app/(app)/sales/**`, `src/app/(app)/money/**`, `src/app/api/money/export/[name]/route.ts`.
- Shared UI helpers for these three areas live in `src/app/(app)/money/_ui/` (`action-form.tsx`, `bits.tsx`, `format.ts`, `form.ts`, `guard.ts`, `trend-chart.tsx`, `bank-import.tsx`). Purchases and sales import from there.
- `supabase/migrations/0130_money.sql`: one new table, `cost_review_skips(item_id, skipped_by, skipped_at)`, RLS in the same style as the financial tables. Applied to `resale_dev`.
- `tests/purchases.test.ts`, `tests/accounting.test.ts`.

## Server functions

`src/server/purchases.ts`
- Amounts: `resolveAmounts` (merchandise + shipping + tax - discounts = total, to the cent; unknown is null), `isIsoDate`.
- Suppliers and purchases: `listSuppliers`, `findOrCreateSupplier`, `createPurchase`, `updatePurchase` (re-allocates), `listPurchases`, `getPurchase`, `costCheck`.
- Allocation: `previewAllocation` (read-only mirror of `core.allocateLotCosts`), `applyAllocation`, `overrideItemCost`, `clearItemOverride`.
- Items: `parseItemCodes`, `attachItems`, `attachItemIds`, `detachItem`.
- Receipts: `sha256Hex`, `receiptPath`, `findOriginal`, `registerDocument`, `saveExtraction`, `getDocument`, `listUnmatchedDocuments`, `probableDuplicates`, `verifyReceipt`, `attachDocumentToPurchase`, `discardDocument`.
- Cost queue: `costProgress`, `costQueue`, `setGroupCost`, `assignGroupToPurchase`, `skipGroup`, `bringBackSkipped`, `purchaseOptions`.

`src/server/accounting.ts`
- Periods: `resolvePeriod`.
- Expenses, payouts, owner money: `create/update/delete/list` for each, `expensesByCategory`, `ownerTotals`.
- Bank: `parseCsv`, `detectMapping`, `parseBankDate`, `normalizeBankRows`, `importBankCsv`, `unreconciledCount`, `bankAccounts`, `unmatchedTransactions`, `matchedTransactions`, `matchTransaction`, `unmatchTransaction`, `createExpenseFromTransaction`, `createPayoutFromTransaction`, `createOwnerEntryFromTransaction`.
- Sales screens: `listSales`, `getSale`, `saleItemLookup`, `channelOptions`.
- Reports: `profitBy`, `managementReport`, `trend`, `inventoryValuation`, `purchasesVsSales`, `dashboard`.
- Method: `accountingSettings`, `setAccountantReviewed`.
- Audit: `describeAudit`, `listAudit`.
- Exports: `exportDataset`, `toCsv`, `exportEverything`, `dollars`.

## How things work (decisions worth knowing)

- **Exact duplicate receipt**: sha256 of the uploaded bytes. If a document with the same hash exists, the file is not stored again, a `documents` row is written with `duplicate_of` pointing at the original (a record of the attempt), and she gets a message linking to the original. Rows with `duplicate_of` never appear in lists and can never be verified into a purchase.
- **Probable duplicate**: supplier name (case-insensitive) + purchase date + total equal an existing purchase. Verification returns the matches and writes nothing; she chooses "attach to that purchase" or "create anyway". The same check runs on quick entry.
- **AI**: `extractReceipt` is called only on upload to the review queue (not when attaching straight to an existing purchase) and on "try reading it again". The result is stored in `documents.extracted.ai` and as an `ai_suggestions` row (`kind = 'receipt'`, with `document_id` inside the JSON because that table has no document column). `verifyReceipt` is the only path from a receipt to a purchase and needs a signed-in person; on the screen she must tick "I've checked these details". On verify the document gets `extract_status = 'verified'`, `verified_by`, `verified_at`, and `extracted.verified` keeps exactly what she confirmed (including line items; there is no purchase-lines table). The suggestion row becomes `accepted` or `partially_accepted`.
- **Attaching a receipt directly to an existing purchase** also sets `extract_status = 'verified'` + `verified_by`: she is confirming by hand that the paper belongs to that purchase. No AI call is made on that path.
- **Allocation** always goes through `core.allocateLotCosts` / `core.setItemCost`. A by-hand cost on one item is kept, and the rest of the purchase is re-spread over the other items, so the total still matches. If by-hand costs exceed the purchase total the change is refused.
- **Bank import key**: the bank's own transaction id when the file has one (`id:<value>`), otherwise `h:` + sha256 of `account|date|amount|description|n` where n is "which one of these identical lines within this file". Protected twice: `core.importOnce` (kind `bank:<account>`) and `unique(account, external_key)`.
- **Bank match** stores `matched_kind` / `matched_id`. Deleting an expense, payout or owner entry frees any bank line that pointed at it.
- **"Still unknown"** in the cost queue is stored per item in `cost_review_skips`. The cost stays NULL.
- **Accounting method**: only specific identification exists. `settings.accounting.reviewed_with_accountant` controls the label on reports and in the zip's read-me. No FIFO, no averages.

## Financial calculation documentation

All amounts are whole cents. Unknown is stored as NULL and shown as "Unknown"; it is never treated as 0. Sales figures come from
`reports.summary` (the single definition) and the `v_sale_profit` view. The breakdown reports in this module group the same
view columns with the same arithmetic, and a test checks each one adds back up to `reports.summary`.

Purchases and item cost
- **Total paid for a purchase** = items + shipping + tax - discounts. If the items amount is unknown, the total is unknown.
- **Item cost** = that item's share of the purchase total. "Evenly": total divided by the number of items, leftover cents handed out one at a time so the shares add up exactly. "By retail price": in proportion to each item's product retail price, same leftover-cent rule; if any item lacks a retail price the split falls back to even and the screen says so. "By hand": whatever she types per item. A by-hand cost is taken out first and the rest is split among the other items.
- **Cost certainty**: Exact (verified), Best guess (estimated), Unknown. Items inherit it from the purchase, or from what she chooses when setting a cost by hand.

Per sale (from `v_sale_profit`)
- **Money kept from the buyer (net revenue)** = price - discount + shipping the buyer paid - refunds.
- **Fees** = marketplace fee + payment fee - fees the marketplace gave back on a refund. If fees were not typed in, they are an estimate from the fee rates in Where I Sell and flagged as an estimate.
- **Shipping cost** = shipping label paid by the seller + return shipping paid by the seller.
- **Cost of the item** = the item's cost at the time of sale; follows later corrections to the item's cost. It is 0 for a sale that was fully refunded with the item put back in stock (the cost went back to inventory). Unknown if the item's cost is unknown.
- **Profit on the sale** = net revenue - fees - shipping cost - cost of the item. Blank when the cost is unknown.

For a period (from `reports.summary`; a sale belongs to the period of its sale date)
- **Revenue** = sum of net revenue. Gross sales, discounts, shipping charged and refunds are shown as the lines that make it up.
- **Cost of goods sold** = sum of item costs for sales whose cost is known, plus a count of sales whose cost is unknown.
- **Gross profit** = revenue - known cost of goods sold. Overstated when any sold item's cost is unknown; the report says so.
- **Contribution profit ("profit from selling")** = gross profit - fees - shipping cost.
- **Operating expenses** = expenses dated in the period, by category.
- **Operating profit** = contribution profit - operating expenses.
- **Provisional** when any sale in the period has an unknown cost, an estimated cost, or estimated fees. The reasons are listed.

Cash and balances
- **Cash flow (net cash movement)** (`reports.cashSummary`) = payouts received - purchases paid - expenses + owner money in - owner money out, by the date on each record. Purchases with an unknown amount are counted separately and not included. This is recorded cash, not a bank balance.
- **Payouts** are cash arriving for sales already counted. They never change revenue or profit.
- **Owner money** in or out never changes revenue or profit.
- **Inventory value at cost** (`reports.inventorySnapshot`) = sum of known costs of items on hand today (in stock, processing, listed, reserved, returned), plus a separate count of on-hand items with unknown cost.
- **Outstanding marketplace receivables** (`reports.receivables`) = for each marketplace except direct sales: all-time (net revenue - fees - shipping cost) - all-time payouts. An estimate.
- **Unreconciled** = imported bank lines with no match decision.

Worked example (this is the controlled dataset in `tests/accounting.test.ts`, March 2026; the test asserts these numbers)

A purchase from Nordstrom Rack: items $90.00 + shipping $10.00 = **$100.00** for 4 items, split evenly: **$25.00 each**.
A second purchase (estate sale) with cost unknown: 2 scarves, cost Unknown.

| Sale | Price | Discount | Ship charged | Refund | Kept | Fees | Ship cost | Item cost | Profit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Dress on Whatnot, later $11.00 partial refund ($0.88 fee returned) | 60.00 | 5.00 | 6.00 | 11.00 | 50.00 | 4.88 + 2.07 - 0.88 = 6.07 | 5.50 | 25.00 | **13.43** |
| Tunic on eBay | 40.00 | 0 | 0 | 0 | 40.00 | 3.20 + 1.46 = 4.66 | 0 | 25.00 | **10.34** |
| Dress on Whatnot, full refund, item back in stock ($2.40 fee returned, $5.00 return shipping) | 30.00 | 0 | 0 | 30.00 | 0.00 | 2.40 + 1.17 - 2.40 = 1.17 | 5.00 | 0 (back in stock) | **-6.17** |
| Scarf in person, cost unknown | 20.00 | 0 | 0 | 0 | 20.00 | 0 | 0 | Unknown | blank |

March totals: gross sales $150.00, discounts $5.00, shipping charged $6.00, refunds $41.00.
Revenue = 150.00 - 5.00 + 6.00 - 41.00 = **$110.00**.
Known cost of goods sold = 25.00 + 25.00 = **$50.00** (plus 1 sale with unknown cost).
Gross profit = 110.00 - 50.00 = **$60.00** (overstated by the scarf's unknown cost).
Fees = 6.07 + 4.66 + 1.17 = $11.90. Shipping cost = 5.50 + 5.00 = $10.50.
Contribution profit = 60.00 - 11.90 - 10.50 = **$37.60**.
With one $12.34 shipping-supplies expense in March: operating profit = 37.60 - 12.34 = **$25.26**.
The report is marked provisional: "1 sold item has no known cost yet, so profit is overstated".
By where sold: Whatnot 7.26 + eBay 10.34 + not recorded 20.00 = 37.60, the same contribution profit.
Inventory after these sales: 1 dress on hand at $25.00 known cost, plus 1 scarf counted as cost unknown.
Recording an $80.00 Whatnot payout changes cash (+80.00) and what Whatnot still owes, and leaves revenue at $110.00.

## What was tested and how

Run: `npx vitest run tests/purchases.test.ts tests/accounting.test.ts` (real Postgres, real migrations, queries as real users under RLS).

`tests/purchases.test.ts` (19 tests)
- Amount rules and item-number / range parsing.
- Importing a historical receipt: document row created with no purchase; same sha256 blocked with `duplicate_of` set and the copy can't be verified; AI payload saved as a pending suggestion with no purchase created; amounts that don't add up refused; verification creates the purchase with exact amounts, sets `verified` / `verified_by` / `verified_at`, keeps AI reading and confirmed values, closes the suggestion; probable duplicate flagged with nothing written, then both decisions (attach, create anyway).
- Allocation by retail sums exactly and equals the preview; by-hand override keeps the total exact; over-allocation refused; undo; fallback to even when a retail price is missing; by-hand method shows the difference until it adds up; editing amounts re-spreads.
- Unknown-cost purchase: NULL not zero on the purchase and on its items; sale profit stays NULL.
- Attach by codes and ranges, items in another purchase left alone, detach.
- Cost queue: grouping, split a total across a group exactly, "still unknown" persists and is reflected in progress, bring back, assign to purchase.
- Access: accountant reads but cannot write; inventory assistant gets nothing, including the new table.
- Screens and actions: each purchases screen rendered to HTML with `react-dom/server`; `uploadReceiptAction` (real file written through `putFile` in local storage mode, sha checked against the stored bytes, second upload refused), `verifyReceiptAction`, `createPurchaseAction` (duplicate warning then confirm; unknown cost), `applyAllocationAction`, `overrideItemCostAction`, `attachItemsAction`; accountant refused on write actions.

`tests/accounting.test.ts` (20 tests)
- Bank CSV: column detection, date formats; importing the same file twice imports zero the second time; two identical lines in one file kept as two; overlapping file adds only the new line; failed rows reported with line numbers; money-out / money-in columns; bank ids; sign flip.
- Matching: suggestion by amount and date; expense / payout / owner entry created from a line; ignore; undo; deleting a matched expense frees the line; unreconciled count.
- Expense and payout do not change revenue (checked twice: via bank matching and via direct entry); cash summary moves as expected; validation errors.
- Profit by channel, supplier, brand, category and live show each sum to `reports.summary` on every figure, for March and for all time; hand-checked March numbers; management report, trend and month table agree with the summary; dashboard keeps unknown-cost inventory separate.
- Sales list, filters, search, sale detail, item lookup.
- Exports: accountant gets rows for every dataset; inventory assistant gets zero rows from the functions and 403 from the route; signed-out gets 401; sales export totals equal the summary; unknown cost is a blank cell; CSV formula-injection guard; zip contents and read-me; reviewed flag only settable by the owner side.
- Audit trail wording and listing.
- Screens and actions: every money and sales screen rendered to HTML; `recordSaleAction`, `recordRefundAction`, `previewBankAction`, `importBankAction`, `matchBankAction`, expense / payout / owner actions; accountant refused.

In the screen and action tests only `@/lib/auth` (no cookie exists in a test) and `next/cache` `revalidatePath` are replaced. The database is never mocked.

Also run clean on my files: `npx tsc --noEmit` and `npx eslint`.

## Not verified (be careful with these)

- **No browser, no Next.js server.** Screens were only rendered with `react-dom/server` inside vitest. Not exercised at all: real navigation, `redirect()` handling in the browser, `revalidatePath`, the client-side behavior of `ActionForm` (submit, pending state, error display), the Scanner on the sale and attach screens, live totals while typing, the bank file picker and its preview round-trip, `<details>` interactions, layout at 390px / iPad / desktop, focus order and screen reader behavior. `next build` was not run, so a compile or server/client boundary problem that TypeScript and ESLint don't catch is possible.
- **AI receipt reading** was never called (no API key here). The storage of a result, the suggestion row and the review screen's prefill were tested with a hand-made payload only. Real model output shape, HEIC or PDF input to the model, latency and failures are untested.
- **Receipt viewer**: PDFs are embedded with `<object>`. The app sends `X-Frame-Options: DENY` on every path, which is likely to block the embedded PDF when files are served from the app itself (local storage mode). The "Open the receipt full size" link is always shown. HEIC photos only display in browsers that support HEIC (Safari). Neither was tried.
- **Supabase storage mode** (signed URLs, uploads to the private bucket) was not run; tests use local storage mode.
- **Camera / Bluetooth scanning** needs physical hardware.
- **Large data**: nothing was load-tested. Group cost setting calls `core.setItemCost` once per item.

## Known limitations

- Time zones: periods, "today" defaults and sale dates use the server's time zone (via `reports.periodFor` and `new Date()`); expense / purchase date filters depend on the database session time zone. If the server runs in UTC, an evening sale in Central time can land on the next day. Not fixable from this module.
- A sale can't be edited or canceled from these screens, and fees can't be corrected after recording (only at recording time). Refunds can't be undone.
- Purchases can't be deleted. Removing an unmatched receipt deletes its row but not the stored file (`storage.ts` has no delete).
- Each repeated upload of an identical file adds another `duplicate_of` row (kept as a trace).
- Receipt line items live in `documents.extracted.verified.lines` (JSON), not in a table. They do not create items.
- "By weight" allocation exists in the schema but is not offered.
- A by-hand item cost stays by-hand until "Undo my by-hand cost"; items given a cost in the cost queue are by-hand, so linking them to a purchase later keeps that cost and takes it out of the purchase's pool.
- `assignGroupToPurchase` does not move items that already belong to another purchase (it reports them).
- Bank import: needs a header row; slash dates are read as month/day unless a value in the file makes day-first obvious; no split of one bank line across several records; matching does not check that amounts agree when she picks a purchase by hand; `refund` match kind is not offered; the whole CSV is posted twice (preview, then import); 8 MB cap.
- Bank lines can be matched to a record already matched by another line (only suggestions exclude taken records).
- Lists are capped, no paging: purchases 200, sales 300, expenses / payouts / owner entries 1,000, cost queue 5,000 items and 40 groups shown, matching 40 lines at a time, inventory list on screen 200 (the CSV has all), audit export 50,000 rows, trend chart last 60 weeks or months.
- Receivables are all-time and ignore the selected period.
- The audit viewer shows "A team member" instead of a name for people the viewer isn't allowed to see in `profiles` (an accountant sees only their own name). Record ids are hidden; the CSV export has the raw before / after JSON.
- Purchase `status` (open / received / processed / closed) is not advanced by this module; `qty_received` is refreshed on attach / detach here.
- `/add?lot=<id>` is not linked; attaching already-labeled items is the supported path.
- The canceled-sale status is excluded from every report and export (that is how `v_sale_profit` is defined).

## Notes on shared files (not edited)

- `v_sale_profit` returns its computed amounts (`net_revenue_cents`, `fees_cents`, `shipping_cost_cents`, `refunded_cents`, `profit_cents`, `cogs_cents` in some cases) as Postgres `numeric`, which postgres.js hands back as strings. `reports.ts` wraps them in `Number()`, and this module does the same in `listSales` / `getSale`. Any other module reading the view directly should too.
- `src/app/(app)/sales/_ui/sale-form.tsx` is a client component that imports `estimateFees` from `src/server/core.ts`. That works because `core.ts` has no server-only imports today. If one is added, move `estimateFees` somewhere shared.
- `next.config.ts` sets `X-Frame-Options: DENY` for all paths (see the PDF note above).
