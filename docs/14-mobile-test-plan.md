# 14. iPhone and iPad test plan

A supervised test script for a real iPhone and a real iPad. Written 2026-12-15.

**Why this exists.** No iPhone or iPad has ever opened this app. Everything below was built and then checked only in a desktop test browser (headless Chromium) and in automated tests. That proves the app's own logic. It does not prove Safari, the iOS camera, HEIC photos, the home screen app, or a weak cell signal. Until this script passes on real devices, every item here is **Built, not yet run**.

**Who.** Kaitlyn holds the device. Rob sits next to her with this page and ticks the boxes. Plan 90 minutes for the iPhone and 45 for the iPad. Part K needs a second short visit on another day.

**What "send back" means.** When a step fails, stop that step, take a screenshot (side button + volume up), and send Rob's developer: the step number, the screenshot, the device model and iOS version (Settings > General > About), whether it was Safari or the home screen app, and anything listed in that step's last column. Then carry on with the next step unless it says stop.

---

## Before you start

| Need | Detail |
|---|---|
| The development site | Deployed, with test data only. Never run this script against real business data. Address: ______________________ |
| Sign-ins | One owner sign-in and one helper (inventory assistant) sign-in. |
| iPhone | Model: __________ iOS: ________ |
| iPad | Model: __________ iPadOS: ________ |
| A non-Apple screen | A Windows PC or Android phone with Chrome, signed in as the owner. Used in part G. |
| Printed labels | From the app (Labels): 5 item labels as Code 128, 1 item label as QR, 1 shelf label as Code 128, 1 long-named bin label that prints as QR (for example GARAGE-RACK-12). Printed on the real label printer if it has arrived, otherwise on paper at 100% size. |
| A product with a retail barcode | Anything with a UPC on the tag or box. |
| 6 test items in the app | Created on the development site, with the 6 item labels above stuck to 6 real things. |
| Camera format | iPhone Settings > Camera > Formats > **High Efficiency** (this makes HEIC photos). Note it here if it was already set: ______ |
| Optional | A Bluetooth barcode scanner, paired to the iPhone as a keyboard. An AI key on the development site (part L). |

Record the build being tested (Settings page in the app, or the deployment date): ______________________

---

## A. iPhone Safari basics

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| A1 | Open the development address in Safari. Sign in as the owner. | Home screen of the app appears. No horizontal scrolling. Bottom bar shows Home, Scan, Add Item, Orders, Inventory. | ☐ Pass ☐ Fail | Screenshot. The exact address typed. |
| A2 | Rotate the phone sideways and back. | Layout follows and returns. Nothing is cut off. | ☐ Pass ☐ Fail | Screenshot in the broken position. |
| A3 | Tap each of the five bottom tabs, then More. | Each opens in under about 3 seconds on Wi-Fi. No blank screens. | ☐ Pass ☐ Fail | Which tab. Screenshot. |
| A4 | Open More > Photos. Read the page. | An "Put Resale Studio on your home screen" card is shown near the bottom (Safari tab only). | ☐ Pass ☐ Fail | Screenshot of the whole Photos page. |
| A5 | Close Safari completely (swipe it away). Open Safari again and go to the address. | Still signed in. No sign-in screen. | ☐ Pass ☐ Fail | How long Safari was closed. Screenshot. |

## B. Home screen app (install)

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| B1 | In Safari tap Share, then **Add to Home Screen**, then Add. | A "Resale Studio" icon appears on the home screen with the app's icon (not a screenshot of the page). | ☐ Pass ☐ Fail | Screenshot of the home screen. |
| B2 | Tap the new icon. | Opens full screen with no Safari address bar. It asks you to sign in (this is normal the first time: the home screen app keeps its own sign-in, separate from Safari). | ☐ Pass ☐ Fail | Screenshot. Say whether an address bar is visible. |
| B3 | Sign in as the owner. Go to More > Photos. | The "home screen" card from A4 is **not** shown here. | ☐ Pass ☐ Fail | Screenshot. |
| B4 | Press the home gesture, wait 1 minute, tap the icon again. | Returns to where you were, still signed in. | ☐ Pass ☐ Fail | Screenshot. |
| B5 | Swipe the app away completely. Tap the icon. | Opens, still signed in. | ☐ Pass ☐ Fail | Screenshot. Time since B3. |

**Use the home screen app for every part from here on**, unless a step says Safari.

