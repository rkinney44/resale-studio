# Hardware and printing

For Kaitlyn and Rob. Updated 2026-12-15.

**Status in one line:** the app makes print-ready label PDFs and a spreadsheet for label software. That is the whole printing path, and it is **Tested** in software (page sizes, barcodes that decode back to the right text, parts, tracking). **No printer, scanner, iPhone or iPad has been tried.** Do the hardware acceptance test near the bottom of this page before printing a batch, and the 100-item trial before starting the big recovery.

The three status words used on this page:

- **Tested**: run here, in software, with the result checked.
- **Built, not yet run**: the code exists but needs a real printer, scanner or phone to prove.
- **Not built**: does not exist.

Printing straight from the browser to a printer is **Not built**, and the section "Why the app prints through PDF" explains why that is the right call for now.

## What is new in this version

| Feature | Status |
|---|---|
| Batches: every batch made on Add Item, and every roll of preprinted labels, is recorded (`BAT-000012`). Labels print by batch, never by a number range, so two people adding at the same moment cannot get each other's labels. | Tested (two overlapping saves with interleaved numbers) |
| Printed tracking: a label counts as printed only after "They printed fine". Opening or downloading the PDF records nothing. | Tested |
| "Only labels not printed yet", per batch, per purchase and per shelf range | Tested |
| Reprint with a reason (damaged, lost, wrong size), kept in the item's label history | Tested |
| Purchase labels for boxes and bags (purchase number, supplier, date, piece count; never money) | Tested in software, including decoding the barcode |
| 4 x 6 inch shipping label page from an order's label file | Tested in software (page is exactly 4 x 6 in; access rules) |
| Runs up to 5,000 labels, split into parts of 500 | Tested |
| Rolls: reserve once, print in parts, labels left, throw away a damaged unused label | Tested |
| All of the above on a real printer | Built, not yet run |

## Which device can print what

Every statement in this table that says what a printer can do comes from its maker's page, read 2026-12-15. Sources are numbered in "Sources" below. "From the app" always means: the app makes a PDF and the device's own print screen prints it.

| Printer | From iPhone | From iPad | From Windows | From Mac | Connection | Status here |
|---|---|---|---|---|---|---|
| **Brother QL-800** (she owns it) | No. USB only [1][2]. | No. USB only [1][2]. | Yes, with Brother's driver, PDF at 62 x 29 mm paper | Yes, with Brother's driver, PDF at 62 x 29 mm paper | USB only. No Wi-Fi, no Bluetooth, no AirPrint listed [1][2]. | PDF Tested in software. Printing: Built, not yet run. |
| **Brother QL-810W** | Per Brother: AirPrint or the iPrint&Label app, over Wi-Fi [3] | Same [3] | Yes, driver, USB or Wi-Fi | Yes, driver, USB or Wi-Fi | Wi-Fi and USB. No Bluetooth, no Ethernet [3]. | Built, not yet run. Small page size over AirPrint is **unverified**. |
| **Brother QL-820NWB** | Per Brother: AirPrint and iPrint&Label "when connected to a wireless network" [4][5] | Same [4][5] | Yes, driver | Yes, driver | Wi-Fi, Ethernet, Bluetooth, USB [4] | Built, not yet run. Small page size over AirPrint is **unverified**. |
| **Brother QL-1110NWB** | Per Brother: AirPrint and iPrint&Label over a wireless network [6] | Same [6] | Yes, driver | Yes, driver | Wi-Fi, Ethernet, Bluetooth, USB [6] | Not recommended here (4 inch printer; she has a Rollo). Built, not yet run. |
| **Rollo USB, X1038** (she owns it) | No [8][10] | No [8][10] | Yes, Windows XP and newer [8] | Yes, Mac 10.9 and newer [8] | USB only [8] | PDF Tested in software. Printing: Built, not yet run. |
| **Rollo Wireless, X1040** | Yes per Rollo: AirPrint certified. PDFs print reliably; pictures do not [7][9]. | Same [7][9] | Yes [7] | Yes [7] | Wi-Fi, with USB as a fallback [7] | Built, not yet run |
| Any regular AirPrint printer with Avery 5160 sheets | Yes, Share then Print | Yes | Yes | Yes | Whatever the printer has | PDF Tested in software. Alignment on real sheets: Built, not yet run. |

### The questions that decide what to buy, answered

