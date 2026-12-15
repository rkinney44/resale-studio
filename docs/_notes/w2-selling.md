# Wave 2: selling (orders, holds, what's available, listings to update, listing prep)

Status in one line: every server function below is **Tested** against a real Postgres as real users under row level security. Every page, client component and server action wrapper is **Built, not yet run**: they typecheck and lint clean but no page was rendered or clicked in this pass (`next dev` and `next build` are not allowed here).

Labels used: **Tested** (run here), **Built, not yet run**, **Not built**.

## What changed (files)

| File | Change |
|---|---|
| `supabase/migrations/0240_selling.sql` | New. See "Schema" below. Run twice on a scratch database before saving; applied to `resale_dev`. |
| `src/server/orders.ts` | Order corrections, order history, add/remove an item, holds with reason/until/history, hold gate on every sale in this module, natural bin sort, lines that have no item chosen yet, `cancelOrder` now goes through `core.cancelSale`. |
| `src/server/listings.ts` | Queue paged in the database, per-listing details, draft next/previous, listing to-dos for holds, fix-up after a sale is undone, the update inbox, What's Available, returns inspection. |
| `src/server/channels.ts` | `listingSync(channel)`: the automatic-or-by-hand answer. |
| `src/app/(app)/orders/**` | Inbox on top of `/orders`; order page: fix details, move back a step, take an item off, add an item, Changes history, label upload through the large-upload path; holds page with reason and end date; new order refuses held items unless "Sell it anyway" with a typed reason. New `_components/deadline.tsx` and `_components/update-inbox.tsx`. |
| `src/app/(app)/listings/**` | `/listings` paged and searchable; new `/listings/tasks`; editor with per-listing details, sticky save bar, previous/next draft, "Use this price" that keeps unsaved text; pricing rules can be edited. New `_pager.tsx`. |
| `src/app/(app)/channels/**` | "You update this one by hand" on the list and on each place. Dates use the business time zone. |
| `src/app/(app)/stock/**` | New: `/stock`, `/stock/items`, `/stock/returns`, `actions.ts`. |
| `src/app/api/orders/[id]/label/route.ts` | `POST` removed (now `uploadLabelAction`). `GET` print route unchanged. |
| `tests/orders.test.ts`, `tests/listings.test.ts` | 39 tests before, 67 now. One existing test changed: see below. |

### Routes

| Route | What | Who |
|---|---|---|
| `/stock` | What's Available: per product and size/color, available, listed by marketplace, not listed, on hold, sold waiting to ship, sold with no exact item chosen, shipped, returned, damaged, missing. Search, filters, marketplace filter and paging are all done by the database. No money. | any active user |
| `/stock/items?product=&variant=&show=` | The individual items behind one row, each with its hold and every open listing it is part of. `product=none` is items not matched to a product. | any active user |
| `/stock/returns` | Inspection: back in stock, back in stock with a new condition and flaws, mark damaged; link to the item page for a write-off. Second tab for damaged items (mended: back in stock). | read: all; act: owner, partner, inventory assistant |
| `/listings/tasks` | Listings to update now, grouped by marketplace. Also shown on top of `/orders`, and linked from `/listings` and `/stock`. | read: all; Done: owner, partner, fulfillment assistant (price changes: owner, partner) |

### Server functions added

`orders.ts`: `updateOrderDetails`, `stepsBack`, `stepBackOrder`, `removeOrderItem`, `addOrderItem`, `orderHistory`, `describeOrderChange`, `endOfBusinessDay`, `activeHold`, `holdsFor`, `describeHold`, `holdHistory`, `recentlyLifted`, `releaseExpiredHolds`. Changed: `holdItem(tx, code, { reason, until?, userId? })` (a reason is now required), `releaseItem`, `listHeld`, `findSellableItem` (returns `hold`; refuses damaged and unchecked returns), `createManualOrder` (lines take `overrideHoldReason`), `cancelOrder`, `getPickList` (adds `needsUnit`), `OrderLine` (`needs_unit`, nullable `item_id`/`item_code`/`item_status`), `Order.ship_by_date`.