## C. Camera permission

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| C1 | Tap Scan. Tap the round camera button. | iOS asks to allow the camera. | ☐ Pass ☐ Fail | Screenshot of what appeared instead. |
| C2 | Tap **Don't Allow**. | A message titled "The camera is turned off for this app." with numbered steps. The scan box still works. A small line at the bottom of the message says "If you ask for help, mention this: ..." | ☐ Pass ☐ Fail | Screenshot of the message, including the small line. |
| C3 | Follow the steps in that message exactly as written. Then tap the camera button again. | The camera picture appears. | ☐ Pass ☐ Fail | **Important:** write down which step actually worked, or what you had to do instead. The wording of these steps was written without a device and may need correcting. |
| C4 | Swipe the app away. Open it, tap Scan. | The camera comes on by itself (the app remembers you left it on). Note whether iOS asks for permission again: ☐ asked again ☐ did not ask. | ☐ Pass ☐ Fail | Screenshot. Whether it asked again. |
| C5 | Tap the camera button to turn it off. Swipe the app away, open it, tap Scan. | Camera stays off until you tap the button. | ☐ Pass ☐ Fail | Screenshot. |
| C6 | Repeat C1 to C3 in **Safari** (not the home screen app). | Same, except the message is titled "The camera is turned off for this site." and its steps mention the address bar button and Website Settings. | ☐ Pass ☐ Fail | Screenshot. Which step worked. |

## D. Barcode and QR scanning with the camera

Hold the phone 4 to 8 inches from the label, in normal room light.

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| D1 | Scan screen, camera on. Point at a Code 128 item label. | Read within about 2 seconds. The frame flashes green, a short high chirp plays (ringer switch on, volume up), and the item opens or is shown. | ☐ Pass ☐ Fail | Photo of the label taken with another phone, showing its size next to a coin. How long it took. Whether there was sound. |
| D2 | Keep the same label in view for 10 seconds. | It is read once, not again and again. | ☐ Pass ☐ Fail | How many times it fired. |
| D3 | Move the label away for 3 seconds and bring it back. | It is read again (once). | ☐ Pass ☐ Fail | What happened. |
| D4 | Scan the other 4 Code 128 item labels, one after another. | 4 of 4 read, each within about 2 seconds. Tally: ___ of 4. | ☐ Pass ☐ Fail | Which labels failed. Photo of them. |
| D5 | Scan the QR item label. | Read within about 2 seconds. Same item number as printed under it. | ☐ Pass ☐ Fail | Photo of the label. |
| D6 | Scan the shelf label (Code 128) and the long-named bin label (QR). | Each opens the right shelf or bin. | ☐ Pass ☐ Fail | Which one failed. Photo. |
| D7 | Add Item > scan the tag's barcode. Scan the retail UPC on a product. | The number under the bars appears. | ☐ Pass ☐ Fail | Photo of the barcode. The number the app showed. |
| D8 | Dim the room or step into a closet. Scan a Code 128 label. Look for a flashlight button at the bottom right of the camera picture. | Either a flashlight button is shown and turns the phone's light on and off, **or** there is no button at all (some iOS versions don't let web apps control the light). Record which: ☐ button, works ☐ button, does nothing ☐ no button. | ☐ Pass ☐ Fail ("button, does nothing" is a fail) | iOS version. Screenshot. |
| D9 | Orders > pick or pack an order on the development site. Scan an item that does **not** belong. | A clear red "wrong item" message and a different, lower sound than the normal chirp. iPhones do not vibrate from web apps, so sound and the red message are the only signals. Record: ☐ heard a different sound ☐ no sound. | ☐ Pass ☐ Fail | Whether the ringer switch was on. Screenshot. |
| D10 | Flip the ringer switch to silent. Scan a label. | Record whether the chirp still plays: ☐ yes ☐ no. Either is acceptable; this is to learn how it behaves. | ☐ Noted | Nothing. |

