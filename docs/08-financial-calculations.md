# Financial calculations

For Kaitlyn and her accountant. Every money figure in the app, with its formula.

**These are management reports. They are not audited financial statements and they are not tax advice.** They are built to help run the business day to day. Review the method with a qualified accountant before using any figure for taxes or lending. Reports in the app say "not reviewed with an accountant yet" until the owner ticks the box under More, Settings, Bookkeeping.

**Status:** the formulas below were checked against the code (`src/server/reports.ts` and the `v_sale_profit` view in `supabase/migrations/0004_reporting.sql`) and are **Tested** with controlled datasets (`tests/totals.test.ts`, `tests/accounting.test.ts`, `tests/dashboard.test.ts`, `tests/core.test.ts`).

## Ground rules

| Rule | Detail |
|---|---|
| Whole cents | All money is stored and calculated as whole cents. No rounding drift. |
| Unknown is not zero | An unknown cost is stored as empty and shown as "Unknown" or "Cost unknown". It is never added in as $0. |
| One definition of profit | Home, Money, reports and exports all use the same calculation, so they agree. |
| Canceled sales | Left out of every figure |
| Business day | Days, weeks and months start and end in the business time zone (America/Chicago by default), wherever the server runs |
| Which period a sale belongs to | Its sale date and time. A sale imported from a spreadsheet is placed at 12:00 UTC on its date, which is the same calendar day in US time zones. |

## Cost of goods method: specific identification

Each physical item carries its own cost. When that item sells, that item's cost is the cost of goods for the sale. There is no FIFO, LIFO or averaging. This is the only method the app supports.

- Buying inventory is not an expense. It becomes cost of goods only when the item sells.
- If you correct an item's cost later, any existing sale of that item follows the correction. The change history keeps both versions.

## Purchases and item cost

| Figure | Formula |
|---|---|
| Total paid for a purchase | items + shipping + tax - discounts. If the items amount is unknown, the total is unknown. |
| Item cost, split evenly | Total divided by the number of items. Leftover cents are handed out one at a time, so the shares add up to the total exactly. |
| Item cost, by retail price | Total shared in proportion to each item's retail price, same leftover-cent rule. If any item has no retail price, it falls back to an even split and says so. |
| Item cost, by hand | What you type per item. A by-hand cost is taken out of the total first, and the rest is split among the other items. By-hand costs that add up to more than the total are refused. |

Cost certainty, shown on items and reports:

| Label | Meaning |
|---|---|
| Exact cost | From a purchase with known amounts (stored as "verified") |
| Best guess | You marked the purchase or the item cost as an estimate |
| Cost unknown | No cost yet |

Example: a purchase of $90.00 in items plus $10.00 shipping is $100.00. Four items, split evenly: $25.00 each. A $100.00 purchase split evenly over three items gives $33.34, $33.33, $33.33.

## Per sale

From the `v_sale_profit` view.

| Figure | Formula |
|---|---|
| Money kept from the buyer (net revenue) | price - discount + shipping the buyer paid - refunds |
| Fees | marketplace fee + payment fee - fees the marketplace gave back on a refund |
| Shipping cost | shipping label you paid for + return shipping you paid for |
| Cost of the item | The item's cost. Unknown if the item's cost is unknown. **Zero** if the sale was fully refunded and the item went back into stock, because the cost went back to inventory. |
| Profit on the sale | net revenue - fees - shipping cost - cost of the item. **Blank** when the cost is unknown. Never guessed. |

### Estimated fees

When you record a sale without typing the real fees, the app estimates them from the rates you entered under Where I Sell and marks the sale "fees estimated":

- buyer paid = price - discount + shipping the buyer paid
- marketplace fee = buyer paid x marketplace fee percent
- payment fee = buyer paid x payment fee percent + fixed payment fee (the fixed part only when buyer paid is above zero)
- each percentage is rounded to the nearest cent, half up