`listings.ts`: `getQueuePage`, `queueCounts`, `readyGroups`, `listListingsPage`, `draftNeighbors`, `effectiveDetails`, `raiseHoldTasks`, `settleHoldTasks`, `dismissHoldTasks`, `restoreListingsAfterCancel`, `listUpdateTasks`, `groupUpdateTasks`, `countUpdateTasks`, `completeUpdateTask`, `getAvailability`, `availabilityTotals`, `getStockItems`, `listToInspect`, `inspectItem`. Changed: `getListing` (adds `verified`, `overrides`, `paused_at`; `brand`, `category`, `size`, `color`, `condition` are now what the listing will say), `saveDraft` (`details`), `listingFacts`, `templateFill`, `endListing`, `createDraft` messages. `getQueue` is kept as the reference the paged version is tested against; no screen calls it any more.

`channels.ts`: `listingSync`.

### Schema: `0240_selling.sql`

- `orders_audit` trigger using `app.audit_row` (orders had none).
- `app.clear_scanned(sale, 'pick'|'pack')`: mirror of `app.mark_scanned`, owner/partner/fulfillment only. Needed because fulfillment staff can't update `sales`.
- `app.log_order_change(order, action, detail)`: writes a correction with its reason into `audit_log`. Fixed list of actions, owner/partner/fulfillment only.
- `app.order_history(order)`: money-free read of an order's own audit rows for any active user. Names are shown only to the owner, a partner, or the person themself; everyone else sees "A team member".
- `item_holds` (reason, until, placed_by, placed_at, released_at, released_by, release_reason) with RLS; one active hold per item. Items already `reserved` get a backfilled hold row.
- Extra `tasks` insert policy so a fulfillment assistant placing a hold can raise `pause_listing` / `resume_listing` / `update_quantity` to-dos and nothing else.
- `listings.brand, category, size, color, material, condition, measurements` (null = same as the item) and `listings.paused_at`.
- `app.complete_listing_task(task)`: one-tap Done for `delist`, `update_quantity`, `pause_listing`, `resume_listing`.
- `app.natsort(text)`: pads every run of digits so `A-2` sorts before `A-10`.
- `app.take_down_damaged(item)`: for an item already marked damaged, closes drafts and raises take-downs, so an inventory assistant (who can't edit listings) can finish the inspection.
- `damaged` added to `items_status_check` only if it is not already there, keeping every existing value. `0210_ledger.sql` adds the same value first, so on a full run this block does nothing.

## What was built, by deliverable

1. **Order corrections.** Edit buyer, order number, ship-by day, packing note, carrier, tracking. Move back a step with a required reason: un-deliver, un-ship (items go shipped to sold), un-pack (pack scans cleared), un-pick (all scans cleared). Several steps at once are allowed. An order that was packed straight from Awaiting goes back to Awaiting when "Picked" is asked for. Take an item off or add one before shipping (owner/partner with money access; `core.cancelSale` / `core.recordSale` with the existing order). Every change is in `audit_log` and on the order's Changes list. Returned, refunded and canceled orders are not stepped back here (those are money events).
2. **What's Available.** Described above. See "Decisions" for how it relates to `v_availability`.
3. **Holds.** Reason required, optional last day, who placed it, full history, release. The manual order and "add an item to this order" refuse a held item with a clear message; "Sell it anyway" needs a typed reason, which is stored on the hold (`release_reason = 'Sold anyway: …'`, `released_by`) and in the order's history, and `overrideHold: true` is passed to `core.recordSale`. A hold on a listed item raises an urgent "pause or remove" to-do per listing (or "lower the quantity" for a quantity listing with other units left). Releasing clears those; if she had already paused, it raises "turn it back on". `releaseExpiredHolds(tx)` is exported; `notify.ts` already looks it up by that name and signature (`(tx) => Promise<number>`).
4. **Returned and damaged.** `/stock/returns`. A returned item can't be put on an order or listed from this module until it has been checked. Damaged items are out of Available and out of the queue. Write-off is a link to the item page (dependency below).
5. **Listings to update now.** Take-downs, quantity changes, price changes, hold pauses and "turn back on", grouped by marketplace, each with the link she saved (or "No link saved"), exactly what to change to (the quantity is counted live, not read from the task title), and one-tap Done. Urgent to-dos waiting over an hour get an "Overdue" badge, a thick red border and a banner. Every marketplace reads "You update this one by hand": `listingSync` returns automatic only for a marketplace in a registry that is empty today, whatever `integration_mode` says.
6. **Undoing a sale.** See "Requests for the integrator", item 1.
7. **Listing prep on a phone.** Queue filtered, searched, counted and paged in the database (25 per page). Sticky bar with Save and previous/next draft. Per-listing details default to the item's verified values and store only what differs. Existing pricing rules can be edited. "Use this price" hands the price to the editor and saves the whole form, unsaved text included. Picking list sorts bins naturally.
8. **Label upload** uses `prepareUploads` on the client and `hydrateUploads` in `uploadLabelAction`.
9. **Dates** on these screens use `src/lib/time.ts`. Ship-by is entered as a calendar day and stored as 11:59 pm that day in the business time zone (computed in SQL with `app.tz()`). The ship-by chip ("Ship today", "Overdue") is worked out on the server in the business time zone; it no longer re-ticks every minute in the browser.

## What was tested, and the result

```
npx vitest run tests/orders.test.ts tests/listings.test.ts
 Test Files  2 passed (2)
      Tests  67 passed (67)
```

`npx tsc --noEmit`: no errors in any file of this module. `npx eslint` on this module's files and tests: clean.

Full suite and whole-repo typecheck: see "Full suite" at the end of this file.

To check the new tests bite, four deliberate breaks were made and reverted: hold gate never refuses (2 tests failed), un-ship leaves items shipped (3 failed), held units counted as available (4 failed), no fix-up after `cancelSale` (4 failed).

Orders (26 tests; 11 new):
- Forward to delivered, then back one step at a time as a fulfillment assistant: status, `shipped_at` / `delivered_at`, item statuses (shipped to sold), pack scans cleared then pick scans cleared, Packed refused until rescanned, forward again works. Reason required; inventory assistant refused; "back" to the same step refused.
- The fulfillment assistant who did all that still cannot read `sales`, `item_costs` or `audit_log`, and a direct update of `sales` changes nothing.
- Several steps in one go; packed-without-picking lands on Awaiting; a canceled order can't be stepped.
- Audit rows: one `step_back` row per correction with from, to, reason and who; one `update` row per status move forward and backward; the item status trail `in_stock > sold > shipped > sold`. History in plain words, readable without money access, names hidden from people who may not see them.
- Edit all six fields; ship-by stored as 23:59 local; no-op writes nothing; duplicate order number refused; fulfillment may fix tracking and notes, not buyer; history lines for each.
- Remove an item: sale canceled, item back (listed, because its other listing is live again), take-down dismissed, order moves to Picked when what's left is picked, money view shows one sale. Remove the last item cancels the order. Add an item: new sale on the same order and marketplace, picked order back to Awaiting. Both refused after shipping and for people without money access.
- Natural bin order `N-1-3, N-2, N-10`.
- Holds: reason required; last day validated; pause to-do raised for a listed item and dismissed on release; sale refused with the exact message, nothing written; override records the reason on the hold and the order and replaces the pause to-do with the take-down from `core.recordSale`; an item reserved without a hold row (live show) is refused the same way; expiry lifts only holds whose day has passed, from a privileged connection; pause done then release raises "turn back on".

Listings (41 tests; 17 new):
- Paged queue: for owner and for a partner without money access, every bucket's count equals the reference classification, and walking the pages three at a time returns exactly the same items in the same order with none repeated or missing. Page 1 does not change when a new item is added; past-the-end clamps; search by name and by item number; the cost tab is not computed without money access.
- Drafts list paging; previous/next draft.
- Per-listing details: defaults, only differences stored, the item untouched, template and facts use the changed values, bad condition refused, a change reopens an approved listing, setting a value back clears it.
- Editing a pricing rule in place.
- `listingSync`: every seeded place, and a place marked "Connected", says by hand.
- What's Available on a controlled set of 10 identical units: `available 5, on_hold 1, reserved 1, sold 1, returned 1, damaged 1, missing 0, listed 3, not_listed 2, listed_by {eBay 1, Poshmark 1, Mercari 2}`; the held unit in the Mercari quantity listing is not counted as listed; missing and unattached labels; a sale with no item chosen takes one out of available (`unchosen 1`) and its order line is shown, listed under `needsUnit`, and blocks Packed; same numbers and no money fields for an inventory assistant; filters, marketplace filter, search by item number, stable pages; drill-down with holds and listings.
- Inspection: permissions, restock with new condition, mark damaged (drafts closed, live listing flagged, out of queue and available, can't be drafted), mended item back in stock, unchecked return and damaged item refused on a new order.
- Update inbox: one to-do of each kind across two marketplaces, grouped; exact "change to" text; overdue flag and ordering; Done for each kind (quantity sets the listing's quantity to what is left; take-down ends the listing; price changes the listing price and is owner-only; pause sets `paused_at`); already-done and bad ids handled.
- Undo consistency: single-item cross-listing; quantity listing undone before and after she lowered the count; last unit sold on its own marketplace and on another; `cancelOrder` and `removeOrderItem`. Each checks listing status, open to-dos, item status, the queue, `quantityRemaining` and What's Available.

### Existing test changed

`tests/orders.test.ts` "holds an item and releases it" is now "holds an item with a reason and releases it": `holdItem` requires a reason (directive section 5, limitation 31). The original assertions are kept and reason, history and "say why" assertions were added. No other existing test was changed, and `cancelOrder`'s existing test passes unchanged against the new implementation.

## Limitations (`docs/11-limitations.md`)

| # | Now | Notes |
|---|---|---|
| 21 | Unchanged | Nothing is sent to any marketplace. The inbox makes the manual work explicit and each place says "by hand". |
| 22 | Partly | Quantity to-dos now have one-tap Done that records the new count, the count is computed live, and undo is handled. Still never seen in a browser. |
| 24 | Fixed for order labels (Tested: server validation path through `attachLabel`; Built, not yet run: the action wrapper and the direct upload). Spreadsheet imports are not this module. |
| 29 | Fixed for order parts: steps can be undone, buyer, order number and ship-by can be edited, items added and removed. Sales, fees, refunds and purchases are other modules. |
| 31 | Fixed inside this module: holds carry a reason and end date, raise pause to-dos, and block sales here unless overridden. `core.recordSale` now also refuses held items. A hold still cannot pause a marketplace listing by itself. |
| 32 | Fixed on these screens. |
| 34 | Fixed for the listing queue and drafts/listed lists. `listOrders` is still capped at 200 per tab with no paging; the update inbox shows the 300 most pressing. |
| 35 | Fixed. |
| 51 | Fixed. |
| 58 | Fixed: rules can be edited; "Use this price" keeps unsaved text; brand, category, size, color, material, condition and measurements can differ per listing. |
| 12 | Still open and larger: this pass added about a dozen forms that have never been pressed. |
| 44, 55 | Unchanged. |

## Decisions worth knowing

- **Available** = in stock, processing or listed; not held; minus sales that are still waiting for their exact item. **Returned is not available** until checked. The ledger's `v_availability` counts returned as on hand and available. The screen reads per-item rows from one function, `stockSource()` in `listings.ts`, plus `unchosenSales()` for sales with no item. `v_availability` is aggregated per product and has no per-item rows, no per-marketplace counts and no unmatched items, so it cannot feed the drill-down or "listed by marketplace"; swapping the per-product counts to it is a change to those two functions only, but the returned difference has to be settled first (request 4).
- **"Mark damaged" here is not a write-off.** It sets the item aside (status `damaged`) with the flaw noted; no loss is recorded. `core.writeOffItem(kind 'damaged')` is the money step. Putting a damaged item back in stock undoes any write-off through the ledger's own trigger.
- **A hold is `items.status = 'reserved'`**; the `item_holds` row carries why. Live shows also set `reserved` without a hold row: those show as "Set aside (no reason recorded)" and are refused the same way. `core.recordSale` exempts a show's own sale; this module's entry points have no show, so they always ask for the override.
- **Overdue** for an urgent listing to-do means waiting more than one hour. It is a display rule in `listUpdateTasks`, not a setting.
- **Per-listing details**: blank means "same as the item". Flaws are not overridable; they always come from the item.
- **Un-shipping keeps carrier, tracking and any shipping cost.** Carrier and tracking are editable; the cost is on the sale.
- **Removing an item does not re-split buyer-paid shipping** across the remaining lines.
- **Sales with no item chosen** (new in `core.ts`): the line is always shown ("Any one of these", "Exact item not chosen yet"), it is listed apart on the picking list, and the order can't be marked packed. Choosing the unit by scanning was deliberately not built here.

## Requests for the integrator

1. **`core.cancelSale` does not restore quantity listings (`listing_items`).** Failing test, in words: make 3 identical in-stock units; one active listing on Poshmark with `quantity 3` and three `listing_items` rows, items `listed`; `recordSale` one unit on eBay; `cancelSale` that sale. Expected: the unit is `listed`, there is no open `update_quantity` task for that listing, and `quantityRemaining` is 3 of 3. Actual: the unit is `in_stock` (so it reappears in the listing queue and could be listed a second time), the urgent "Lower the quantity on Poshmark to 2" task stays open, and `quantityRemaining` says 2 of 3. Second case: a quantity listing whose last unit sold on its own marketplace is set to `sold` and stays `sold` after the undo. (Breaking the fix-up in this module fails 4 tests in `tests/listings.test.ts`, "undoing a sale leaves listings, the queue and stock consistent".)
   Exact fix inside `cancelSale`, in the `if (sale.item_id)` block: (a) change the item status `case` to also treat `exists (select 1 from listing_items li join listings l on l.id = li.listing_id where li.item_id = i.id and l.status in ('active','sold','delist_needed'))` as listed; (b) `update listings set status = 'active' where status in ('sold','delist_needed') and id in (select listing_id from listing_items where item_id = sale.item_id)` and dismiss their open `delist` tasks; (c) `update tasks set status = 'dismissed', done_at = now() where kind = 'update_quantity' and item_id = sale.item_id and status = 'open'`. Or simply call `listings.restoreListingsAfterCancel(tx, { itemId, channelId })` right after it, which also raises "raise the quantity back" when she had already lowered a count. It is idempotent and does nothing once core handles these.
   Until then, **every other caller of `core.cancelSale`** (live show undo, sales import rollback, the sale page) has this gap. `orders.cancelOrder` and `orders.removeOrderItem` call the fix-up.
2. **Navigation** (`src/lib/nav.ts`, not mine): add `{ group: "Sell", href: "/stock", label: "What's Available", icon: "Boxes", blurb: "Every item: available, on hold, sold, returned" }`. Until then `/stock` is reachable from `/orders`, `/listings`, `/orders/hold`. `/listings/tasks` is reachable from `/orders`, `/listings`, `/stock` and each listing.
3. **`src/server/tasks.ts`** lists open tasks of any kind not in `('delist','markdown_proposal','update_price')`, so the new `pause_listing`, `resume_listing` and existing `update_quantity` kinds show on Work as generic to-dos linking to the item, and completing them there does not set the listing's quantity or paused mark. Suggest excluding those three kinds there and linking to `/listings/tasks`, as is done for `delist`.
4. **Two definitions of available.** `v_availability.available` includes returned items and excludes nothing for damage review; `/stock` excludes returned. Pick one. Recommended: returned is not available until inspected.
5. **Item page** (`/inventory/[code]`): `/stock/returns` links there for a write-off, and no write-off control was found on that page when this was written (`core.writeOffItem` exists). Also worth showing there: `orders.activeHold` and `orders.holdHistory`.
6. **Pick-and-bind agent**: unbound lines are `OrderLine.needs_unit` and `getPickList().needsUnit`. `scanPick` and `scanPack` match on item number only and tell the person an unbound line can't be matched on this screen yet; `markPacked` refuses while one is open. Replace those three messages when binding exists.
7. **Cron**: `notify.ts` calls `orders.releaseExpiredHolds` through `optionalCall`. The function is Tested with a privileged connection; the scheduled job itself was not run here.
8. **Crawl**: add `/stock`, `/stock/items?product=none`, `/stock/returns`, `/stock/returns?show=damaged`, `/listings/tasks`, `/listings?show=drafts&page=2`.

## Not built

- Choosing the physical unit for a sale by scanning (by instruction).
- Notifications (email or push) for urgent listing to-dos. To-dos and the existing in-app notice from `core.recordSale` only. Hold-raised to-dos create no notification row (fulfillment staff can't insert notifications).
- Paging for the orders tabs (still the newest or most urgent 200).
- Automatic listing updates of any kind.
- Undo for an inspection outcome beyond "damaged, then back in stock".

## Remaining real-world verification

None of this needs credentials except the large label upload. All of it needs a browser, ideally her iPhone:

1. Order page: fix details, move back a step from each status, take an item off, add an item (including one on hold), and read the Changes list.
2. Attach a label over 3 MB on the development site with Supabase storage, then Print. This is the direct-to-storage path (limitation 5) and has only run with local storage settings in other modules.
3. Holds: place with a reason and a date, see the pause to-do, tap Done, release, tap Done on "turn back on".
4. `/listings/tasks` at 390 px with several marketplaces; check the overdue styling is obvious and Done is easy to hit.
5. Listing editor on an iPhone: the sticky bar must sit above the bottom tab bar and above the keyboard's accessory bar, not under them (`bottom: calc(env(safe-area-inset-bottom) + 4.75rem)`); previous/next with unsaved changes asks first; "Use this price" while text is unsaved keeps the text.
6. `/stock` with real inventory: check the counts against a hand count of one product, and time it. The list query scans items once per page load; it was not measured at volume (the old queue query was fine at a few thousand items; this was not timed).
7. `/stock/returns`: check one in each way.
8. After the first night on the live host, confirm an expired hold was lifted by the scheduled job.

## Full suite

Other agents were editing the repository while these ran, so the two full runs differ. Both are reported exactly.

Run 1, started 13:09 (Central, 2026-12-15):

```
npx tsc --noEmit
src/app/(app)/add/add-client.tsx(12,26): error TS2305: Module '"./actions"' has no exported member 'addSingleAction'.
src/app/(app)/add/add-client.tsx(12,43): error TS2305: Module '"./actions"' has no exported member 'scanForAddAction'.

npx vitest run
 Test Files  2 failed | 21 passed (23)
      Tests  9 failed | 483 passed (492)
```

The failures shown were in `tests/imports.test.ts` (import rollback and the needs-review queue). `src/server/imports.ts` and `tests/imports.test.ts` were both modified during that run (13:10 and 13:14), and `add/actions.ts` and `add/add-client.tsx` at 13:08 and 13:11. None of those files are in this module. Only the tail of that run's output was kept, so the second failing file was not recorded.

Run 2, started 13:21, after the last change to this module:

```
npx tsc --noEmit
(no output, exit 0)

npx vitest run
 FAIL  tests/exports.test.ts [ tests/exports.test.ts ]
 Test Files  1 failed | 22 passed (23)
      Tests  489 passed | 8 skipped (497)
```

`tests/exports.test.ts` run by itself straight afterwards: 2 of 8 failed. "contains every table with the right row counts" expects a `schema_migrations` table in the export that the export does not include (that table comes from another agent's new migration; `item_holds` from this module is in both lists and is not part of the difference), and "streams the complete export" then finds the manifest not marked complete. Neither `src/server/exports.ts` nor its test is in this module, and neither has changed since 11:40. `tests/orders.test.ts` and `tests/listings.test.ts` passed in both runs.