## E. Typing and a handheld scanner

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| E1 | Open Scan with the camera off. Look at the scan box. | The box shows "(scanner ready)". The on-screen keyboard is **not** showing. | ☐ Pass ☐ Fail | Screenshot. |
| E2 | Tap the keyboard button next to the box. | The on-screen keyboard appears and the box is ready to type in. | ☐ Pass ☐ Fail | Screenshot. Say how many taps it took. |
| E3 | Type an item number (for example ITM-000001) and tap Go. | The item opens. | ☐ Pass ☐ Fail | Screenshot. |
| E4 | Tap the keyboard button again. | The keyboard goes away. | ☐ Pass ☐ Fail | Screenshot. |
| E5 | *(Only with a Bluetooth scanner paired.)* Scan screen, keyboard hidden. Pull the trigger on an item label. | The item is read without the on-screen keyboard popping up. | ☐ Pass ☐ Fail ☐ No scanner | Scanner make and model. What appeared in the box. |
| E6 | *(Bluetooth scanner.)* Tap an empty part of the page, then scan a label. | Still read, even though the box was not selected. | ☐ Pass ☐ Fail ☐ No scanner | What happened. |
| E7 | *(Bluetooth scanner.)* Scan 10 labels in a row as fast as is comfortable. | 10 of 10 read, none doubled, none merged together. Tally: ___ of 10. | ☐ Pass ☐ Fail ☐ No scanner | What the misreads looked like. |

## F. Taking photos

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| F1 | More > Photos. Scan a test item's label. | The guided photo screen opens with the first photo named (for example "Front"). | ☐ Pass ☐ Fail | Screenshot. |
| F2 | Tap **Take photo**. | The iPhone camera opens directly (rear camera). | ☐ Pass ☐ Fail | Screenshot of what opened. |
| F3 | Take the photo, tap Use Photo. | You are back in the app at the **next** photo on the list within about 2 seconds, without waiting for the upload. A progress bar shows while it uploads, then "Front saved". The photo appears under "This item's photos". | ☐ Pass ☐ Fail | Screenshot. Roughly how long until "saved". |
| F4 | Take the remaining photos on the list, one after another, without waiting. | Each is ticked off. At the end "All photos taken". Every photo appears in the gallery. | ☐ Pass ☐ Fail | How many are missing. Screenshot of the gallery. |
| F5 | Tap "Add an extra photo" and take one. | It appears as "Extra". | ☐ Pass ☐ Fail | Screenshot. |
| F6 | Open Inventory, find the same item, open it. | All the photos are there, upright (not sideways). | ☐ Pass ☐ Fail | Screenshot. Say which photos are rotated. |

## G. HEIC photos

The camera is set to High Efficiency, so the photos from part F are HEIC.

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| G1 | On the iPhone, open the item from F on the Photos screen. | Every photo shows as a picture. | ☐ Pass ☐ Fail | Screenshot. |
| G2 | On the **Windows PC or Android phone** in Chrome, open the same item's Photos screen (More > Photos, type the item number). | Every photo shows as a picture there too. This works because the iPhone made a JPEG display copy of each HEIC photo. | ☐ Pass ☐ Fail | Screenshot from that device. How many tiles say "Preview not available on this device, original is saved". |
| G3 | If any tile in G2 said "Preview not available": open the same screen on the iPhone again, wait 20 seconds, then reload the page on the PC. | The tile now shows the picture (the iPhone filled in the missing copy). | ☐ Pass ☐ Fail ☐ Not needed | Screenshot of both devices. |
| G4 | Rob: in the storage bucket, open `photos/<item number>/`. | For each photo there is one `.heic` file (the original, several MB) and one `.view.jpg` beside it, plus a small `.ai.jpg`. Download one `.heic` and open it on a Mac or iPhone: it is the full-size original. | ☐ Pass ☐ Fail | The file list for that folder with sizes. |
| G5 | Known gap, record only: on the PC, open the same item from **Inventory**. | Photos taken as HEIC may show as broken images on Inventory, Listings and other screens that have not been switched to the display copy yet (see the request in `docs/_notes/w2-mobile.md`). Record: ☐ show fine ☐ broken. | ☐ Noted | Nothing. |
| G6 | iPhone Settings > Camera > Formats > **Most Compatible**. Take one more photo of a test item. | Saved and shown everywhere, as in part F. (This is the fallback if HEIC proves troublesome.) | ☐ Pass ☐ Fail | Screenshot. |

Set the camera format back to what it was before the test.

## H. Large uploads

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| H1 | On Wi-Fi, take a detailed photo (a patterned fabric fills the frame) on the Photos screen. | Saved. Rob checks its size in the bucket: ______ MB. | ☐ Pass ☐ Fail | Screenshot. The message shown. |
| H2 | If the phone has a 48 MP or ProRAW setting, turn it on and take one photo on the Photos screen. | Either it saves (file under 25 MB) or the app says "That file is larger than 25 MB..." and nothing is lost on the phone. It must not fail silently. | ☐ Pass ☐ Fail ☐ No such setting | Screenshot. The file size from the Photos app. |
| H3 | Turn Wi-Fi off (cellular only). Take 3 photos in a row on the Photos screen. | All 3 save. The progress bar moves. You can keep shooting while they upload. Time for all three to say saved: ______ seconds. | ☐ Pass ☐ Fail | Signal bars. Screenshot of the waiting chip if one is shown. |
| H4 | Purchases > add a receipt. Photograph a long paper receipt. | Saved and shown for review. | ☐ Pass ☐ Fail | Screenshot. The message shown. |

