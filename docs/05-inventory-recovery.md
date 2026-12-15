# Inventory recovery playbook

For Kaitlyn. This is the plan for getting the inventory you already own, tens of thousands of dollars of it with no labels, into the app.

**The one goal:** every item has a number and a place. Costs, receipts, photos and listings come later. The app is built to let you do it in that order.

**Status:** the steps below use screens whose logic is Tested, and the Get Organized screen loads in the browser test. The full loop has not been run with a real label printer, scanner or phone. Do the first print test in [04 Hardware and printing](04-hardware-and-printing.md) before day one. Throughput on your shelves is unknown. Time your first session and plan from that.

## Before you start (prep)

| Do this | Why |
|---|---|
| Finish Rob's first-run checklist in [03 Deployment](03-deployment.md) | Confirms sign-in, photos and printing work on the live site |
| Pass the first print test with your printer and scanner | A label that will not scan wastes the whole run |
| Buy enough label stock for a first week | Running out mid-session breaks the rhythm |
| Clear one table as the labeling station | Unlabeled on the left, labeled on the right |
| Decide your shelving units and give each a letter | The app names every spot from that letter |
| Have bins or totes on the shelves before you start | An item needs a place to go the moment it is labeled |
| Charge the phone or iPad and the scanner | |

Do not sort the inventory first. Sorting by brand or size before labeling is extra handling. Label things in the order they come to hand, and let search do the sorting.

## Shelf setup

1. Open **More, Shelves & Bins** and add each shelving unit. Example: unit A with 4 shelves and 3 bins per shelf gives `A-01-01` to `A-04-03`.
2. Add garment racks the same way (they get codes like `R-01`).
3. Optional: set how many items each bin holds. Home and Get Organized then show how much space is left. Put the limit on bins, not on both a shelf and its bins.
4. Print the labels: **More, Labels, Shelf and bin labels**. Select a whole unit at a time.
5. Stick each label where you can scan it without moving anything.
6. Add a "holding" bin or two for things you cannot place yet. An item in a holding bin is still accounted for.

Keep codes in the app's pattern (letter, shelf, bin). Free-form names such as `PHOTO` only work from a scanned label, not when typed.

## Label run sizes

Use **More, Labels, Blank numbered labels**. The app sets the numbers aside and prints them. A number becomes a real item when you stick the label on something and scan it.

| Guideline | Reason |
|---|---|
| Print about one session's worth at a time. A suggestion to start: 100 to 200. | Unused printed labels stay "waiting". They are not lost, but a big pile is easy to mix up. |
| Never more than 1,000 in one go | That is the most the app puts in one PDF |
| Print the next run when the stack gets low, not before | Get Organized shows "Labels printed, not used yet" |
| Keep labels in number order on the roll or sheet | Gaps are fine, but order makes a lost label easy to spot |
| If a label is damaged before use, throw it away | Its number simply stays unused. Numbers are never reused. |

The first test session tells you how many you really get through. Adjust from there.

## The loop, working alone

Open **More, Get Organized** and go to step 3, "Label, describe, shelve".

1. Pick up an item. Stick the next label on it (on the tag, the bag, or a hangtag for clothing).
2. Scan the label.
3. Tap what it is: kind of thing, brand, size. Add a few words if they help ("floral maxi dress"). Blank is allowed.
4. Photo only if it takes two seconds. Otherwise skip.
5. Scan the bin. It stays selected for the next items.
6. **Save and next.**

When a bin is full, tap **Change bin** and scan the next one.

For a stack of identical new items, use **Add Item, A batch of the same thing** instead. It creates all of them at once, prints their labels together, and puts them all in one bin with one scan.

## The two-person flow

A helper roughly doubles the hands. Set them up so they can do everything in the loop and see no money.

### Give the helper a restricted account

1. **More, Team, Add a person.**
2. Role: **Inventory assistant**.
3. Leave **Can see money** off.
4. Set an **End date** for the last day they will help. Access ends by itself the day after.
5. Give them the temporary password in person.

What an Inventory assistant can do: add and edit items, products and shelves, move items, count bins, take photos, print labels. What they cannot see: costs, purchase amounts, sale prices, profit, receipts, the team. This is enforced by the database and is Tested.

### Split the work

| Person | Station | Job |
|---|---|---|
| A (helper) | Labeling table, with the label stack and a phone or scanner | Stick a label, scan it, tap kind, brand and size, **Save and next**. Leaves the bin for person B, or scans a holding bin. |
| B (you) | The shelves, with a second phone | Carries labeled items to the shelves. In **Scan**, **Put away**: scan the bin once, then every item going into it. |

Why this split works: you know where things should live, and the helper does not need to. Each of you signs in on your own device with your own account, so the record shows who did what.

Alternative when shelves are close to the table: the helper does the full loop including the bin scan, and you do the pieces that need judgment (condition, flaws, anything unusual) or take photos.

Things to know when two people work at once:

- Preprinted numbered labels are safe to share. Each number can only be used once. Scanning a used label says so.
- If both of you create batches at the same moment with **Add Item**, the item numbers can interleave. For batches of 150 or fewer the label link lists the exact items, so the right labels print. For bigger batches, do not both create at the same instant.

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

All of these are on **More, Get Organized**, under "How it's going". Home shows several too.

| Measure | What it tells you | Good direction |
|---|---|---|
| Items accounted for | Items with a number | Up, every session |
| Labels printed, not used yet | Your label stack | Low and steady |
| On a shelf or in a bin | Share of on-hand items with a place | Toward all of them |
| "N still need a spot" | Items labeled but not shelved | Toward zero at the end of each session |
| Have a photo | Share with at least one photo | Up, after the labeling push |
| Listed for sale right now | Share currently listed | Up, once photos exist |
| Cost backed by a receipt | Share with an exact cost (money access only) | Up, over weeks |
| Receipts not matched to a purchase yet | Receipts waiting for review (money access only) | Toward zero |
| Shelf space used | Only counts bins that have a size set | Watch it before buying more |

A simple way to judge the push: write down "Items accounted for" at the end of each session. When a full session adds almost nothing because there is nothing left unlabeled, the recovery is done and the catch-up work (photos, costs, listings) takes over. Use **Work Session** for that. It lines up photos, shelving and costs in small pieces.
