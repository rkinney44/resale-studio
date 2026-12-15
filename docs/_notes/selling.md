# Selling module: orders, where I sell, listings

Status in one line: server logic is tested against a real Postgres (39 tests passing). The pages, route handlers and server actions typecheck and lint clean but have **never been rendered or clicked**, because the build conventions forbid running `next dev` / `next build` in this pass.

## Routes built

| Route | What it is | Who |
|---|---|---|
| `/orders` | Tabs Awaiting, Picked, Packed, Shipped, Done (delivered, returned, refunded, canceled). Urgent "Take these down now" section on top. Sorted by ship-by date. | any active user reads; owner, partner, fulfillment change |
| `/orders/pick` | Picking list in shelf/bin order, scan to check off, no-shelf items listed separately | owner, partner, fulfillment scan |
| `/orders/[id]` | Order detail: scan-to-pack, Packed, ship, delivered, label, cancel | as above; cancel, label upload and shipping cost need owner/partner with money access |
| `/orders/new` | Create an order by hand: scan items, price each, buyer, order number, where sold, ship-by | owner/partner with money access (`requireFin` + `can(ctx,"finance")`) |
| `/orders/hold` | Put an item on hold (status `reserved`) and release it | owner, partner, inventory assistant, fulfillment |
| `/api/orders/[id]/label` | `GET` streams the attached label (`?print=1` wraps an image label in a 4x6 print page). `POST` uploads one. | GET: fulfillment-capable or money access. POST: owner/partner with money access |
| `/channels` | List of places with status badges, add a custom place | read: all; add: owner/partner |
| `/channels/[key]` | Every field from spec section 9 | edit: owner/partner |
| `/listings` | Preparation queue with bucket counts, plus Drafts and Listed now | read: all; start drafts: owner/partner |
| `/listings/new?item=` / `?product=&variant=&qty=` | Choose where to list; blocked places shown with the reason | owner/partner |
| `/listings/[id]` | Draft editor, verified facts, AI and template writing, price ideas, comps, approve, mark listed, end, copy and download | edit: owner/partner; money sections: money access |
| `/listings/pricing` | Pricing rules | `requireFin`; write needs owner/partner with money access |
| `/api/listings/[id]/photos.zip` | Zip of the listing's original photos (fflate, stored not recompressed) | any active user except accountant |

## Server functions

`src/server/orders.ts`: `listOrders`, `getOrder`, `orderCounts`, `activeLines`, `getPickList`, `scanPick`, `scanPack`, `markPacked`, `markShipped`, `setShippingCost`, `markDelivered`, `cancelOrder`, `attachLabel`, `labelFileForOrder`, `listDelistTasks`, `completeDelist`, `listHeld`, `holdItem`, `releaseItem`, `findSellableItem`, `createManualOrder`.

`src/server/channels.ts`: `listChannels`, `getChannel`, `getChannelById`, `updateChannel`, `createChannel`, `parsePercentBp`, `fmtPercent`, `feesSet`, `restrictionReason`, `listingBlockReason`, `policyReview`.

`src/server/listings.ts`: `getQueue`, `classifyQueueItem`, `getListing`, `listListings`, `listingFacts`, `templateFill`, `crossListCheck`, `availableIdentical`, `createDraft`, `saveDraft`, `confirmAiField`, `fillFromFacts`, `applyAiDraft`, `approveListing`, `markListed`, `endListing`, `quantityRemaining`, `estimateListing`, `medianCents`, `listComps`, `addComp`, `deleteComp`, `listPriceRules`, `parseMultipleBp`, `savePriceRule`, `setPriceRuleActive`, `deletePriceRule`, `applyPriceRule`, `getPriceSuggestion`, `listingPhotos`, `pendingAiFields`.

## Schema additions: `supabase/migrations/0140_selling.sql` (additive, applied to `resale_dev`)