## I. Poor and no connection

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| I1 | Photos screen, on a test item. Turn on **Airplane Mode**. Take 3 photos. | Each one is accepted and you move to the next. An amber message says it is saved on this phone and will upload by itself. A chip reads "3 photos waiting to upload · no connection". | ☐ Pass ☐ Fail | Screenshot. |
| I2 | Tap the chip. | A list of the 3 photos, each "Waiting for a connection. It's saved on this device.", with Retry, Save to my phone and Remove. | ☐ Pass ☐ Fail | Screenshot. |
| I3 | Still in Airplane Mode: swipe the app away completely. Wait 1 minute. Open it. Go to More > Photos. | (You may see "You're offline." first: that is correct. Turn Airplane Mode off, tap Try again, then turn it back on if the page loaded.) The chip still says 3 photos waiting. **Nothing was lost by closing the app.** | ☐ Pass ☐ Fail | Screenshot. How many are listed. **Stop and report if any are missing.** |
| I4 | Turn Airplane Mode off. Keep the app open on the Photos screen. | Within about 30 seconds the chip counts down and disappears without you tapping anything. | ☐ Pass ☐ Fail | Screenshot after 1 minute. |
| I5 | Open the item. | Exactly 3 new photos. No duplicates. | ☐ Pass ☐ Fail | Screenshot of the gallery. The count. |
| I6 | Airplane Mode on. Take 1 photo. Tap the chip, tap **Save to my phone** on it. | iOS offers to save or shows the file (Downloads in the Files app). The saved file opens as the photo. | ☐ Pass ☐ Fail | Screenshot of what iOS showed. |
| I7 | Tap **Remove** on that photo and confirm. Turn Airplane Mode off. | The chip disappears. The item does not gain that photo. | ☐ Pass ☐ Fail | Screenshot. |
| I8 | *(If available)* Settings > Developer > Network Link Conditioner > **Very Bad Network**, enable. Take 2 photos. | They upload slowly with a moving progress bar, or wait and retry by themselves. Both arrive once. Time: ______ . | ☐ Pass ☐ Fail ☐ Not available | Screenshot of the chip and its list. |
| I9 | *(If available)* Network Link Conditioner > **100% Loss**. Take 1 photo. Then turn the conditioner off. | Waits, then uploads by itself within about a minute of turning it off (or at once with "Try again now"). | ☐ Pass ☐ Fail ☐ Not available | Screenshot. |
| I10 | Without the conditioner: walk to the worst-signal spot in the storage area (garage, basement). Take 5 photos. Walk back. | All 5 arrive, once each, by themselves. | ☐ Pass ☐ Fail | How many arrived. Screenshot of the list. |
| I11 | Take a photo, and while the progress bar is moving, switch to another app for 30 seconds, then come back. | It finishes after you return (iOS pauses web apps in the background; the upload restarts). One photo, not two. | ☐ Pass ☐ Fail | Screenshot of the gallery. |
| I12 | Photos waiting to upload (Airplane Mode, 2 photos). In the app go to More > Settings and sign out. Sign in again. Turn Airplane Mode off. | The 2 photos are still listed after signing in and then upload. | ☐ Pass ☐ Fail | Screenshot. |

## J. App updates

Rob deploys a small change to the development site while the app is open on the phone.

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| J1 | With the home screen app open, Rob deploys. Switch to another app and back. | Within a minute a dark pill appears at the top: "A new version is ready, tap to refresh". The page does **not** reload by itself. | ☐ Pass ☐ Fail | Screenshot. How long you waited. |
| J2 | Airplane Mode on, take 1 photo so one is waiting. Airplane Mode off for a moment only if needed to see the pill. Tap the pill. | The app refreshes. The waiting photo is still listed in the chip afterwards and then uploads. | ☐ Pass ☐ Fail | Screenshot before and after. |

