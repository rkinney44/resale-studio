# Financial calculations

For Kaitlyn and her accountant. Every money figure in the app, with its formula and three worked months.

**These are management reports. They are not audited financial statements and they are not tax advice.** The app states no tax law anywhere. Review the method with a qualified accountant before using any figure for taxes or lending. Reports in the app say "Management report, not reviewed by an accountant" until you record that review under Money, Method.

**Status: Tested** in software. The formulas below are the ones in `src/server/reports.ts`, `src/server/core.ts` and the `v_sale_profit` view (`supabase/migrations/0210_ledger.sql`). The three worked months at the end are the datasets in `tests/ledger.test.ts`; every figure in them was worked out by hand first and the test asserts each one. Nothing here has been checked against a real marketplace statement, a real bank file or a real tax filing.

## Ground rules

| Rule | Detail |
|---|---|
| Whole cents | All money is stored and calculated as whole cents. No rounding drift. |
| Unknown is not zero | An unknown cost or amount is stored as empty and shown as "Unknown". It is never added in as $0. Totals show the known part and count the unknown part separately. |
| One definition of profit | Home, Money, reports and exports all use the same calculation, so they agree. |
| Nothing is dropped or guessed | A transaction the app can't classify goes to the review list (Money, Review list) and is in no total until a person decides what it is. |
| Canceled (undone) sales | Left out of every figure. The record and its history are kept. |
| Business day | Days, weeks, months and every date on screen use the business time zone (America/Chicago unless changed in Settings), wherever the server runs. |
| Which period something belongs to | A sale: its sale date. A refund: the period of the sale it belongs to. A tip or adjustment: its own date. A write-off, expense, payout or tax payment: its own date. |

## How sure is a profit figure?

Every profit figure carries one of three labels. The words are shown, not only a color.

| Label | Means | Caused by |
|---|---|---|
| **Verified** | Every record behind it is known and actual | none of the below |
| **Estimated** | Everything is recorded, but some of it is an estimate | a sold item with a best-guess cost; a sale whose fees are still an estimate; a written-off item with a best-guess cost |
| **Incomplete** | Something is missing, so the figure will change | a sold item with no known cost; a sale not yet matched to its physical item; a written-off item with no known cost; anything waiting in the review list (bank-only review items don't count: they can't change profit) |

The reasons are listed next to the label, for example "1 sold item has no known cost yet, so profit is overstated". The per-marketplace, per-supplier, per-brand, per-category and per-show tables carry the same label per row (the review list is counted at the report level only, because an unclassified row belongs to no group yet).

## Cost of goods method: specific identification

Each physical item carries its own cost. When that item sells, that item's cost is the cost of goods for the sale. There is no FIFO, LIFO or averaging. This is the only method the app supports.

- Buying inventory is not an expense. It becomes cost of goods only when the item sells, or "inventory written off" when it leaves another way.
- If you correct an item's cost later, including after it sold, the sale (and a write-off) of that item follows. The change history keeps the old value, the new value, who changed it and the reason typed.

## Purchases and item cost

| Figure | Formula |
|---|---|
| Total paid for a purchase | items + shipping + tax - discounts. If the items amount is unknown, the total is unknown. |
| Item cost, split evenly | Total divided by the number of items. Leftover cents are handed out one at a time, so the shares add up to the total exactly. |
| Item cost, by retail price | Total shared in proportion to each item's retail price, same leftover-cent rule. If any item has no retail price, it falls back to an even split and says so. |
| Item cost, by hand | What you type per item. A by-hand cost is taken out of the total first, and the rest is split among the other items. By-hand costs that add up to more than the total are refused. |

Correcting a purchase (any amount or date, with a reason) re-spreads its cost over its items, and sales already recorded follow. A purchase can be deleted only when it has no items in it.

## Entries added from a file

**Add from a file** (`/inbox`, `src/server/inbox.ts`) never computes money of its own. Each saved entry goes through the same function as the screen it stands for, so every formula on this page applies unchanged:

| Entry | Written by | Notes |
|---|---|---|
| Purchase | `purchases.verifyReceipt` (which calls `createPurchase`) | Same "items + shipping + tax - discounts = total" check, to the cent. Unknown cost stays NULL. The file becomes the purchase's receipt. |
| Expense | `accounting.createExpense` | The file is linked as the expense's document. |
| Payout, owner money, sales tax payment | `createPayout`, `createOwnerEntry`, `createTaxRemittance` | |
| Sale | `core.recordSale` | Bound to a unit only when exactly one available unit matches by item number or exact title. Several identical units: recorded with no unit (cost unknown until it is scanned at packing). No match: not recorded; a Needs Review item is raised instead. Fees are recorded as actual fees only when she confirms they are printed on the document; otherwise the usual estimate from the marketplace's fee settings applies and the sale is marked as estimated. Sales tax not on the document is stored as unknown (NULL), not 0. |
| Refund | `core.recordRefund` | Matched by order number, then by an exact buyer-paid amount within 120 days before the refund date. More than one candidate, or none: not recorded; a Needs Review item is raised. No restock unless ticked. |
| Bank statement, Whatnot report, CSV import | The existing importers, unchanged | The inbox only hands the stored file to the importer's preview. |

AI readings are stored only as suggestions on the inbox entry. No amount is ever taken from AI without a person saving it, and the AI is told to copy printed amounts only, never to add them up.

## Per sale

| Figure | Formula |
|---|---|
| Money kept from the buyer | price - discount + shipping the buyer paid - refunds |
| Fees | marketplace fee + payment fee - fees the marketplace gave back on a refund |
| Shipping I paid | shipping label + return shipping |
| Cost of the item | The item's cost. **Unknown** if the item's cost is unknown, or if the sale has not been matched to its physical item yet. **Zero** if the sale was fully refunded and the item went back into stock, because the cost went back to inventory. |
| Profit on the sale | kept - fees - shipping - cost of the item. **Blank** when the cost is unknown. |
| Sales tax collected | Recorded beside the sale. Not in the price, not in "kept", not in profit. Empty means unknown, not zero. |

**Estimated fees.** A sale recorded without typed fees gets an estimate from the rates under Where I Sell and is marked "fees estimated". Typing a fee later (Correct this sale) makes the fees actual. While fees are still an estimate, changing the price or the marketplace works the estimate out again.

**Sales waiting for their item.** When several identical items could be the one that sold, the app does not pick one. The sale is recorded with its money, no item is touched, and the real item is tied to the order when it is scanned at picking. Until then the sale's price is counted, its cost is unknown, and reports are marked incomplete with "N sold units not yet matched to a physical item".

**Refunds.** A refund lowers "kept" on its sale. It can never exceed what the buyer paid. A full refund with the item back on the shelf sets the sale's item cost to zero. A refund can be corrected or taken back (with a reason); taking back a refund that restocked an item is refused once that item has sold again.

## For a period

From `reports.summary`.

| Line | Formula |
|---|---|
| Sales at the price sold | sum of prices |
| Discounts, shipping buyers paid, refunds | sums |
| Tips | tips dated in the period |
| **Revenue (money kept from buyers)** | price - discounts + shipping buyers paid - refunds + tips |
| Cost of the items sold | sum of known item costs. Sales with unknown cost are counted, not valued. |
| **Gross profit** | revenue - known cost of items sold. Overstated while any cost is unknown. |
| Fees | sale fees - fee adjustments (a fee credit lowers fees, an extra fee charge raises them) |
| Shipping I paid | sale shipping - shipping and carrier adjustments (a credit lowers it, an extra carrier charge raises it) |
| Other adjustments | marketplace amounts filed as "something else"; their own line |
| **Profit from selling (contribution)** | gross profit - fees - shipping I paid + other adjustments |
| **Inventory written off** | cost of items donated, thrown away, damaged beyond sale, or lost in the period. Known costs are summed; items with no known cost are counted, never valued at $0. |
| Business expenses | expenses dated in the period |
| **Operating profit** | profit from selling - inventory written off (known cost) - business expenses |

