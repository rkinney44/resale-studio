# Inventory recovery playbook

For Kaitlyn. This is the plan for getting the inventory you already own, tens of thousands of dollars of it with no labels, into the app.

**The one goal:** every item has a number and a place. Costs, receipts, photos and listings come later. The app is built to let you do it in that order.

**Status:** every step below uses logic that is Tested (batches, printed tracking, rolls, the guided save, undo, the fix-up queue, a helper's whole day with money locked away). The screens themselves are Built, not yet run: nothing has been tried on a real phone, printer or scanner. Do the hardware acceptance test and then the 100-item trial in [04 Hardware and printing](04-hardware-and-printing.md) before day one. Do not start the full recovery until the trial passes. Throughput on your shelves is unknown; the trial gives you a number.

## Where it starts

A brand new studio (no items, no shelves) opens on **Let's get you organized** (`/welcome`). It is five steps, each skippable:

1. Set up your shelves and bins.
2. Print the bin labels.
3. Print a roll of numbered labels.
4. Add a helper, if you have one.
5. Start scanning.

"Not now" leaves it for later; it stays reachable from Get Organized. After the first item is scanned, **More, Get Organized** is home base: the scan loop, how the backlog is shrinking, and the fix-up queue.

Sending a new owner to this screen from Home is a request to the integrator (the Home page belongs to another module). Until that lands, open **More, Get Organized** and tap "Get set up".

## Before you start (prep)

| Do this | Why |
|---|---|
| Finish Rob's first-run checklist in [03 Deployment](03-deployment.md) | Confirms sign-in, photos and printing work on the live site |
| Pass the first print test with your printer and scanner | A label that will not scan wastes the whole run |
| Buy enough label stock for a first week | Running out mid-session breaks the rhythm |
| Clear one table as the labeling station | Unlabeled on the left, labeled on the right |
| Decide your shelving units and give each a letter | The app names every spot from that letter |
| Have her black totes with yellow lids out and labeled before you start. Each tote is one bin. | An item needs a place to go the moment it is labeled |
| Charge the phone or iPad and the scanner | |

Do not sort the inventory first. Sorting by brand or size before labeling is extra handling. Label things in the order they come to hand, and let search do the sorting.

## Shelf setup

1. Open **More, Shelves & Bins** and add each shelving unit. Example: unit A with 4 shelves and 3 bins per shelf gives `A-01-01` to `A-04-03`.
2. Add garment racks the same way (they get codes like `R-01`).
3. Optional: set how many items each bin holds. Home and Get Organized then show how much space is left. If a shelf and its bins both have a limit, the bins are used and nothing is counted twice.
4. Print the labels: **More, Labels, Shelf and bin labels**. Select a whole unit at a time.
5. Stick each label where you can scan it without moving anything.
6. Add a "holding" bin or two for things you cannot place yet. An item in a holding bin is still accounted for.

### Labeling the totes

Her heavy duty black totes with yellow lids are the bins. Nothing new needs buying.

| Question | Answer |
|---|---|
| Which label | Shelf and bin labels, size **Rollo 4 x 6 inch**. It prints three 4 x 2 inch bin labels per sheet with the bin code in large text. The small Brother label (62 x 29 mm) also works but is hard to read from across the room. |
| Where on the tote | On the tote body, on the end or side that faces you when it is shelved or stacked. Not on the yellow lid: the lids are all alike and get swapped, so a label on a lid ends up on the wrong tote. |
| Stacked on the floor | Each tote is its own bin. Add it under Shelves & Bins as one bin (for example `TOTE-01`), or as a unit with one shelf per stack (for example unit F with 3 bins on shelf 1 for three floor stacks). Label the side so it can be scanned without unstacking. |
| On black plastic | A white thermal label reads well on black, and the barcode scans the same. Wipe the spot clean and dry first. Unverified: how well the label glue holds on this plastic over months. Stick one, scan it, and check it a week later before labeling all of them. |

Keep codes in the app's pattern (letter, shelf, bin). Free-form names such as `PHOTO` only work from a scanned label, not when typed.

## Label run sizes

Use **More, Labels, A roll of blank numbered labels**. The app sets the numbers aside once, as a roll, and prints them. A number becomes a real item when you stick the label on something and scan it.

| Guideline | Reason |
|---|---|
| One roll in the app for one physical roll. A Brother DK-1209 roll holds 800 labels. | The screen then shows "labels left on your roll" that matches what is in your hand |
| Start with 100 for the trial, then 500 to 800 at a time | Enough for several sessions without a pile to mix up |
| Up to 5,000 in one go. The PDF comes in parts of 500. | The numbers are set aside once however many parts you print |
| Tap "They printed fine" when the roll is in your hand | Until then the app treats the roll as not printed |
| Keep labels in number order | The screen shows the next number to use, so a skipped or lost label is easy to spot |
| A label tears or goes missing before use | On the roll screen, "A label got damaged or lost?": type its number. It is retired and can never be used. Numbers are never reused. |
| The whole roll is lost | "Print the N unused again" prints only what was not used |

The trial tells you how many you really get through in a session. Adjust from there.

## The loop, working alone

Open **More, Get Organized**. The loop is one screen with six steps shown along the top: **Scan, Photo, Details, Label, Bin, Done**. It moves along by itself and never leaves the page.

1. **Scan.** Stick the next label on the item (on the tag, the bag, or a strung tag for clothing) and scan it.
2. **Photo.** Tap the big camera button, or Skip. One photo is plenty.
3. **Details.** Tap the kind of thing, brand and size. A few words if they help. Everything is optional. Tap Save.
4. **Label.** Skipped when you used a printed label. If you had no label, the app shows the new number to write on a tag or print.
5. **Bin.** Scan the bin. It stays chosen, so the next items skip this step until you change bin.
6. **Done.** The next item starts by itself.

Things that speed it up:

- **Undo** is on the screen after every save, for 15 minutes. A printed label goes back to unused. Use it instead of fixing a mistake later.
- **"The next one is the same kind of thing"** keeps the details for a run of similar items.
- **Scan a tag barcode** the app already knows and the product fills itself in. Only size, color, condition and anything wrong with that piece are asked.
- **Scan a purchase label** on a box and everything you add next is tied to that purchase.
- For a stack of identical new items, use **Add Item, A batch of the same thing**. It creates all of them at once, prints their labels as one batch, and puts them all in one bin with one scan.

Nothing needs a cost, a listing or a photo to be saved.

### Filling in what was skipped

**Get Organized, Details still to fill in** (or `/add/fix`) shows items missing a shelf, a photo, a product or a size, one at a time. Do the one thing asked, or skip it. The next one arrives by itself. Good for a quiet half hour, or for a helper once the labeling is done.

## The two-person flow

A helper roughly doubles the hands. Set them up so they can do everything in the loop and see no money.

### Give the helper a restricted account

1. **More, Team, Add a person.**
2. Role: **Inventory assistant**.
3. Leave **Can see money** off.
4. Set an **End date** for the last day they will help. Access ends by itself the day after.
5. Give them the temporary password in person.

What an Inventory assistant can do: add and edit items, products and shelves, move items, count bins, take photos, print labels, undo their own last save. What they cannot see: costs, purchase amounts, sale prices, profit, receipts, the team. This is enforced by the database and is Tested: one test takes away the helper's access to every money table entirely and then runs their whole day (scan, describe, photo, bin, undo, fix-up, batch, printing).

When they sign in and open Get Organized they see only the scan loop, their count for today, how many labels are left, and four buttons. Making Get Organized the first screen a helper sees after signing in is a request to the integrator (Home belongs to another module). Hand them [12 Helper guide](12-helper-guide.md).

### Split the work

| Person | Station | Job |
|---|---|---|
| A (helper) | Labeling table, with the label stack and a phone or scanner | Stick a label, scan it, tap kind, brand and size, **Save and next**. Leaves the bin for person B, or scans a holding bin. |
| B (you) | The shelves, with a second phone | Carries labeled items to the shelves. In **Scan**, **Put away**: scan the bin once, then every item going into it. |

Why this split works: you know where things should live, and the helper does not need to. Each of you signs in on your own device with your own account, so the record shows who did what.

Alternative when shelves are close to the table: the helper does the full loop including the bin scan, and you do the pieces that need judgment (condition, flaws, anything unusual) or take photos.

Things to know when two people work at once:

- Preprinted numbered labels are safe to share. Each number can only be used once. Scanning a used label says so.
- Both of you can create batches at the same moment. Item numbers may interleave, and that is fine: labels print by batch, so each of you gets exactly your own. Tested.
- Each of you can count a different bin at the same time. A count is saved as you scan, so it carries on after a reload or on another phone.

## Daily rhythm

Keep sessions short enough to finish cleanly.

| When | What |
|---|---|
| Start | Check the label stack. Print a run if low. Open Get Organized. |
| Work | One area of the room at a time. Finish a tote or rack before starting another. |
| Every full bin | Change bin, scan the next |
| End | Everything labeled is in a bin, including the holding bin. Nothing labeled is left loose. |
| End | Glance at "How it's going". Note the number of items accounted for. |
| Weekly | Pick three bins and use **Count a bin** to check that what is there matches the app |
| Monthly | **Download all my data** and the photo backup (More, Import & Export) |

Orders still come first. If something sells that is not labeled yet, label and shelve it through the loop before you pack it, so the sale has an item number.

## What to skip for now

| Skip | Why it can wait | Where it gets done later |
|---|---|---|
| Costs | The app keeps "cost unknown" separate and never counts it as $0 | Purchases, Costs to sort out |
| Receipts | Matching happens after items exist | Purchases, Receipts |
| Full photo sets | One quick photo, or none, is enough to find the item | Photos, "Waiting for photos" |
| Matching to a product | Quick names are searchable | The item page, "Match it to a product" |
| Condition notes and measurements | Needed for listing, not for finding | The item page |
| Listings you already have up elsewhere | Recorded once the item has a number | Listings |
| Exact sorting by brand or size | Search finds any item wherever it sits | |

Do not skip: the label, the scan, and the bin. An item without a bin shows under "still need a spot".

## How costs and receipts get matched later

Once items are labeled, work through money a little at a time. All of this needs money access.

1. **Record what you remember buying.** More, Purchases, add a purchase for each haul: supplier, date, total. Tick "I don't know what I paid" or "This is my best guess" where that is the truth.
2. **Upload receipts as you find them.** More, Purchases, Receipts. Check the details. Each becomes a purchase or attaches to one you already entered. The app warns about the same file twice and about a likely duplicate purchase.
3. **Attach items to their purchase.** Open the purchase and scan the items, or type item numbers or a range.
4. **Split the cost.** Evenly, by retail price, or by hand. The shares always add up to the purchase total exactly.
5. **Work the queue.** More, Purchases, **Costs to sort out** groups items that still have no cost. Give a group a cost in one step, link it to a purchase, or set it aside as "still unknown".

What to expect:

- A cost from a receipt shows as exact. A cost you estimated shows as best guess. Both are labeled on reports.
- Items already sold before their cost was known get the right profit as soon as you set the cost. You do not have to redo the sale.
- Until then, Money says "provisional" and lists why.
- Reading receipts with AI is Built, not yet run. Entering the details by hand always works.
- If you have a spreadsheet of old inventory, purchases or sales, see [06 Data import and export](06-data-import-export.md).

## Progress measures

All of these are on **More, Get Organized**, under "Is the backlog getting smaller?".

| Measure | What it tells you | Good direction |
|---|---|---|
| Items accounted for | Items with a number, with today's and the last 7 days' counts | Up, every session |
| Items inventoried each day | Bars for the last 14 days, by your own calendar day | Steady. A flat week is fine; it is information, not a grade. |
| About this many left | Only shown if you typed your own estimate of the total. The app never makes this number up. | Toward zero |
| Labels left on your roll | Your label stack | Print more before it reaches zero |
| On a shelf or in a bin | Share of on-hand items with a place | Toward all of them |
| Have a photo | Share with at least one photo | Up, after the labeling push |
| Listed for sale right now | Share currently listed | Up, once photos exist |
| Cost backed by a receipt | Share with an exact cost (money access only) | Up, over weeks |
| Details still to fill in | Items missing a shelf, photo, product or size | Toward zero, at your own pace |
| Receipts not matched to a purchase yet | Receipts waiting for review (money access only) | Toward zero |
| Shelf space used | Bins that have a size set, each counted once | Watch it before buying more |

A simple way to judge the push: write down "Items accounted for" at the end of each session. When a full session adds almost nothing because there is nothing left unlabeled, the recovery is done and the catch-up work (photos, costs, listings) takes over. Use **Work Session** for that. It lines up photos, shelving and costs in small pieces.