## K. Staying signed in across days

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| K1 | Note the date and time: __________. Leave the home screen app signed in. Do not open it for at least 24 hours. | | | |
| K2 | Next day, open the home screen app. Date and time: __________. | Opens signed in. No sign-in screen. | ☐ Pass ☐ Fail | Hours since K1. Screenshot. |
| K3 | Do the same in a Safari tab (signed in on day 1, opened on day 2). | Signed in. | ☐ Pass ☐ Fail | Hours. Screenshot. |
| K4 | After **8 days** without opening the home screen app, open it. Date: __________. | Signed in. | ☐ Pass ☐ Fail | Days. Screenshot. This one decides whether she will be asked to sign in after a week away. |
| K5 | After 8 days without opening the **Safari tab**, open it. | Record: ☐ signed in ☐ asked to sign in. Safari clears some saved data for sites not visited in 7 days; the home screen app is not subject to that. If Safari asks for sign-in, that is a reason to use the home screen app, not a bug to fix. | ☐ Noted | Nothing. |
| K6 | Before leaving for the 8 days in K4, put 1 photo in the waiting list in a **Safari tab** (Airplane Mode) and leave it. After 8 days open that tab. | Record whether the waiting photo is still there: ☐ yes ☐ gone. If gone, this confirms photos must not be left waiting in a Safari tab for a week; the home screen app is the safe place. | ☐ Noted | Nothing. |

## L. AI help (only when a key is set on the development site)

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| L1 | Open `/ai` on the development site (type the address after the site name). | Status "Set up", the model name Rob chose, "Last test: Not tested yet". | ☐ Pass ☐ Fail | Screenshot. |
| L2 | Tap **Test AI now**. | Green "It worked" with a reply, the model name, seconds, and token counts. A row appears under Recent requests. | ☐ Pass ☐ Fail | Screenshot of the whole message. This is the first real AI request the app has ever made, so send the screenshot even when it passes. |
| L3 | Enter the two prices for that model from the provider's price list, set "Most requests in one day" to 3, save. | Saved. | ☐ Pass ☐ Fail | Screenshot. |
| L4 | Photos screen, an item with a clear brand-label photo and size-tag photo. Tap "Suggest details from photos". | Suggestions with confidence badges within about 30 seconds. Brand and size match the tags exactly, or are blank. Nothing on the item has changed yet. | ☐ Pass ☐ Fail | Screenshot of the suggestions and a photo of the real tags. **Report any brand or size that is not on the tags.** |
| L5 | Accept the brand. Leave the others. | Only the brand is saved. | ☐ Pass ☐ Fail | Screenshot. |
| L6 | Ask twice more, then once more. | The last one says "AI limit reached for today, manual entry still works." Taking photos and adding items still works. | ☐ Pass ☐ Fail | Screenshot. |
| L7 | Back on `/ai`. | Today shows 3 of 3. This month's requests, tokens and an estimated cost are shown. Raise the daily limit again. | ☐ Pass ☐ Fail | Screenshot. |
| L8 | Purchases > add a receipt (photo), then a PDF receipt. Listings > a draft > "Write it for me". | Each returns suggestions for review, or a clear message that it couldn't, and the screen still lets you type everything by hand. | ☐ Pass ☐ Fail | Screenshot of each. |

## M. iPad Safari

Repeat on the iPad, in Safari and as a home screen app. Use the same step numbers with "iPad" in front when reporting.

| # | Do this | Expected result | Pass / Fail | If it fails, send |
|---|---|---|---|---|
| M1 | A1 to A3 in portrait and landscape. | Layout uses the wider screen sensibly; nothing overlaps. In landscape on a large iPad the side menu may replace the bottom bar. | ☐ Pass ☐ Fail | Screenshot in each direction. |
| M2 | B1 to B5 (Share is at the top right on iPad). | As on iPhone. | ☐ Pass ☐ Fail | Screenshot. |
| M3 | C1 to C3. | As on iPhone. | ☐ Pass ☐ Fail | Screenshot. Which step worked. |
| M4 | D1, D5, D6 with the rear camera. | Read within about 3 seconds (iPad cameras focus more slowly up close; hold the label 8 to 12 inches away). | ☐ Pass ☐ Fail | Photo of the label. Distance that worked. |
| M5 | E1 to E4. With a keyboard case attached, also type an item number and press Return on the Scan screen. | As on iPhone. With a keyboard case the scan box is a normal text box. | ☐ Pass ☐ Fail | Screenshot. |
| M6 | F1 to F4, G1. | As on iPhone. | ☐ Pass ☐ Fail | Screenshot. |
| M7 | I1 to I5 (use Wi-Fi off instead of Airplane Mode on a Wi-Fi-only iPad). | As on iPhone. | ☐ Pass ☐ Fail | Screenshot. |
| M8 | Split View: put the app beside another app at half width. | Layout switches to the narrow version and stays usable. | ☐ Pass ☐ Fail | Screenshot. |