- `channels.quantity_listings` (`yes`/`no`/`unknown`, default `unknown`). The seeded schema had only free-text `quantity_rules`, so there was no way to know whether a place permits one listing for several identical items.
- `listings.external_url`. The task asks for an optional URL on "Mark as listed"; the table only had `external_id`.
- `listing_items (listing_id, item_id)` with RLS in the same style as the other selling tables. Records which physical items a quantity listing covers once it is live.
- `app.complete_delist(task_id)`, security definer, limited to owner, partner and fulfillment assistant. Fulfillment staff may update `tasks` but not `listings` under 0002, so without this "Done, I removed it" could close the task but not end the listing.

## What was tested, and how

`npx vitest run tests/orders.test.ts tests/listings.test.ts` against fresh local Postgres databases with all migrations applied, running as real users under row level security. Result: **2 files, 39 tests, all passing.** As a check that the tests bite, removing the "scan before Packed" guard failed 3 tests and removing the "approval before listed" guard failed 2; both were restored.

Orders (15 tests): three-item order through `recordSale` with one shared order and buyer-paid shipping split exactly; duplicate order number and already-sold item refused with full rollback; pick list ordered by bin with no-shelf items separate; wrong pick scan returns what was expected and advances nothing; order becomes picked only when all items are; inventory assistant can't check off; pack refuses a wrong item and Packed is refused until 3 of 3; fulfillment assistant moves the order through picked, packed, shipped, delivered and still can't read `sales` or `item_costs`; shipping cost from a non-money user is refused and rolls back; shipping cost splits 334/333/333; delist task appears after a cross-listed item sells and completing it (as fulfillment) ends the listing; hold and release; cancel permissions and effects; label attach permissions and the print lookup returning only `shipping_label` documents.

Listings and channels (24 tests): seeded channels carry no fees or policy claims; percent parsing; every channel field saves, owner/partner only; a suspended account can't stay switched on; 90-day review reminder; custom places; each queue bucket; cost bucket absent without money access; draft-specific eligibility issues; restricted, suspended, closed, not-set-up, historical and turned-off places all block drafts with a reason; one draft per item and place; template fill; approval required before ready or listed; AI marks stay until edited or confirmed and block approval; approve, reopen on edit, mark listed; ending returns the item to stock unless listed elsewhere or sold; cross-listing block and warning; no price suggestion without comps or rules, with reasons; median, low, high and count from comps plus own completed sales; rule math including unknown cost; `price_basis`; fee and profit estimates including "not set" and unknown cost; quantity listings; placeless drafts; photo selection for the zip.

`npx tsc --noEmit`: no errors in this module's files (one error exists in another module's `tests/aging.test.ts`). `npx eslint` on this module's files: clean.

## NOT verified. Please treat as untested.

- **No page has been rendered.** Layout at 390px, tap targets, focus order, hydration and every client interaction (scanner wiring, banners, forms, copy buttons, tab navigation) are unverified. Same for the two route handlers and all server actions: their underlying `(tx, ...)` functions are tested, the HTTP and action wrappers are not.
- **Label upload and print.** The POST and GET handlers have never run. Printing to the Rollo is untested and needs the physical printer; the page says so. Whether iPhone Safari honours the `@page 4in 6in` rule for image labels is unknown. PDF labels are simply opened in the browser's viewer.
- **Wrong-scan sound and vibration** use WebAudio and `navigator.vibrate`. Untested on any device. iOS Safari does not support `navigator.vibrate`, and audio may be blocked until the first tap, so on an iPhone the red banner may be the only signal.
- **Camera scanning** on these screens relies on the shared `<Scanner>`; not tested here.
- **"Write it for me"** has never called the AI service (no key in this environment). `applyAiDraft`, which stores the result and sets the marks, is tested with a hand-made draft. The not-configured path disables the button and explains; that is unrendered too.
- **Photo zip**: `listingPhotos` is tested; the zip building and download are not. The whole zip is built in memory, so a listing with many large originals could be slow or hit a serverless memory or response limit.
- **Supabase storage mode** was not exercised; tests use local storage settings and never write files.
- Links to `/sales/[saleId]` and `/inventory/[item number]` point at routes owned by other modules; I did not check they exist with those exact paths.

## Not built