Adjustments are entered signed from your side: a plus is money to you, a minus is money taken from you.

## Three things that are not the same: earned, paid out, cash

1. **Earned from selling**: the table above, counted on sale dates. Earned whether or not the money has reached you.
2. **Paid out by marketplaces**: a payout is a marketplace sending money for sales already counted. It is never income again. For each marketplace:
   - earned there = (kept - fees - shipping) for its sales + its tips and adjustments
   - owed at the start of a period = everything earned before it - everything paid out before it
   - owed at the end = owed at the start + earned in the period - paid out in the period
   - still owed today = everything earned - everything paid out
   These are estimates. Marketplaces hold money back and time payouts their own way, and sales tax a marketplace passes through is not included.
3. **Cash that moved** (`reports.cashSummary`): net cash movement = payouts received - purchases paid - expenses + your own money in - your own money out. Purchases with an unknown amount are counted separately. Money collected straight from buyers (in-person and direct sales, with their sales tax) and sales tax you sent in are shown beside it and kept out of that total, so a deposit you also record as a payout is not counted twice. A second line shows the total including them. This is recorded cash, not a bank balance.

## Sales tax

Sales tax collected from buyers is never revenue. It is tracked like money held for someone else:

- collected in a period = sales tax on the period's sales - sales tax handed back on refunds
- tax you may owe (running total, all time) = sales tax collected on sales where the marketplace does **not** send it in for you - what you have sent in yourself
- sales with no tax amount recorded are counted as "unknown", never as zero

Whether a marketplace collects and sends in sales tax for you is a question for your accountant. The app only records your answer, per marketplace, and leaves those sales out of the "may owe" total. Sending tax in is not a business expense and does not change profit.

## Inventory value

Sum of known costs of items on hand today (in stock, being processed, listed, on hold, returned), plus a separate count of on-hand items with unknown cost. Written-off, damaged, donated, thrown-away, lost and sold items are not inventory. An item that was written off and turns up again stops being written off automatically, so its cost is never counted twice.

Items that were marked donated or thrown away before write-offs existed are **not** given a write-off automatically. They are listed under Money, Written off, for you to confirm one by one with the real date.

## Bank matching

A bank line is matched to one record (a purchase, expense, payout, your own money, a refund to a buyer, or sales tax sent in). One record can be matched by one bank line only, unless you choose "split across several lines", in which case the lines must add up to the record exactly. A line going the wrong direction is refused. A line whose amount differs from the record needs a typed reason, which is kept. A bank line that matches one you already have on account, date, amount and description but arrives with a different bank id is held in the review list as a probable duplicate: not imported, not silently skipped.

## Worked month 1: January 2026

Mixed marketplace and in-person sales, a partial refund, a full return, a tip, a carrier charge, a fee credit, two write-offs, sales tax, an estimated fee corrected, a refund entered by mistake and reversed, and one sale that waits for its item to be scanned.

Buying: 6 dresses for $120.00 + $12.00 shipping + $6.00 tax - $3.00 discount = **$135.00**, so **$22.50 each**. 2 scarves, cost unknown. 1 belt, best guess $5.00.

