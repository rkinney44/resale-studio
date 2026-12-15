# Marketplaces and Whatnot

For Kaitlyn and Rob.

**Status in one line:** the app is the record of what you own and what sold. It does **not** post, change or remove anything on any marketplace. Everything marketplace-facing is manual or by spreadsheet file. The Whatnot API client exists but has **never been called**, and a Whatnot listing file made by the app has **never been uploaded to Whatnot**.

| Piece | Status |
|---|---|
| Where I Sell, listing drafts, approval, take-down to-dos | Tested (logic). Screens load in the browser test. |
| Whatnot listing file (CSV) columns and values | Tested against Whatnot's own US template file, read 2026-12-15 |
| Whatnot accepting a file made by the app | Built, not yet run |
| Whatnot sales report import and show reconciliation | Tested with files built from Whatnot's documented columns. A real report file: Built, not yet run. |
| Whatnot payout file import | Tested as a generic import. Whatnot publishes no payout file layout that was found. |
| Whatnot API connection (Test connection, reading orders, shows, reports) | Built, not yet run |
| Sending anything to Whatnot through the API | Not built (functions exist, nothing calls them) |
| Any other marketplace connection | Not built. Manual and CSV only. |
| Scraping, bots, anything that hides commercial activity | Not built, on purpose |

## Where I Sell (channel management)

Open **More, Where I Sell**. The app starts with ten places: Whatnot, eBay, Poshmark, Mercari, Depop, Facebook Marketplace, Shopify, Direct sales, Consignment and Vinted (historical). You can add your own.

Every place starts with **no fees and no rules filled in**. The app does not ship with fee percentages or policy claims, because those change. You enter what you have confirmed on the marketplace's own pages.

| Field | What to enter | What the app does with it |
|---|---|---|
| Account status | Not set up, active, restricted, suspended, closed, historical | Drafts cannot be started for a place that is restricted, suspended, closed, not set up, historical or turned off. The reason is shown. |
| Turned on | Whether you sell there now | Only on, active places count for "Ready to list" |
| Fee rates | Marketplace fee percent, payment fee percent and fixed payment fee, from the marketplace's fee page | Used to **estimate** fees on a sale when you do not type the real ones. Estimates are always labeled. |
| "I checked these" | Tick when you have confirmed the fee numbers | Stops the "fees not set" notice, including for places with no fees |
| Commercial selling allowed, categories, photo rules, listing restrictions | Your notes from the marketplace's rules | Shown when you draft a listing. Photo rules can flag a draft that needs the item's own photos. |
| Several identical items in one listing | Yes, no, or not sure | A quantity listing needs this to be yes |
| Cross-listing allowed | Yes, no, or not sure | "No" on either place blocks listing the same item on both. "Not sure" gives a warning. |
| How you work with it | Manual, file, or API | A note only. It does not create a connection. |
| Last policy review date | When you last checked their rules | A gentle reminder when it is missing or older than 90 days |

Only an owner or partner can change these. Changes are recorded in the change history.

Fee percentages and marketplace policies are not stated in these docs. Check current terms on each marketplace.

## The manual workflow (any marketplace)

1. **Draft.** More, Listings, start a draft for an item and choose the place.
2. **Write and price.** Facts from the item show as "Verified by you". Price ideas come only from sold examples you enter, your own past sales of that product, or your own pricing rules. With none of those, the app gives no suggestion and says why.
3. **Approve.** A draft needs a title, a price, a place that is not blocked, and every AI-written field edited or confirmed.
4. **Post it yourself.** Copy the text and use **Download photos**. Post on the marketplace.
5. **Mark as listed.** Tap **I posted it. Mark as listed**, with the link if you like.
6. **When it sells,** record the sale (More, Sales, Record a sale) or import the marketplace's sales file.
7. **Take it down elsewhere.** If the item is still listed on another place, an urgent "Take these down now" to-do appears on Orders. Remove that listing on the marketplace, then tap **Done, I removed it**.

Listing one item in several places is allowed unless a place says no. The safety net is step 7: the app cannot remove a listing for you, so the to-do is urgent and also shows in Heads Up.

### Listings that cover several identical items

When one unit of a quantity listing sells (Tested: `tests/core.test.ts`, "asks her to lower the count elsewhere when one sells, and to take it down when the last one sells"):