| Question | Answer | Source |
|---|---|---|
| Is the Brother QL-800 USB only? | Yes. Brother's specification page lists one interface, "USB: Version 2.0 Full Speed (Peripheral)", and nothing for Wi-Fi, Bluetooth, wired network or AirPrint. The product page lists "Interface Types: USB". | [1][2] |
| Which QL models print from iOS? | Brother's product pages name AirPrint and the iPrint&Label app for the QL-810W, QL-820NWB and QL-1110NWB, each "when connected to a wireless network". Brother's iOS app page for the QL-820NWB lists iPrint&Label ("Print labels via Wi-Fi") and Mobile Transfer Express. | [3][4][5][6] |
| Does Bluetooth get an iPhone printing on the QL-820NWB? | **Unverified.** Brother lists Bluetooth with "iAP/MFi supported" and has a page on pairing an iPhone, but no Brother page read says which app prints over Bluetooth, and Brother's AirPrint page describes AirPrint as working over a network. Plan on Wi-Fi. | [4][11][12] |
| Does AirPrint from the iPhone share sheet print a 62 x 29 mm PDF page at the right size on those models? | **Unverified.** Brother's AirPrint page says photos and PDF pages can be printed from iPhone and iPad but says nothing about label sizes. This is the single most important thing the acceptance test checks (part C). | [12] |
| Does DK-1209 (29 x 62 mm die-cut) work in those models? | Yes. Brother's DK-1209 page lists the QL-800, QL-810W, QL-820NWB and QL-1110NWB as compatible. 800 labels per roll. | [13] |
| Does the Rollo USB need a computer? | Yes. Rollo: "The USB Rollo requires your printer to be connected to your computer or laptop via a USB cable", and its help says the wired Rollo "does not support printing from other operating systems". | [8][10] |
| Does the Rollo Wireless print from an iPhone? | Yes per Rollo: "AirPrint Certified". Rollo's help adds that PDF labels print reliably and pictures (PNG, JPG, screenshots) do not, and that the print menu may show only 4 x 6 until the label size is calibrated and added in the Rollo app. | [7][9] |
| Does Apple's own list confirm these printers? | **Unverified.** Apple's "About AirPrint" page no longer contains a printer list; it points to a separate search tool, which was not read. | [14] |

## Why the app prints through PDF

Three ways to print straight from a web page were looked at. Each is closed for an iPhone.

| Path | What the maker says | Restriction |
|---|---|---|
| Brother b-PAC | "Supported Microsoft Windows environments only." It is a Windows component. | Windows only. No Mac, no iPhone, no iPad. [15] |
| Brother Print SDK for iOS and Android | Brother's developer downloads list an iOS SDK for iPhone and iPad and an Android SDK. No web or JavaScript SDK is listed. | Only for native apps. Resale Studio is a web app, so it cannot use it. [16] |
| WebUSB (a browser talking to a USB printer) | WebKit, the engine under every iPhone and iPad browser, has recorded its position on WebUSB as "oppose". | Not available in Safari on iPhone or iPad. [17] |
| AirPrint | The device's own print screen sends the job. No driver needed on Apple devices. | Needs a printer that supports AirPrint, on the same network. [12] |

So the supported path is: the app makes a PDF at the exact label size, and the device prints it. On a computer that goes through the printer's driver. On an iPhone or iPad it goes through AirPrint, which only the wireless printers support. A CSV for Brother's P-touch Editor is kept as a second fallback on a computer.

## Recommended setup for this workflow

The workflow is phone-first, labels are wanted in the room where the inventory is, and the historical recovery uses preprinted rolls.

**The key point: a preprinted roll is printed once, in a big run, before any scanning starts.** That run does not need to come from the phone. So the recovery can start with the printers she already owns.

### A. Start with what she owns (nothing to buy but labels)

| Job | How |
|---|---|
| Preprinted numbered rolls for the recovery | On a Mac or Windows computer: More, Labels, **A roll of blank numbered labels**. Set aside 500 to 800 numbers, open each part, print to the QL-800 on DK-1209 at 62 x 29 mm, 100%. Tap "They printed fine". |
| Bin labels, purchase labels, labels for new batches | Same computer, same printer |
| Shipping labels | Same computer, Rollo USB, 4 x 6 in |
| Scanning, photos, shelving | iPhone or iPad, anywhere in the house. The roll of labels goes to the inventory, not the printer. |

Cost: label rolls only. Limit: a single replacement label, or a label for one new item, means a trip to the computer.

### B. Add phone printing in the room (after the trial)

| Job | How |
|---|---|
| Any item, bin or purchase label, from the phone | Brother QL-820NWB (or QL-810W) on the home Wi-Fi with DK-1209. In the app, get the labels ready, open the PDF, Share, Print. |
| Shipping labels from the phone | Rollo Wireless X1040, AirPrint, 4 x 6 in. Use the app's 4 x 6 PDF link so a picture label becomes a PDF first. |
| Big runs | Either printer also works from the computer. The QL-800 can stay as a second printer. |