| Sale | Price | Disc. | Ship paid by buyer | Refund | Kept | Fees | Ship I paid | Item cost | Profit |
|---|---|---|---|---|---|---|---|---|---|
| S1 dress, Whatnot. $11.00 refunded, buyer keeps it, $0.88 of fees back | 60.00 | 5.00 | 6.00 | 11.00 | 50.00 | 4.88 + 2.07 - 0.88 = 6.07 | 5.50 | 22.50 | 15.93 |
| S2 dress, eBay | 45.00 | 0 | 0 | 0 | 45.00 | 3.60 + 1.61 = 5.21 | 4.25 | 22.50 | 13.04 |
| S3 dress, Whatnot. Full refund, back in stock, $2.40 of fees back, $5.00 return shipping | 30.00 | 0 | 0 | 30.00 | 0.00 | 2.40 + 1.17 - 2.40 = 1.17 | 5.00 | 0 (back in stock) | -6.17 |
| S4 scarf, in person | 20.00 | 0 | 0 | 0 | 20.00 | 0 | 0 | Unknown | blank |
| S5 belt, eBay. Fees estimated at 2.30 + 0.99, corrected to the real 2.45 + 0.97 | 18.00 | 0 | 5.00 | 0 | 23.00 | 3.42 | 4.80 | 5.00 (best guess) | 9.78 |
| S6 "a size M dress", Whatnot. Matched to a real dress when it was scanned | 55.00 | 0 | 0 | 0 | 55.00 | 4.40 + 1.90 = 6.30 | 0 | 22.50 | 26.20 |

Also: a $3.00 tip on S1; the carrier charged $2.37 more on S2's package; Whatnot gave a $0.50 fee credit; one dress was damaged beyond sale ($22.50) and one scarf was lost (cost unknown); expenses of $12.34 and $9.99.

| Line | Arithmetic | Result |
|---|---|---|
| Sales at the price sold | 60 + 45 + 30 + 20 + 18 + 55 | 228.00 |
| Discounts | | -5.00 |
| Shipping buyers paid | 6 + 5 | +11.00 |
| Refunds | 11 + 30 | -41.00 |
| Tips | | +3.00 |
| **Revenue** | 228 - 5 + 11 - 41 + 3 | **196.00** |
| Cost of items sold | 22.50 + 22.50 + 0 + 5.00 + 22.50 (S4 unknown, not included) | -72.50 |
| **Gross profit** | 196.00 - 72.50 | **123.50** |
| Fees | 6.07 + 5.21 + 1.17 + 0 + 3.42 + 6.30 = 22.17, less the 0.50 credit | -21.67 |
| Shipping I paid | 5.50 + 4.25 + 5.00 + 0 + 4.80 + 0 = 19.55, plus the 2.37 carrier charge | -21.92 |
| **Profit from selling** | 123.50 - 21.67 - 21.92 | **79.91** |
| Inventory written off | the damaged dress; the lost scarf is counted as 1 item with cost unknown | -22.50 |
| Expenses | 12.34 + 9.99 | -22.33 |
| **Operating profit** | 79.91 - 22.50 - 22.33 | **35.08** |

Label: **Incomplete**. "1 sold item has no known cost yet, so profit is overstated"; "1 written-off item has no known cost"; "1 sold item uses an estimated cost". Before S6's dress was scanned it also said "1 sold unit not yet matched to a physical item", and revenue already included its $55.00.

By where it sold:

| | Revenue | Item cost | Fees | Ship I paid | Profit from selling |
|---|---|---|---|---|---|
| Whatnot | 50 + 0 + 55 + 3 tip = 108.00 | 45.00 | 6.07 + 1.17 + 6.30 - 0.50 = 13.04 | 10.50 | 39.46 |
| eBay | 45 + 23 = 68.00 | 27.50 | 5.21 + 3.42 = 8.63 | 4.25 + 4.80 + 2.37 = 11.42 | 20.45 |
| Not recorded | 20.00 | unknown | 0 | 0 | 20.00 |
| Total | 196.00 | 72.50 | 21.67 | 21.92 | 79.91 |

Earned, paid out, still owed: Whatnot earned (50 - 6.07 - 5.50) + (0 - 1.17 - 5.00) + (55 - 6.30) + 3.00 + 0.50 = **84.46**, paid out 80.00, owes **4.46**. eBay earned (45 - 5.21 - 4.25) + (23 - 3.42 - 4.80) - 2.37 = **47.95**, paid out 30.00, owes **17.95**.