- On the place where it sold, nothing is asked of you. That marketplace lowers its own count.
- On every other place where the same listing is live, you get an urgent to-do: "Lower the quantity on ... to N", or a take-down to-do when the last one sold.
- The app never changes the marketplace's count itself.

Note: an earlier builder note said quantity listings were not handled when a unit sells. The code in `src/server/core.ts` does handle it as described above. This has not been seen in a browser.

## The CSV workflow (any marketplace)

| Direction | How |
|---|---|
| Sales in | More, Import & Export, import Sales. Map the marketplace's columns to the app's fields. Leave fee columns unmapped if the file has none and fees are estimated. See [06 Data import and export](06-data-import-export.md). |
| Inventory out | More, Import & Export, Download inventory. A plain spreadsheet you can reshape for another site's bulk upload. |
| Old Vinted sales | Import Sales and choose Vinted (historical) for the whole file |

## Whatnot

Whatnot is the first marketplace with dedicated support. The Whatnot page is opened from a show ("Make the Whatnot listing file"), from Live Shows, or from Import & Export. It is not in the More menu.

### What Whatnot's API supports

Researched by the builder from Whatnot's official developer site on 2026-12-15 and recorded in `docs/_notes/whatnot.md`. Sources: https://developers.whatnot.com/ , https://developers.whatnot.com/getting-started/authentication , https://developers.whatnot.com/api-reference/openapi.json , https://developers.whatnot.com/reports , https://developers.whatnot.com/changelog (all read 2026-12-15).

The Seller API is a REST API that uses a personal access token created by the account owner in Whatnot's developer dashboard.

| Area | In Whatnot's docs? | Notes from the research |
|---|---|---|
| Products | Yes | Create, read, update, delete. The docs list refusals such as "seller not approved", so not every account can write. |
| Variants (size, color) | Yes | Up to 3 options per product. Variants are read and updated, not created one by one. |
| SKUs | Yes | Each variant has a SKU. Order items report the SKU sold. |
| Inventory quantities | Yes | Set or adjust, up to 10 variants per call |
| Buy It Now listings | Yes | |
| Auctions | Yes | Auctions sell only in shows |
| Draft listings | Partly | No separate draft resource. A new product is a draft until it is published. |
| Live shows | Partly | Read shows and show results, add or remove products. No endpoint creates or schedules a show. |
| Orders | Yes | List, read, cancel. Buyer details need extra approval from Whatnot. |
| Shipments | Yes | Read, generate a label, add tracking |
| Sales reporting | Yes | Request a Financial report as a CSV. Whatnot says financial data can lag by up to 24 hours. |
| Fees | Partly | Not on the order. Only in the Financial report CSV. |
| Payouts | **No** | Nothing about payouts appears in the docs or the API description |

Two open questions the research could not settle:

- **Whether Kaitlyn's seller account can use the API at all.** Whatnot's older developer site still says it is not accepting new applicants. The current site does not say that. This is unknown until she tries the connection steps below.
- **Plan terms, limits and fees.** Check current terms with Whatnot.

### What the app does with the API today

| Function | Status |
|---|---|
| "Test connection" on the Whatnot page | Built, not yet run |
| Reading products, orders, shows, show results, reports | Built, not yet run. No screen uses these yet beyond the test. |
| Creating products, setting quantities, publishing | Built as guarded functions that nothing calls. They also need `WHATNOT_LIVE_SYNC=enabled`. Treat as Not built. |
| Turning API orders into sales automatically | Not built. Orders carry no fees, so sales come from the Financial report file. |
| Shipments, labels, tracking, webhooks, payouts | Not built |

So today Whatnot works through files. A token is optional.

### Connection steps (optional)

1. On a computer, signed in to Whatnot as the account owner, open the developer dashboard's Personal access tokens tab (https://www.whatnot.com/dashboard/developer?tab=tokens). If that page is not available for the account, the API is not open to it yet. Keep using the files.
2. Generate a new token. Name it Resale Studio. Give it **read** permission for inventory, merchandising, orders, shows and reports. Leave every write permission off. Pick an expiration you are comfortable with.
3. Copy the token right away. Whatnot shows it once.
4. Rob: in Vercel, open the project's Environment Variables and add `WHATNOT_API_TOKEN` for Production with the token as the value. Redeploy.
5. In Resale Studio open the Whatnot page and tap **Test connection**. The result and time are saved and shown on the card.
6. Leave `WHATNOT_LIVE_SYNC` unset. Nothing in the app needs it.