Buy **one** wireless Brother, run acceptance test part C, and keep it only if the small label prints at the right size from her iPhone. If it does not, setup A already covers everything, and the printer can go back. This is the one open question that no maker page answers.

The exact models, quantities and links are in [13 Hardware shopping list](13-hardware-shopping-list.md).

## Label formats and sizes

Choose the format on any print screen. Set your usual one under More, Labels, "My usual label" (owner or partner).

| Format name in the app | Paper | Labels per page | Use for |
|---|---|---|---|
| Brother small label (DK-1209) | 62 mm x 29 mm | 1 | Items, bins, purchases |
| 2 x 1 inch thermal label | 2 in x 1 in | 1 | Items, bins, purchases |
| Rollo 4 x 6 inch (several small labels per sheet) | 4 in x 6 in | 12 item labels (2 x 1 in each), or 3 bin labels (4 x 2 in each) | Items, bins, purchases |
| Letter sheet, 30 labels (Avery 5160 style) | US Letter, 3 across and 10 down, 2.625 x 1 in each | 30 | Items, bins, purchases |
| Garment hangtag | 2 in x 3.5 in card or tag stock cut to size, with a punch-hole guide | 1 | Items only |
| Shipping label page | 4 in x 6 in | 1 | The label file attached to an order |

What is on a label:

| Label | Contents |
|---|---|
| Item label | Item number in readable text, barcode, short product name, size, color, and the purchase number when the item is tied to a purchase. Never the cost. |
| Blank numbered label | Item number and barcode, with room to write |
| Shelf or bin label | The code in large text (for example `A-03-02`) and a barcode that carries `LOC:A-03-02` |
| Purchase label | The purchase number (for example `LOT-000003`) as text and barcode, the supplier, the date bought and the piece count. Never what was paid. Scanning it in Scan opens the purchase; scanning it on Add Item ties the items you add next to that purchase. |
| Show label | The show's running number in large digits, plus the item's barcode |

Barcode style:

- **Bars (Code 128)** work with every scanner. This is the default.
- **QR square** is easier for a phone camera on small labels. A scanner must be a 2D model to read it.
- If bars would print thinner than 0.25 mm in the space available, the label switches to QR by itself. Normal item numbers and bin codes like `A-03-02` stay as bars on every format.

Limits and behavior:

- **Run size.** One run holds up to 5,000 labels. A run is split into parts of up to 500 labels, shown as "Part 1 of 4" links, so each file opens quickly on a phone. Old links that ask for more than 1,000 labels in one file now get a page of part links instead of an error. Tested.
- **Names with unusual characters.** The label font covers Western European letters. An accented letter the font lacks loses only its accent (`Łódź` prints as `Lódz`). Anything with no plain equivalent, such as emoji or Chinese, Japanese, Korean or Cyrillic text, prints as a single `?` so you can see something is missing. Nothing is dropped silently, and the print screen warns you when a run contains such names. Barcodes are never affected. A font that prints every script was not possible: the PDF library needs an add-on (fontkit) that is not installed. Tested.

## Keeping track of what has been printed

1. Choose what to print and tap **Get N labels ready**. This freezes exactly which labels are in the run.
2. Open the PDF (each part in turn) and print it.
3. Answer **Did these print?** "They printed fine" records one print per label and stamps the item's first-print time. "No, I need to print again" records nothing.

What follows from that:

| You want | Where |
|---|---|
| Only labels not printed yet | More, Labels, Labels for new items, **Only labels not printed yet** |
| One batch | The batch's own row on that screen, or the button on the batch result on Add Item (`/labels?batch=BAT-000012`) |
| One purchase | The purchase's row on that screen. It shows how many are still unprinted. |
| A few shelves | "By shelf": from `A-01` through `A-03`. Shelf order is used, so `A-2` comes before `A-10`, and bins inside the last shelf are included. |
| Replace one label | More, Labels, **Reprint a label**. Scan or type it, choose why (damaged, lost, wrong size), print. The reason is kept. |
| Items you labeled before this existed | On the "not printed yet" list, **They already have labels** clears them without recording a print |

A PDF download is never counted as a print. If she closes the screen without answering, the labels stay under "not printed yet", which is the safe side.

## Rolls of preprinted labels

More, Labels, **A roll of blank numbered labels**.

| Step | What happens |
|---|---|
| Choose how many (for example 500, up to 5,000) | The numbers are set aside once, as one roll with its own number. Printing in parts, or printing again, never makes new numbers. |
| Print | In parts of 500. Then "They printed fine". |
| Use | Stick, scan. The screen shows **labels left on your roll** and the next number to use. |
| A label tears or goes missing before use | "A label got damaged or lost?": type its number. It is retired. It cannot be scanned onto an item and is never given out again. |
| The roll itself is lost | "Print the N unused again" prints only the labels not used and not thrown away |