Example with made-up rates of 8% and 2.9% plus $0.30 (not any marketplace's real rates): price $42.00 plus $5.99 shipping paid by the buyer is $47.99. Marketplace fee = $3.84. Payment fee = $1.39 + $0.30 = $1.69.

If you type either fee yourself, both are taken as real and a blank one counts as $0.00. Importing a marketplace's sales report replaces estimates with real fees.

### Refunds

| Case | Effect |
|---|---|
| Partial refund, buyer keeps the item | Net revenue drops by the refund. Item cost stays on the sale. |
| Full refund, item back in stock | Net revenue is zero. Item cost on the sale is zero. Fees the marketplace kept and return shipping you paid remain as the loss. The item can be sold again. |
| Item returned but not restocked | Net revenue drops. Item cost stays on the sale. |

A refund can never be more than the buyer paid. Restocking needs a full refund.

## For a period

From `reports.summary`. Shown on Money and Money, Reports.

| Figure | Formula |
|---|---|
| Gross sales | Sum of prices |
| Revenue ("Money kept from buyers") | gross sales - discounts + shipping charged - refunds |
| Cost of goods sold | Sum of item costs for sales whose cost is known. Sales with unknown cost are counted separately. |
| Gross profit | revenue - known cost of goods sold. Overstated when any sold item's cost is unknown. The report says so. |
| Contribution profit ("What selling actually earned") | gross profit - fees - shipping cost |
| Operating expenses | Expenses dated in the period |
| Operating profit | contribution profit - operating expenses |

### Provisional

A period is marked **provisional** when any sale in it has:

1. an unknown item cost (profit is overstated),
2. a best-guess item cost, or
3. estimated fees.

The reasons are listed with counts. On Home, a provisional figure is shown as "about $N" in whole dollars. Cash figures are also flagged when a purchase has no known amount.

## Worked example

This is the controlled dataset in `tests/accounting.test.ts` for March 2026, as documented by the builder. The tests check these numbers.

Purchases: Nordstrom Rack, items $90.00 + shipping $10.00 = **$100.00** for 4 items, split evenly, **$25.00 each**. An estate sale with cost unknown: 2 scarves, cost unknown.

| Sale | Price | Discount | Ship charged | Refund | Kept | Fees | Ship cost | Item cost | Profit |
|---|---|---|---|---|---|---|---|---|---|
| Dress on Whatnot, later an $11.00 partial refund ($0.88 fee returned) | 60.00 | 5.00 | 6.00 | 11.00 | 50.00 | 4.88 + 2.07 - 0.88 = 6.07 | 5.50 | 25.00 | **13.43** |
| Tunic on eBay | 40.00 | 0 | 0 | 0 | 40.00 | 3.20 + 1.46 = 4.66 | 0 | 25.00 | **10.34** |
| Dress on Whatnot, full refund, item back in stock ($2.40 fee returned, $5.00 return shipping) | 30.00 | 0 | 0 | 30.00 | 0.00 | 2.40 + 1.17 - 2.40 = 1.17 | 5.00 | 0 (back in stock) | **-6.17** |
| Scarf in person, cost unknown | 20.00 | 0 | 0 | 0 | 20.00 | 0 | 0 | Unknown | blank |

March totals:

| Line | Working | Result |
|---|---|---|
| Gross sales | 60 + 40 + 30 + 20 | $150.00 |
| Revenue | 150.00 - 5.00 + 6.00 - 41.00 | **$110.00** |
| Known cost of goods sold | 25.00 + 25.00 (plus 1 sale with unknown cost) | **$50.00** |
| Gross profit | 110.00 - 50.00 | **$60.00** (overstated by the scarf's unknown cost) |
| Fees | 6.07 + 4.66 + 1.17 | $11.90 |
| Shipping cost | 5.50 + 5.00 | $10.50 |
| Contribution profit | 60.00 - 11.90 - 10.50 | **$37.60** |
| Operating expenses | One $12.34 shipping-supplies expense | $12.34 |
| Operating profit | 37.60 - 12.34 | **$25.26** |

The report is marked provisional: "1 sold item has no known cost yet, so profit is overstated".

Cross-checks from the same dataset:

- By where sold: Whatnot 7.26 + eBay 10.34 + not recorded 20.00 = 37.60, the same contribution profit.
- Inventory afterwards: 1 dress on hand at $25.00 known cost, plus 1 scarf counted as cost unknown.
- Recording an $80.00 Whatnot payout raises cash by $80.00 and lowers what Whatnot still owes. Revenue stays $110.00.

A second, smaller dataset is in `tests/totals.test.ts`: two sales from the same kind of $100.00 purchase, giving revenue $90.00, cost of goods $50.00, gross profit $40.00, fees $10.73, shipping $5.50, contribution $23.77, one $12.34 expense, operating profit $11.43, and a cash movement of $80.00 payout - $100.00 purchase - $12.34 expense = -$32.34.

## Cash and balances

| Figure | Formula | Caveat |
|---|---|---|
| Net cash movement ("Cash in and out") | payouts received - purchases paid - expenses + your money in - your money out, by the date on each record | Recorded cash, not a bank balance. Purchases with an unknown amount are counted separately and not included. |
| Payouts | Cash arriving for sales already counted | Never changes revenue or profit |
| Owner money in and out | Your own contributions and withdrawals | Never changes revenue or profit |
| Inventory on hand, at cost | Sum of known costs (exact and best guess) of items on hand today | Items with unknown cost are counted separately, so the real value is higher. "On hand" means in stock, processing, listed, reserved or returned. |
| Could sell for (Home) | For each on-hand item: the highest price on its draft, ready or live listings, else the product's suggested price. Items with neither are left out. | An estimate of asking prices, shown with "priced: X of Y items" |
| Marketplaces still owe me | For each marketplace except direct sales: all-time (net revenue - fees - shipping cost) - all-time payouts recorded | An estimate. All time, whatever period is selected. A negative amount usually means a payout was recorded before its sales. |
| Bank lines to match | Imported bank lines with no match decision | |

## Home screen figures

| Tile | Formula |
|---|---|
| Sales today, last 7 days, this month | Revenue for that period. "Last 7 days" is today and the six days before. |
| Profit today | Contribution profit for today (before business expenses) |
| Profit this month | Operating profit for the month |
| Business cash | Net cash movement, all time. Shows "Unknown" until something is recorded. |
| Bought vs sold this month | Purchases dated this month next to revenue this month |
| Invested in inventory | Inventory on hand, at cost |
| Costs to fill in | On-hand items with cost unknown |
| Average profit per item | Sum of sale profit divided by the number of sales with a known cost, all time. Sales with unknown cost are left out and counted. Refunded sales are included with their real profit. |
| Average days to sell | Average of (sold date - received date), in whole days, for sales not later returned and restocked |
| Sold in the last 30 days (sell-through) | sales in the last 30 days / (items on hand now + those sales) |
| Inventory turnover | (known cost of goods sold in the last 90 days x 365 / 90) / inventory on hand at known cost. Shows "Not enough data" when either side is zero or more than half the costs are unknown. |
| Came back (return rate) | sales in the last 90 days with a returned item / sales in the last 90 days |
| Weekly trend | 12 weeks starting Mondays. Profit per week equals contribution profit for that week. |
| Breakdowns (by where it sold, supplier, brand, category, live show) | Top five by profit, all time, after cost, fees and shipping, before business expenses. Groups containing unknown-cost sales are shown as "about". |

## Estimates that are not accounting figures

| Screen | What it calculates | Note |
|---|---|---|
| Listing draft, "Estimated profit, before shipping" | asking price - estimated fees - item cost | Forward-looking |
| Live show break-even | The lowest price at which price - estimated fees - cost is not negative, searched to the cent | Uses the fee rates in Where I Sell. With no rates set, it ignores fees and says so. |
| Move It Along, "Ways to clear inventory" | Expected recovery from a markdown percent, a flat price, or donating, after estimated fees and shipping | Uses only items with a known cost for profit |
| Before I Buy | Expected margin before fees and shipping, and weeks to recover the money at the pace similar items sold | Needs at least 3 similar past sales for pace. Otherwise "Not enough history". |

## What to review with an accountant

1. **The inventory method.** Specific identification of each item's cost. Confirm it suits the business and how it should be reported.
2. **What goes into item cost.** The app includes shipping and tax paid on a purchase, less discounts, in the cost of the items. Confirm that treatment.
3. **Unknown and best-guess costs.** How to treat sold items whose cost is unknown or estimated at year end.
4. **Sales tax.** The app does not track sales tax collected or remitted by marketplaces.
5. **Returns.** A fully refunded, restocked item goes back to inventory at its cost. Fees kept by the marketplace and return shipping stay as costs of that sale.
6. **Timing.** Sales are counted on the sale date, not the payout date. Expenses are counted on the date entered. Confirm against the business's accounting basis.
7. **Fees.** Estimated fees should be replaced with real ones (import the marketplace report) before period-end figures are used.
8. **Expense categories.** Whether the app's categories map to what the tax return needs, including equipment.
9. **Owner money.** Contributions and withdrawals are tracked only as cash movement.
10. **Donated and disposed items.** The app records the status change and keeps the cost on the item. It does not book a write-off.
11. **Receivables.** "Marketplaces still owe me" is an estimate, not a reconciled balance.
12. **Records.** Receipt files are stored in the app but are not included in any export. Keep originals. See [09 Backup and recovery](09-backup-and-recovery.md).

Accountant-ready files: More, Money, Reports has CSV exports for sales, refunds, purchases, expenses, payouts, owner money, bank lines, inventory value and the change history, and one zip of everything with a read-me. Give your accountant the Accountant role with **Can see money** on. They can read everything and change nothing.