Never paste the token into a chat, an email, the app or the code. If it leaks, open it in Whatnot's developer dashboard and regenerate or delete it. The old one stops working at once.

### The Whatnot listing file (CSV)

Made on the Whatnot page, for your inventory or for one show's lineup.

What was verified: the column names and the allowed values for Type, Hazmat, Category, Sub Category and Shipping Profile match Whatnot's own bulk-import template for the United States, read from the template file on 2026-12-15 (linked from https://help.whatnot.com/hc/en-us/articles/7440530071821).

Columns, in order: `Category, Sub Category, Title, Description, Quantity, Type, Price, Shipping Profile, Offerable, Hazmat, Condition, Cost Per Item, SKU, Image URL 1` to `Image URL 8`.

| How the app fills it | Detail |
|---|---|
| One-of-a-kind items | One row each. SKU is the item number. Quantity 1. |
| Identical items ("Combine") | One row per product, size, color and condition, with a quantity. The template has no size or color columns, so each size and color is its own row. |
| Price | Auction: the show's starting bid, else the default you type, else blank. Buy It Now: hoped-for price, else listing price, else the product's suggested price, else your default, else blank. A blank price is reported. It is never invented. |
| Cost Per Item | Always blank. Your costs stay private. |
| Image URL columns | Always blank. Your photos are private, and Whatnot needs public links. Add photos on Whatnot. |
| Show files | Titles start with the label number (`#12 ...`) so Whatnot's report can be matched back to the item |
| Condition | Filled for fashion categories (women's, men's, kids, bags and accessories, jewelry, sneakers). Elsewhere left blank with a warning. |

Per Whatnot's help article (as recorded in the builder's notes): imports are done on whatnot.com on a computer, inventory imports arrive as drafts, a show import creates temporary listings, each listing needs an image before publishing, and **uploading the same file twice creates duplicates on Whatnot**.

If Whatnot changes its template, upload the new template on the Whatnot page. The app follows its columns and stops calling the file "officially verified".

Not documented by Whatnot, as far as the research found: maximum rows per file, title and description length limits, whether auction prices must be whole dollars. Only the US template was read.

**First real use:** upload a file with two or three items to Whatnot first. Check how they arrive before uploading a full show.

### Whatnot sales report import

On the Whatnot page (owner or partner with money access).

1. Download the Financial report from Whatnot.
2. Upload it. The app recognizes Whatnot's documented columns. You see a preview that changes nothing.
3. Each row is matched to an item in this order: your manual match, item number in the SKU, product and size SKU (oldest on-shelf units first), then show label number when a show is chosen.
4. Import. Sales are created with the **real fees from the file**. Rows that match nothing are left for you to match by hand.

Rules: importing the same file again creates nothing. Only earnings rows are treated as sales. Refund, tip, shipping-charge and carrier-adjustment rows are skipped, so record refunds by hand on the sale.

Caution: this was tested with files built from Whatnot's published column list, not with a real file. Signs of fee columns, date formats, and how shipping is reported are unconfirmed. On the first real file, check three or four sales by hand against Whatnot.

### Payouts

Whatnot's API has no payouts, and no official payout file layout was found. Record payouts by hand under More, Money, Payouts, or import any payout spreadsheet on the Whatnot page by choosing its date and amount columns. Recording a payout never adds to sales.

### Live show reconciliation

1. **Before:** build the lineup in Live Shows. Print show labels. Make the Whatnot listing file for the show, so titles carry the label numbers.
2. **During:** record each winning price on the show screen. The sale is created right away with **estimated** fees, so the item cannot sell twice. A partner without money access can still run the show: the item is held and the owner records the sales afterwards with "Record sales taken during the show".
3. **After:** end the show. Unsold items return to available inventory.
4. **Reconcile:** on the show page use **Match with Whatnot's numbers** and upload the Financial report for the show's date.
   - Sales you recorded get their real fees, shipping and order numbers. Nothing is counted twice. Running it twice changes nothing more.
   - The sold price you entered is **never changed**. If Whatnot's price differs, the difference is listed for you to fix by hand.
   - When Whatnot put several items in one order, the app moves them onto one order.
5. **Close out:** pack the orders, check "How the show did", and mark the show finished. Until fees are real and costs are known, the show's profit says "Provisional" and lists why.

Undoing a sale during a show puts the item, its order and its listings back, including listings on other places that were flagged for take-down (Tested: `tests/core.test.ts`, "undoing a sale puts the item, order and listings back").