---

## Result

| Part | iPhone | iPad |
|---|---|---|
| A Safari basics | ☐ Pass ☐ Fail | ☐ Pass ☐ Fail |
| B Home screen app | ☐ Pass ☐ Fail | ☐ Pass ☐ Fail |
| C Camera permission | ☐ Pass ☐ Fail | ☐ Pass ☐ Fail |
| D Barcode and QR | ☐ Pass ☐ Fail | ☐ Pass ☐ Fail |
| E Typing and handheld scanner | ☐ Pass ☐ Fail | ☐ Pass ☐ Fail |
| F Photo capture | ☐ Pass ☐ Fail | ☐ Pass ☐ Fail |
| G HEIC | ☐ Pass ☐ Fail | ☐ Pass ☐ Fail |
| H Large uploads | ☐ Pass ☐ Fail | n/a |
| I Poor connection | ☐ Pass ☐ Fail | ☐ Pass ☐ Fail |
| J Updates | ☐ Pass ☐ Fail | n/a |
| K Staying signed in | ☐ Pass ☐ Fail | n/a |
| L AI help | ☐ Pass ☐ Fail ☐ No key yet | n/a |

**Do not start real photo work until parts C, D, F, G, H and I pass on the iPhone.** A fail in I3 or I5 (a photo lost or doubled) stops everything until it is fixed.

Tested by: ______________  Supervised by: ______________  Date: ______________

---

## What was checked without a device, and what that does and does not show

Run on 2026-12-15 in headless Chromium 160 and Node 22. Scripts: `node e2e/mobile-scan.mjs` (30 checks passed) and `node e2e/mobile-queue.mjs` (55 checks passed). Unit tests: `tests/uploads.test.ts`, `tests/photos.test.ts`, `tests/ai.test.ts`.

| Area | Checked here | Still needs the device |
|---|---|---|
| Camera scanning | The app's scanner read Code 128, QR, EAN-13, UPC-A and EAN-8 from video fed in as a fake camera, in 0.3 to 1.3 seconds. A resting label is read once. Code 39 is ignored. | A real lens: focus distance, glare on glossy labels, motion, low light, small printed labels. Parts D and M4. |
| Camera permission messages | The right message appears for "refused" in Safari, in the home screen app, and for "no camera", using a simulated refusal. | Whether the written steps match the real iOS menus. Parts C2, C3, C6. |
| Sound | The audio starts after the first tap and both tones are scheduled. | Whether it is audible, and how the ringer switch affects it. Parts D1, D9, D10. |
| Torch | The button is hidden when the camera reports no light. | Whether iOS Safari reports one at all. Part D8. |
| On-screen keyboard | The scan box holds the keyboard down on a touch screen and the keyboard button switches it. Keys typed with nothing focused are still read. | iOS keyboard behaviour and a real Bluetooth scanner. Part E. |
| Waiting-work queue | Photos kept in the browser's own storage survive a reload and a full browser restart, upload once each, retry by themselves, wait while signed out or offline, stay listed with a reason when refused, and can be saved back as the untouched original. | Safari's storage rules, background behaviour, real weak signal. Parts I and K6. |
| Large uploads | A 9.9 MB photo went straight to storage over a throttled connection with progress, byte for byte. A dropped upload was retried whole. | A real phone photo to a real Supabase bucket. Part H. |
| Supabase upload request | The Supabase SDK built the signed-upload request and it arrived intact (address, token, headers, body) at a stand-in server. | A real Supabase project. First-run checklist item 4. |
| HEIC | An unreadable HEIC is uploaded untouched and marked as needing a display copy; a readable one gets a separate JPEG display copy and the original is unchanged. Chromium cannot decode real HEIC, so a JPEG labelled as HEIC stood in for it. | Safari decoding a real HEIC from the iPhone camera. Part G. |
| Service worker | Caches only static build files. Offline page shown with no connection. A new version waits for a tap and waiting work survives the refresh. | Install to home screen and updates on iOS. Parts B and J. |
| Staying signed in | Nothing in this work signs anyone out or redirects to sign-in from background work. | Real cookie lifetime on iOS over days. Part K. |