A DK-1209 roll holds 800 labels [13], so a run of 800 fills exactly one roll.

## Sample label templates

- A one-label test for any format: `/api/labels/test?format=dk1209` (also `thermal2x1`, `rollo4x6`, `letter30`, `hangtag`). In the app: More, Labels, **Print one test label**. It prints a thin outline at the label's edge and a barcode that reads `TEST-LABEL`.
- Setup help inside the app: `/labels/help` (More, Labels, Printer setup).
- [Sample label PDFs](samples/) for each format (made before this version; purchase labels are not among them).
- Label spreadsheet for label software: the CSV button on a label print screen. Columns: `item_number, barcode_value, name, size, color, purchase`. It accepts the same choices as the PDF, including one batch.

Links other screens can use (all need sign-in, none records a print):

| Link | Returns |
|---|---|
| `/api/labels/items?batch=<id or BAT-000012>` | Item labels for one batch |
| `/api/labels/items?items=ITM-000001,ITM-000002` or `?from=&to=` or `?lot=<purchase id>` or `?since=today|week` | Item labels (old links keep working) |
| add `&unprinted=1`, `&unused=1`, `&shelf_from=A-01&shelf_to=A-03`, `&part=2`, `&format=`, `&symbology=` | Filters, one part of a large run, label size, barcode style |
| `/api/labels/lots?lot=<purchase id or LOT-000003>&copies=3` | Purchase labels |
| `/api/labels/locations?codes=A-01-01,A-01-02` or `?under=A` | Shelf and bin labels |
| `/api/labels/shipping?order=<order id>` | One 4 x 6 inch PDF page (order handlers and money access only) |
| `/api/labels/job?job=<id>&part=1` | One part of a tracked print run |

## Printer setup

These steps are also in the app at More, Labels, Printer setup. They are written from how these drivers generally work. They have not been run on the devices, and menu names can differ by driver version.

### Every printer: three rules

1. Paper size in the print screen must match the label size you picked in the app.
2. Scale 100% (also called "Actual size"). Turn off "Fit to page" and "Scale to fit".
3. Print one test label first and scan it before printing a batch.

### Brother QL-800 series with DK-1209

In the app choose "Brother small label (DK-1209)".

**Mac**

1. Install the Brother QL printer driver from Brother's support site. Add the printer in System Settings, Printers & Scanners.
2. On a QL-800, make sure the Editor Lite light on the printer is off (hold the button until it goes out). With it on, the computer cannot print to it.
3. Open the label PDF, choose File, Print, and pick the Brother printer.
4. Paper Size: 62mm x 29mm. Scale: 100%. Print.

**Windows**

1. Install the Brother QL printer driver.
2. On a QL-800, make sure the Editor Lite light is off.
3. Open the label PDF, choose Print, then the Brother printer.
4. Open Printer Properties (or Preferences) and set Paper Size to 62mm x 29mm.
5. Back in the print screen choose Actual size (100%), then Print.

**iPhone or iPad**

- QL-800: USB only, so it cannot print from an iPhone or iPad. Print from a computer.
- QL-810W, QL-820NWB: the printer and the phone must be on the same Wi-Fi. Open the PDF, tap Share, then Print, choose the printer, and check the preview shows one label per page. Whether the page comes out at exactly 62 x 29 mm is **unverified**: acceptance test part C checks it. If it fails, print from a computer.

**Using Brother P-touch Editor instead**

1. In the app, download the label spreadsheet (CSV) for your items.
2. In P-touch Editor start a DK-1209 label, then File, Database, Connect, and choose the CSV.
3. Drag `item_number` onto the label as text and `barcode_value` as a barcode (Code 128 or QR). Add name and size if you like.
4. Print all records.

### 2 x 1 inch thermal label printer

In the app choose "2 x 1 inch thermal label".

**Mac**

1. Install the printer maker's driver and add the printer.
2. In the print screen open Paper Size. If there is no 2 x 1 inch choice, pick Manage Custom Sizes and add one: width 2 in, height 1 in, all margins 0.
3. Scale 100%, then Print.

**Windows**

1. Install the printer maker's driver.
2. In Printer Properties or Preferences, set the label (stock) size to 2.00 x 1.00 inches. Some drivers call this Page Setup or Stocks.
3. Print the PDF at Actual size.

**iPhone or iPad**: only if the printer supports AirPrint, or through the maker's own app. Many small thermal printers do not. If yours does: Share, Print, choose the printer, and check the paper shows 2 x 1 in.