Sales tax: S1 $3.96 (marked: Whatnot sends it in), S2 $3.15, S3 $1.80 collected and $1.80 handed back, S4 $1.40. Collected 3.96 + 3.15 + 0 + 1.40 = **8.51**. Whatnot handles 3.96. May owe 3.15 + 1.40 = **4.55**. She sent in 2.00, so the running total is **2.55**. Revenue is 196.00 either way.

Cash: payouts 110.00 - inventory 135.00 - expenses 22.33 = **-47.33** (plus one purchase with an unknown amount). Collected straight from the in-person buyer: 20.00 + 1.40 tax = 21.40. Including that and the 2.00 of tax sent in: -47.33 + 21.40 - 2.00 = **-27.93**.

Inventory afterwards: 2 dresses on hand, $45.00.

## Worked month 2: February 2026

Corrections. A purchase amount, a sale price, a fee, a refund and an item's cost are all corrected after the fact; one sale is undone; one item on hold is sold with an explicit override; one sale of an item that doesn't exist is recorded, sent to the review list and then undone; two rows from a marketplace file wait in the review list until she decides.

Buying: 4 jackets for $100.00, so $25.00 each. Corrected: $8.00 of shipping was missed, so $108.00 and $27.00 each. Later jacket 3's real cost turns out to be $30.00: it is set by hand, and the remaining 108.00 - 30.00 = 78.00 is spread over the other three, **$26.00 each**. The sales already recorded follow.

| Sale | Price | Ship paid by buyer | Refund | Kept | Fees | Ship I paid | Item cost | Profit |
|---|---|---|---|---|---|---|---|---|
| S1 jacket, eBay. Typed as 80.00, corrected to 70.00; fee corrected from 8.00 to 7.00 | 70.00 | 9.00 | 0 | 79.00 | 7.00 + 2.62 = 9.62 | 11.00 | 26.00 | 32.38 |
| S2 jacket, Whatnot, estimated fees (8% of 60 = 4.80; 2.9% of 60 + 0.30 = 2.04). Refund typed as 10.00, corrected to 15.00 with 1.20 of fees back | 60.00 | 0 | 15.00 | 45.00 | 4.80 + 2.04 - 1.20 = 5.64 | 0 | 26.00 | 13.36 |
| S3 jacket, in person | 50.00 | 0 | 0 | 50.00 | 0 | 0 | 30.00 | 20.00 |
| S5 jacket, eBay. It was on hold; sold with an explicit override | 40.00 | 0 | 0 | 40.00 | 4.00 + 1.46 = 5.46 | 0 | 26.00 | 8.54 |

Not counted: a mis-tapped sale that was undone, and the sale of a fifth jacket that doesn't exist (recorded as "oversold", then undone). From the review list: a $2.50 tip (recorded as a tip) and a $15.00 promotion charge (recorded as an advertising expense).

| Line | Arithmetic | Result |
|---|---|---|
| Sales at the price sold | 70 + 60 + 50 + 40 | 220.00 |
| Shipping buyers paid | | +9.00 |
| Refunds | | -15.00 |
| Tips | | +2.50 |
| **Revenue** | 220 + 9 - 15 + 2.50 | **216.50** |
| Cost of items sold | 26 + 26 + 30 + 26 (the whole purchase) | -108.00 |
| **Gross profit** | | **108.50** |
| Fees | 9.62 + 5.64 + 0 + 5.46 | -20.72 |
| Shipping I paid | | -11.00 |
| **Profit from selling** | 108.50 - 20.72 - 11.00 | **76.78** |
| Inventory written off | one entered on the wrong item and undone | 0 |
| Expenses | | -15.00 |
| **Operating profit** | 76.78 - 15.00 | **61.78** |

Label: **Estimated**. "1 sale uses estimated marketplace fees". While the oversold sale and the file rows were open it was Incomplete.