- Buying or creating shipping labels. Labels come from the marketplace and are uploaded as PDF, PNG or JPG (max 10 MB).
- Retrieving labels, orders or listings through marketplace APIs. Nothing in this module talks to any marketplace. `integration_mode = api` is only a note about how she works; the page states that it does not create or show a connection.
- Publishing. "Mark as listed" is a manual confirmation after she posts it herself.
- No scraping, bots or evasion features.
- No way to undo a step (un-pack, un-ship, un-deliver) or to edit an order's buyer, ship-by date or packing note after creation.
- No editing of an existing pricing rule (add, turn on or off, remove only). No comp entry outside a listing page.
- Draft fields brand, category, size, color, material, condition and measurements are shown read-only from the item and product ("Verified by you") and are not separately editable per listing; the listings table has no columns for them. Only title, description, keywords and prices are stored on the listing.
- AI drafts carry no confidence level: `draftListing` returns none, and I did not invent one. Fields show "AI suggestion, please check" plus the model's own list of things it was unsure about.

## Decisions worth knowing about

- **Missing cost does not block "Ready to list".** It is its own bucket (money-access users only) and a "Cost unknown" badge. Reason: readiness should not differ depending on who is looking, and cost is not looked up at all for non-money users.
- **"Missing product info"** means not matched to a product, or condition not set. Brand, size and category are not required.
- **Eligibility with no draft** is judged against places that are on and active. With none switched on, every item shows a marketplace issue ("No place to sell is turned on yet"), so a fresh install shows zero ready items until one place is set up. The seed has "Direct sales" active but turned off.
- **Cross-listing is blocked, not just warned,** when either place is marked "no". "Not sure yet" produces a warning only.
- **Approval also requires** a title, a price, a chosen place that isn't blocked, and every AI-written field edited or confirmed. Editing an approved listing sends it back to draft.
- **Fees "set"** means any fee number above zero, or the "I checked these" box ticked. Zero-fee places need the box ticked to stop showing "not set".
- **Shipping cost and buyer-paid shipping** are split across an order's sales with `allocate` (evenly for cost, by price for buyer-paid).
- **Packing straight from Awaiting is allowed** (no forced pick step), since a one-item order is often grabbed and packed in one go. The pack scan is the hard requirement.
- **Canceling** sets the sales to `canceled`, returns items to stock (or `listed` if another live listing remains), restores listings that were flagged for take-down and dismisses their tasks, and ends the listing on the place where it sold. Refused once shipped, or if any line has a refund.
- **A hold is internal only.** It does not pause marketplace listings, and `core.recordSale` still allows selling a held item. The page says the first part.
- **Estimated profit** on a draft is asking price minus estimated fees minus cost, labeled "before shipping". It is a forward-looking estimate and does not replace `reports.ts` as the definition of realized profit.
- **Ship-by** entered on `/orders/new` is stored as 11:59 pm on that date in the browser's time zone. "Today" and "tomorrow" are worked out on the device.

## Known limitations

- **Quantity listings and sales.** `core.recordSale` only knows about listings by `item_id`. When one item from a quantity listing sells, the listing is not updated and no take-down task is raised if those items were also listed elsewhere. The listing page shows "N of M have sold, update the quantity on the marketplace" from item statuses. Fixing this properly needs a change in `core.ts`, which I did not touch.
- **`asService` in the label route.** CONVENTIONS limits `asService` to sign-in, invitations and cron; the assignment explicitly asked for it here. It is used once, after checking the user is active and handles orders, and only returns a document whose kind is `shipping_label`.
- The shared `/api/files` route refuses `documents/*` to non-money users, which is why labels go through their own route.
- "Use this price" on a suggestion saves from the last saved version of the listing, so unsaved text in the editor is lost on the reload. The panel says to save first.
- The queue loads every unlisted in-stock item in one query and classifies in memory, showing the first 100 per bucket. Fine for a few thousand items; not paged.
- Pick-list sort is plain text order on the bin code (`collate "C"`). Zero-padded codes like `A-03-02` sort correctly; `A-10` would sort before `A-2`.
- Own-sales comps use completed sales only (price minus discount) of the same product, any size or color.
- Tests run with whatever migrations are in `supabase/migrations` at the time, including other modules' files.