### Rollo and other 4 x 6 inch printers

In the app choose "Rollo 4 x 6 inch". Item labels print twelve to a sheet for cutting apart. Shelf and bin labels print three large ones to a sheet. This is the size to use on her black totes with yellow lids: put the label on the tote body, not the lid.

**Mac**

1. Install the Rollo driver and add the printer.
2. In the print screen, Paper Size: 4 x 6 in (shown as 100 x 150 mm on some systems). Scale 100%. Print.

**Windows**

1. Install the Rollo driver.
2. In Printing Preferences set the paper size to 4 x 6 in (100 x 150 mm).
3. Print the PDF at Actual size.

**iPhone or iPad**: the Rollo Wireless (X1040) is AirPrint certified per Rollo: Share, Print, choose the Rollo, paper 4 x 6 in. The Rollo USB (X1038) needs a computer.

**Shipping labels**: download the label from the marketplace and add it to the order with **Add label file** (PDF, PNG or JPG, under about 4 MB). To print, open `/api/labels/shipping?order=<order id>`: it returns one 4 x 6 inch PDF page. A PDF label is passed through unchanged. A picture label is placed on a 4 x 6 page, scaled to fit with nothing cut off, and turned a quarter turn if it was saved sideways. This matters on iPhone and iPad: Rollo's help says pictures do not print reliably from the phone's print menu and PDFs do. Only people who handle orders (owner, partner, fulfillment assistant) or who have money access can open it. The order screen has a "Print as 4 x 6" button next to the label file once a label is attached.

### Any regular printer

In the app choose "Letter sheet, 30 labels (Avery 5160 style)". Load Avery 5160 layout sheets. Paper US Letter, scale 100%. Any "fit to page" scaling shifts the rows further down the sheet.

## Scanners

- Bluetooth and USB barcode scanners work like a keyboard: pair or plug in, tap the scan box in the app, and scan.
- With an iPhone or iPad the scanner must be in its keyboard mode (HID, which Socket Mobile calls Basic mode). The Socket Mobile S720 lists that mode and iPhone and iPad compatibility, and reads both bars and QR [18][19].
- The scanner should send Enter after each code. Whether a given model does so out of the box is **unverified**; acceptance test part D checks it.
- A scanner that reads only bars (1D) cannot read the QR square style.
- Camera: tap the camera button in a scan box and allow camera access the first time. Camera scanning needs the secure address (it starts with `https://`).
- You can always type a code and press return.

## Troubleshooting

| Problem | Likely cause | Fix |
|---|---|---|
| Label prints tiny, cut off, or across two labels | Paper size or scaling is wrong | Set the paper size to the label size. Scale 100%. Turn off Fit to page. |
| From the iPhone, the small label prints at the wrong size | AirPrint did not keep the 62 x 29 mm page (the unverified point above) | Print label runs from a computer. Tell Rob which printer and iOS version. |
| The outline on the test label is missing on one side | Paper size mismatch, or the printer's unprintable margin | Recheck paper size. If only a hair is missing and the code scans, it is fine. |
| Rows drift down the page on letter sheets | Fit to page is on | Print at 100% |
| QL-800 will not print from the computer | Editor Lite light is on | Hold the button until the light goes out |
| The printer does not show up on the iPhone | It is a USB model, or it is on a different Wi-Fi network | QL-800 and Rollo USB never will. For wireless models, join the same network. |
| A shipping label picture will not print from the phone | Pictures do not print reliably to label printers from the phone's print menu [9] | Use the 4 x 6 PDF link for the order |
| Scanner will not read the bars | Code 128 is off in the scanner, bars too faint, or the label is damaged | Check the scanner's manual to turn Code 128 on. Print darker. Or print with the QR square style. |
| Scanner will not read the square code | It is a 1D-only scanner | Print with bars, or use the phone camera |
| Bin label scans but the app does not recognize it | The scanner is set to a non-US keyboard and changes the `:` in `LOC:` | Set the scanner to a US keyboard layout |
| Scanner types the code but nothing happens | Scanner is not sending Enter | Turn on the Enter (carriage return) suffix in the scanner's settings |
| The iPhone keyboard disappears while a Bluetooth scanner is connected | Normal for keyboard-mode scanners | On Socket Mobile readers the power button brings the on-screen keyboard back [19] |
| Camera will not open | Permission was denied, or the page is not on `https://` | Allow the camera for the site in the device settings |
| A name shows `?` on a label | It contains characters the label font lacks | Expected. The item number and barcode are right. Shorten or re-spell the name if it matters. |
| Labels I printed still show as "not printed yet" | "They printed fine" was not tapped | Open the run again from Labels and answer, or use "They already have labels" |
| "That batch wasn't found" | The batch number was mistyped | Pick the batch from the list under Labels for new items |
| A label got damaged | | On an item: More, Labels, **Reprint a label**. Unused, on the roll: throw its number away on the roll screen. |