By where it sold: eBay 119.00 - 52.00 - 15.08 - 11.00 = **40.92**. Whatnot (45.00 + 2.50) - 26.00 - 5.64 = **15.86**. Not recorded 50.00 - 30.00 = **20.00**. Total 76.78.

Owed, carried forward from January: Whatnot 4.46 at the start + (45 - 5.64) + 2.50 = 41.86 earned, nothing paid, **46.32** at the end. eBay 17.95 at the start + (79 - 9.62 - 11) + (40 - 5.46) = 92.92 earned, **110.87** at the end.

## Worked month 3: March 2026

Identical items matched by scanning, sales tax with and without the marketplace sending it in, and the bank file.

Buying: 3 tees (two size S, one size M), "about $30.00, best guess", so **$10.00 each, estimated**.

Two size S tees sell, one on Whatnot and one on eBay. Neither sale picks a tee. A third sale of size S is refused because none are left. At packing, scanning the size M tee for a size S order is refused; overriding it raises a review item, and it can be taken back off the order before shipping. Each sale ends up tied to the tee that was really scanned.

| Sale | Price | Ship paid by buyer | Refund | Kept | Fees | Ship I paid | Item cost | Profit |
|---|---|---|---|---|---|---|---|---|
| S1 size S tee, Whatnot | 25.00 | 4.00 | 0 | 29.00 | 2.00 + 1.03 = 3.03 | 3.50 | 10.00 est. | 12.47 |
| S2 size S tee, eBay | 24.00 | 0 | 0 | 24.00 | 2.40 + 1.00 = 3.40 | 0 | 10.00 est. | 10.60 |
| S3 size M tee, in person, $5.00 refunded | 20.00 | 0 | 5.00 | 15.00 | 0 | 0 | 10.00 est. | 5.00 |

| Line | Arithmetic | Result |
|---|---|---|
| **Revenue** | 69.00 + 4.00 - 5.00 | **68.00** |
| Cost of items sold | 3 x 10.00 | -30.00 |
| **Gross profit** | | **38.00** |
| Fees | 3.03 + 3.40 | -6.43 |
| Shipping I paid | | -3.50 |
| **Profit from selling** | 38.00 - 6.43 - 3.50 | **28.07** |
| Expenses | a label printer | -50.00 |
| **Operating profit** | 28.07 - 50.00 | **-21.93** |

Label: **Estimated**. "3 sold items use an estimated cost".

By where it sold: Whatnot 12.47 + eBay 10.60 + not recorded 5.00 = 28.07.

Sales tax: S1 $1.74 (Whatnot sends it in), S2 $1.68, S3 not recorded (unknown, not zero). March: collected 3.42, Whatnot handles 1.74, may owe 1.68, 1 sale unknown. Running total she may owe: January 4.55 + March 1.68 = 6.23, less 2.00 sent in = **4.23**.

Bank file, same month: a $20.00 deposit is matched to the $20.00 Whatnot payout, and a second $20.00 line cannot claim the same payout. The $50.00 printer was paid as $30.00 + $20.00: one line alone is refused ("$30.00 but the record is $50.00"), $30.00 + $5.00 is refused as a split ("add up to $35.00"), $30.00 + $20.00 is accepted as a split. A deposit cannot be matched to an expense. The $5.00 sent back to the in-person buyer is matched to its refund. When the bank's file is exported again with different ids, the three repeated lines go to the review list and only the one new line is added.

Across the three months: revenue 196.00 + 216.50 + 68.00 = 480.50; profit from selling 79.91 + 76.78 + 28.07 = 184.76; operating profit 35.08 + 61.78 - 21.93 = 74.93.

## What the app does not do

- It states no tax law and files nothing. Sales tax is counted, not interpreted.
- It does not know a marketplace's real payout schedule or holds; "still owed" is an estimate.
- It has no accrual entries, depreciation or inventory method other than specific identification.
- Cash figures are recorded cash movements, not a bank balance.
