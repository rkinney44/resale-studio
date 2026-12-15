# Data import and export

For Kaitlyn and Rob. Everything here is under **More, Import & Export** unless noted.

**Status:** import and export logic is **Tested** (`tests/imports.test.ts`, `tests/exports.test.ts`, `tests/accounting.test.ts`, `tests/whatnot.test.ts`). The import screens load in the browser test. Clicking through a whole import in a browser, and any import or export on the live site, are **Built, not yet run**.

## Templates

Download a blank template from the import screen, or directly:

| Template | File | Used for |
|---|---|---|
| Inventory | `public/templates/inventory-template.csv` (served at `/templates/inventory-template.csv`) | Items you already own |
| Purchases | `public/templates/purchases-template.csv` | Hauls and orders you bought |
| Sales | `public/templates/sales-template.csv` | Sales from any marketplace, including old Vinted sales |

Each template has example rows. Delete them before importing your own data. You do not have to use the templates. Any CSV works: the import screen matches your column headings to the app's fields, and you can correct every match.

For Whatnot's own sales report, use the Whatnot page instead. See [07 Marketplaces and Whatnot](07-marketplaces-and-whatnot.md). For bank and card files, use More, Money, Bank and card.

## Column meanings

### Inventory

| Column | Meaning | Required |
|---|---|---|
| `item_number` | Only if the item already wears a label, like `ITM-000245`. Blank gets a new number. | No |
| `product name` | What it is | Yes |
| `brand`, `model`, `category`, `subcategory` | Product details. Rows with the same brand, name and model share one product. | No |
| `upc` | The manufacturer barcode | No |
| `size`, `color` | Rows with the same size and color of a product share one size and color record | No |
| `condition` | New with tags, new without tags, like new, good, fair, poor, or for parts | No |
| `defects` | Flaws | No |
| `shelf` | A shelf or bin code like `A-03-02` | No |
| `purchase number` | Like `LOT-000012`, from the Purchases screen | No |
| `quantity` | Makes that many separate items, each with its own number. Blank means 1. | No |
| `cost` | What each one cost. Blank means not known yet. | No |
| `notes` | Anything | No |
| `external key` | Your own unique ID for the row, if your spreadsheet has one. Stops the same row importing twice. | No |

### Purchases

| Column | Meaning |
|---|---|
| `supplier` | Who you bought from |
| `date` | Date bought |
| `merchandise` | What the goods themselves cost. Blank means not known yet. |
| `shipping`, `tax`, `discounts` | Added to and taken off the total |
| `quantity` | How many pieces |
| `payment method` | Paid with |
| `notes` | Anything |
| `order number` | Order or receipt number. Stops the same purchase importing twice. Also saved in the notes. |

### Sales

| Column | Meaning | Required |
|---|---|---|
| `item number` | The item that sold | Yes |
| `sold date` | Date sold | Yes |
| `price` | Sale price | Yes |
| `discount` | Discount you gave | No |
| `shipping charged` | Shipping the buyer paid | No |
| `marketplace fee`, `processing fee` | Real fees. Blank means the app estimates them from Where I Sell and marks them as estimates. | No |
| `shipping cost` | Shipping you paid | No |
| `where sold` | Whatnot, eBay, Poshmark and so on. Or choose one place for the whole file on the import screen. | No |
| `order number` | Stops the same sale importing twice | No |
| `buyer` | Buyer name | No |

## Rules

| Rule | Detail |
|---|---|
| Blank cost stays unknown | An empty cost cell is stored as unknown. It is never turned into $0. Same for a purchase's merchandise amount. |
| Zero must be confirmed | A typed `0` in a cost column is a row error unless you tick **Zero means free**. This stops an accidental 0 from hiding a missing cost. |
| Money format | `$1,234.50`, `1234.5` and `12` are all accepted. Negative amounts are a row error. |
| Date format | `YYYY-MM-DD`, `M/D/YYYY` or `M/D/YY`. Slash dates are read month first (US style) unless you choose "Day first" on the column screen. A date that cannot be month first, like `25/3/2026`, is a row error. It is never silently swapped. Two-digit years mean 20xx. |
| Size limits | 5,000 rows and about 4 MB per file. Split bigger files. |
| Bad rows do not block good rows | Each row is saved on its own. Rows with problems are listed with their spreadsheet row number, and you can download that list. |
| Preview first | The flow is: choose file, see the first rows, match columns, check (changes nothing), import, results. |
| Item numbers | A number that belongs to a printed blank label is attached to it. A number already in use is a row error. A new number is claimed, and the counter moves past it so it is never handed out again. A number more than 100,000 past the newest is a row error (typo guard). A row with a number must have quantity 1. |
| Unknown shelf | A row error, unless you tick **Create missing shelves** |
| Who can set costs | Only an owner, or a partner with money access. For anyone else the cost column is ignored on the server. |
| Sales | Every imported sale goes through the same checks as a sale typed by hand. An item that is unknown or already sold is a row error. Tick "These orders have already shipped" for old sales so they stay out of the packing list. |