## Hardware acceptance test

Supervised: Rob runs it with Kaitlyn, on the live site, with her devices. Do it once per printer and per device that will print. Write the result in each box. Any Fail stops the test: fix it, then start that part again. Nothing in this script has been run.

Equipment on the table: the printer, a roll of DK-1209, 4 x 6 labels, her iPhone, the iPad if used, the computer, the scanner if one was bought.

**Part A. Label printer from the computer (QL-800, or any Brother QL)**

| # | Step | Expected | Pass | Fail |
|---|---|---|---|---|
| A1 | Install the Brother driver. Load DK-1209. On a QL-800, Editor Lite light off. | Printer shows as ready | [ ] | [ ] |
| A2 | More, Labels. Set "My usual label" to Brother small label (DK-1209), bars. | Saved | [ ] | [ ] |
| A3 | Print one test label. Paper size 62mm x 29mm, scale 100%. | One label comes out. The thin outline runs along all four edges. Text is sharp. | [ ] | [ ] |
| A4 | Measure the printed outline with a ruler. | About 61 mm x 28 mm (the outline sits just inside the edge) | [ ] | [ ] |
| A5 | Scan the test label in Scan with the phone camera. | Reads `TEST-LABEL` and says it is not an item | [ ] | [ ] |
| A6 | Labels, A roll of blank numbered labels. Set aside 10. Get them ready, open, print. | 10 labels, each a different consecutive number | [ ] | [ ] |
| A7 | Tap "They printed fine". | "Marked as printed". The roll shows 10 left. | [ ] | [ ] |
| A8 | Repeat A3 with the QR square style. | Square code prints sharp and scans | [ ] | [ ] |

**Part B. Shelves, bins and the loop**

| # | Step | Expected | Pass | Fail |
|---|---|---|---|---|
| B1 | Shelves & Bins: add unit T with 1 shelf and 2 bins. Print its 2 bin labels. Confirm they printed. | Two labels reading T-01-01 and T-01-02 | [ ] | [ ] |
| B2 | Get Organized. Stick the first numbered label on an item. Scan it with the camera. | The screen moves to Photo | [ ] | [ ] |
| B3 | Take a photo with the rear camera. | The screen moves to Details with the photo shown | [ ] | [ ] |
| B4 | Tap a kind and a size. Save. | The screen moves to Bin (the label step is skipped for a printed label) | [ ] | [ ] |
| B5 | Scan the T-01-01 bin label. | "Done", showing the number and T-01-01. It moves to the next item by itself. | [ ] | [ ] |
| B6 | Do a second item. Check it goes to T-01-01 without scanning the bin again. | Saved straight into T-01-01 | [ ] | [ ] |
| B7 | Tap Undo on the second item. | It says the label is unused again. The roll count goes back up by one. | [ ] | [ ] |
| B8 | Open the first item in Inventory. | Photo, bin T-01-01 and details are all there | [ ] | [ ] |
| B9 | Throw away one unused label on the roll screen, then try to scan it in Get Organized. | Refused: the label is already used up | [ ] | [ ] |
| B10 | Stick a label on fabric or a poly bag. Scan from arm's length. | Reads first time | [ ] | [ ] |

**Part C. Printing from the iPhone and iPad (wireless printers only)**

| # | Step | Expected | Pass | Fail |
|---|---|---|---|---|
| C1 | Put the printer on the home Wi-Fi. On the iPhone open the test label PDF, Share, Print. | The printer appears in the list | [ ] | [ ] |
| C2 | Check the print preview. | One label per page. Paper shows the label size, not Letter. | [ ] | [ ] |
| C3 | Print. Compare with the label from A3. | Same size, outline whole on all four edges. **This is the unverified point. Write down exactly what happened.** | [ ] | [ ] |
| C4 | Scan it. | Reads `TEST-LABEL` | [ ] | [ ] |
| C5 | Reprint one real item label from the iPhone (Labels, Reprint a label, reason "damaged"). | Prints, scans, opens the item. The reason shows in history. | [ ] | [ ] |
| C6 | Repeat C1 to C4 on the iPad. | Same | [ ] | [ ] |
| C7 | Install the app to the Home Screen and repeat C1 to C3 from the installed app. | Same. If Share is missing there, note it. | [ ] | [ ] |

If C3 fails: the wireless Brother is not needed. Use setup A.

**Part D. Scanner (if one was bought)**

| # | Step | Expected | Pass | Fail |
|---|---|---|---|---|
| D1 | Put the scanner in keyboard (HID / Basic) mode and pair it with the iPhone. | Paired | [ ] | [ ] |
| D2 | In Scan, tap the box, scan an item label. | The item opens with no extra tap (Enter was sent) | [ ] | [ ] |
| D3 | Scan a bin label. | Recognized as the bin (the `:` came through) | [ ] | [ ] |
| D4 | Scan a QR-style label. | Reads (2D scanners only) | [ ] | [ ] |
| D5 | Scan 20 labels in a row in Put away. | 20 moved, none doubled, none missed | [ ] | [ ] |

**Part E. Shipping labels**

| # | Step | Expected | Pass | Fail |
|---|---|---|---|---|
| E1 | Add a PDF shipping label to a test order. Open the 4 x 6 link. Print on the Rollo from the computer. | Fills the 4 x 6 label, nothing cut off, barcode sharp | [ ] | [ ] |
| E2 | Add a picture (PNG or JPG) label to another test order. Open the 4 x 6 link. | A PDF opens, one page, the picture whole | [ ] | [ ] |
| E3 | Print E2. | Same quality as E1 | [ ] | [ ] |
| E4 | Rollo Wireless only: print E1 and E2 from the iPhone. | Both print at 4 x 6 | [ ] | [ ] |
| E5 | Sign in as an inventory assistant and open the same 4 x 6 link. | "Not allowed" | [ ] | [ ] |

**Part F. Sign-off**

| # | Step | Pass | Fail |
|---|---|---|---|
| F1 | Every part that applies passed. | [ ] | [ ] |
| F2 | Written down: printer model, driver version, label stock, device and iOS version, paper size setting used. | [ ] | [ ] |
| F3 | Rob updates this page so the rows that passed say Tested for her setup. | [ ] | [ ] |

## The 100-item trial

Do this after the acceptance test and **before** the full recovery. Use 100 real items of mixed kinds, including a stack of identical new items if she has one. It is meant to take a few days and include a real sale. Do not start the recovery until every row passes.

| # | What the trial must show | How | Passes when | Pass | Fail |
|---|---|---|---|---|---|
| 1 | Batch creation | Add Item, A batch of the same thing: 20 identical items across 3 sizes. The other 80 go through Get Organized with preprinted labels. | 20 items, one product, one batch number. 100 items in Inventory. | [ ] | [ ] |
| 2 | Unique labels | Print the batch's labels from the batch link. Print a roll of 80. Confirm both printed. | 100 labels, 100 different numbers, no number from another batch. "Not printed yet" shows 0 of these. | [ ] | [ ] |
| 3 | Individual photographs | Photo step in the loop for at least 30 items. The rest through Fill in what's missing, No photo. | Each of the 100 has at least one photo of that actual item. Large phone photos saved. | [ ] | [ ] |
| 4 | Accurate bin assignments | Shelve all 100 across at least 5 bins. Then Count a bin on 3 bins. | Each count: found equals expected, nothing missing, nothing that doesn't belong | [ ] | [ ] |
| 5 | Search and retrieval | Pick 10 items at random from a list. Search by brand, size, item number. Walk to the bin. | All 10 found in the bin the app names, each in under a minute | [ ] | [ ] |
| 6 | Listing preparation | Prepare listings for 5 items. | 5 drafts with title, price and that item's own photos | [ ] | [ ] |
| 7 | Sale recording | Record at least 2 real sales (or 2 test sales, then undo them). | Item shows sold, with its bin. Take-down reminders appear for other listings. | [ ] | [ ] |
| 8 | Order fulfillment | Pick and pack by scanning the item label. Print the shipping label on 4 x 6. | The scan confirms the right item. A wrong item is refused. Order marked shipped. | [ ] | [ ] |
| 9 | Return processing | Record a return on one sale and restock it. | Item is back in stock in a bin. The sale shows refunded. | [ ] | [ ] |
| 10 | Profitability calculation | Enter one purchase with a real cost, attach 10 of the items, split the cost. Check Money. | Profit for the sold items matches a hand calculation. Items with no cost show "unknown", not $0. | [ ] | [ ] |
| 11 | Backup and recovery | Download all data and the photo backup. Rob restores them into the development site. | The 100 items, their photos, bins and the sales are all there in the restored copy | [ ] | [ ] |
| 12 | Helper account | A helper signs in on their own phone and does 10 of the items. | They land in the scan loop, finish the loop, and cannot open Money, Purchases or Sales | [ ] | [ ] |
| 13 | Pace | Time one 30-minute session. | A number of items per hour is written down. It sets the label run size and the plan. | [ ] | [ ] |