## Importing the same thing twice (idempotency)

Importing the same file again adds nothing. The app recognizes what it has already imported:

| Import | How a repeat is recognized |
|---|---|
| Any file | The same file (byte for byte) triggers a warning with a tick box before it checks anything |
| Inventory | Your own row ID if you mapped one. Otherwise the item number. Otherwise the row's contents plus its position among identical rows. |
| Purchases | Supplier plus order number. Otherwise the row's contents. |
| Sales | The place sold, plus order number and item number (or item number and date when there is no order number) |
| Bank and card lines | The bank's own transaction ID if the file has one. Otherwise account, date, amount, description and its position among identical lines in that file. |
| Whatnot sales report | Order ID plus Whatnot's ledger transaction ID |
| Whatnot payouts | The payout number if the file has one, otherwise the row's contents |

One consequence to know: an inventory or purchase row with no ID that is exactly the same as a row imported before, in any file, is treated as already imported. To add a second batch of truly identical rows, change the notes or add a row ID.

## Rollback and its limits

Open the import under **Import history** and tap **Roll back**. Owner or partner only (money imports also need money access).

Rollback is all or nothing. If anything blocks it, nothing changes and the screen lists what is in the way.

| Import | Blocked when | What rollback does | What it leaves behind |
|---|---|---|---|
| Inventory | Any item from it has a sale, a photo, a listing, a move after the import, or a status other than in stock | Items become "removed" and lose their shelf | Their numbers are retired and never reused, including blank labels the import attached. Products, sizes, colors and shelves the import created stay. |
| Purchases | Any purchase from it has items or a receipt attached | The purchases are deleted | Suppliers stay |
| Sales | Any sale from it has a refund | Sales are canceled, items go back to their earlier status, and orders the import created are deleted if nothing else is on them | **Listings are not put back, and "take this listing down" to-dos the sales created are not removed.** Fix those by hand. |

After a rollback the file can be imported again.

Not covered by rollback: bank and card imports (unmatch or ignore lines one at a time instead), and the Whatnot sales and payout imports.

## Every export, and who can run it

| Export | Where | What you get | Who |
|---|---|---|---|
| Inventory spreadsheet | Import & Export, **Download inventory** | One row per item. Filters: status, shelf, purchase, item range. Cost columns only for people with money access, and "Without costs" removes them for anyone. | Owner, partner, inventory assistant, anyone with money access |
| Label spreadsheet | Import & Export, **Download label spreadsheet** | `item_number, barcode_value, name, size, color`. Never a cost. | Same |
| Shelf check | Import & Export: Items by shelf, Missing items, Movement history | Three CSVs | Same |
| Rows left out of an import | The import's result screen | Row number and problem for each | Whoever can see that import |
| Complete data download | Import & Export, **Download all my data** | A zip: one CSV per table, `manifest.json`, `restore.sql` | Owner, partner, anyone with money access. Only the **owner's** download is complete. Others get what they may read, and the manifest says `"complete": false`. |
| Photo backup | Import & Export, **Photo backup** | Zips of original photos in parts (about 150 MB or 250 photos each), each with a `photos.csv` index | Owner, partner, inventory assistant, anyone with money access |
| Money files | Money, Reports, export links | CSV for sales, refunds, purchases, expenses, payouts, owner money, bank lines, inventory value, change history. "Everything" is one zip with a read-me. | Anyone with money access |
| Label PDFs and label CSV | Labels | Print-ready PDFs. CSV with `item_number, barcode_value, name, size, color, purchase`. | Any active team member |
| Whatnot listing file | Whatnot page | CSV in Whatnot's template layout | Owner, partner |
| Listing photo set | A listing, **Download photos** | Zip of that listing's original photos | Any active team member except accountant |

Good to know:

- Spreadsheet files meant for people (inventory, labels, shelf check, money files) open cleanly in Excel. Text that starts with `=`, `+` or `@` gets an apostrophe in front so a spreadsheet will not run it as a formula.
- In every export an unknown cost is an empty cell, not 0.
- The complete data download has no photos, no receipt files and no passwords. Photos are in the photo backup. **Receipt files are not in any export.** Only their records are. Keep your own copies of receipts.
- Each download is one request. Very large photo parts could time out on the live site. That has not been measured. If it happens, tell Rob (the part size can be lowered in `photoChunks` in `src/server/exports.ts`).
- Treat every export like bank statements. They hold private business records.

How to use the complete data download to rebuild the database is in [09 Backup and recovery](09-backup-and-recovery.md).