Rows 6 to 11 depend on parts of the app outside labels and shelving; see their own guides for detail.

## Sources

All read 2026-12-15. Several pages were served from a stored copy; the copy date is given where the reader reported one.

| # | Page | What it was used for |
|---|---|---|
| 1 | Brother QL-800 specifications, https://support.brother.com/g/b/spec.aspx?c=us&lang=en&prod=lpql800eus | Interface: USB only. 300 dpi. |
| 2 | Brother QL-800 product page, https://www.brother-usa.com/p/thermal-printers-labelers/QL800 | "Interface Types: USB". No wireless, AirPrint or Bluetooth mentioned. |
| 3 | Brother QL-810W product page, https://www.brother-usa.com/p/thermal-printers-labelers/QL810W | Wi-Fi and USB. AirPrint and iPrint&Label. Needs a wireless network. |
| 4 | Brother QL-820NWB product page, https://www.brother-usa.com/p/thermal-printers-labelers/QL820NWB | Wi-Fi, Ethernet, Bluetooth (iAP/MFi), USB. AirPrint and iPrint&Label on a wireless network. 62 mm, 300 dpi. |
| 5 | Brother FAQ, "What iOS mobile application can I use?" (QL-820NWB), https://support.brother.com/g/b/faqend.aspx?c=us&lang=en&prod=lpql820nwbeus&faqid=faqp00100210_000 | iPrint&Label prints "via Wi-Fi". Mobile Transfer Express. |
| 6 | Brother QL-1110NWB product page, https://www.brother-usa.com/p/thermal-printers-labelers/QL1110NWB (copy dated 2026-12-12) | Interfaces, AirPrint, 4 inch width |
| 7 | Rollo Wireless Printer product page, https://www.rollo.com/product/rollo-wireless-printer/ | X1040, "AirPrint Certified", devices, 203 dpi, label widths |
| 8 | Rollo USB printer product page, https://www.rollo.com/product/rollo-printer/ | X1038, USB only, needs a computer, Windows and Mac |
| 9 | Rollo help, "AirPrint With Rollo: What Works and What Does Not", https://support.rollo.com/support/solutions/articles/29000051198-airprint-with-rollo-what-works-and-what-does-not (article modified 2026-10-23; copy dated 2026-12-06) | PDFs print from iPhone, pictures do not; label size in the print menu |
| 10 | Rollo help, "Can I print from iPad / iPhone / Android?", https://support.rollo.com/support/solutions/articles/29000015570-can-i-print-from-ipad-iphone-android- (article modified 2023-09-11) | Wired Rollo does not print from phones or tablets |
| 11 | Brother FAQ, "How do I connect the printer and my mobile device via Bluetooth?" (QL-820NWB), https://support.brother.com/g/b/faqend.aspx?c=us&lang=en&prod=lpql820nwbeus&faqid=faqp00100217_002 (copy dated 2026-11-04) | Pairing steps exist. Says nothing about which app prints over Bluetooth. |
| 12 | Brother developer page, "Printing with AirPrint", https://support.brother.com/g/s/es/dev/en/print/airprint/index.html?navi=offall | AirPrint is over a network; photos and PDF pages; no label size detail |
| 13 | Brother DK-1209 product page, https://www.brother-usa.com/p/label-printer-rolls/DK1209 | 28.9 x 62 mm, die-cut, 800 per roll, compatible models |
| 14 | Apple, "About AirPrint", https://support.apple.com/en-us/102895 (published 2026-03-17) | No printer list on the page |
| 15 | Brother b-PAC operating environment, https://support.brother.com/g/s/es/dev/en/bpac/environment/index.html?c=eu_ot&lang=en&navi=offall&comple=on&redirect=on | Windows only |
| 16 | Brother developer SDK downloads, https://developerprogram.brother-usa.com/sdk-download | SDKs are for Windows, Android and iOS apps. No web SDK. |
| 17 | WebKit standards positions, WebUSB, https://github.com/WebKit/standards-positions/issues/68 (copy dated 2026-09-27) | Position: oppose |
| 18 | Socket Mobile S720 product page, https://www.socketmobile.com/products/s720 | 1D and 2D, Basic Mode (HID), iPhone and iPad |
| 19 | Socket Mobile SocketScan 700 series guide, https://www.socketmobile.com/readers-accessories/guides/socketscan-700-series | Basic keyboard mode pairing on iOS, works with Safari, on-screen keyboard button |

One Brother help page on AirPrint from a mobile device (help.brother-usa.com, answer 131457) could not be read: the site blocks automated readers. It may answer the label size question. Rob can open it in a browser.
