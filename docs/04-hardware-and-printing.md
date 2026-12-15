# Hardware and printing

For Kaitlyn and Rob.

**Status in one line:** the app makes print-ready label PDFs and a spreadsheet for label software. That is the whole printing path, and it is **Tested** in software (page sizes, barcodes that decode back to the right text). **No printer, scanner, iPhone or iPad has been tried.** Do the first print test at the bottom of this page before printing a batch.

Printing straight from the browser to a printer is **Not built**. There is no Brother or Rollo connection. You print the PDF from your device's own print screen.

## Compatibility

| Hardware | How it is used | Status |
|---|---|---|
| Brother QL-800 series with DK-1209 labels (62 mm x 29 mm) | Item and bin labels, one per page | PDF size and barcodes Tested in software. Printing on the device: Built, not yet run. |
| Brother QL-800 (USB model) from iPhone or iPad | Not possible. It has no wireless. Print from a computer. | Per the in-app help. Not run. |
| Brother QL-810W, QL-820NWB from iPhone or iPad (AirPrint) | Share, Print | Built, not yet run |
| Any 2 x 1 inch thermal label printer | Item and bin labels, one per page, designed for 203 dpi | PDF Tested in software. Device: Built, not yet run. |
| Rollo 4 x 6 inch (or any 4 x 6 shipping label printer) | 12 small item labels per sheet to cut apart, or 3 large bin labels per sheet. Also prints marketplace shipping labels you upload. | PDF Tested in software. Device: Built, not yet run. |
| Any regular printer with Avery 5160 layout sheets (US Letter, 30 per sheet) | Item and bin labels | PDF Tested in software. Alignment on real sheets: Built, not yet run. |
| Bluetooth or USB barcode scanner (keyboard type) | Scans into any scan box | Typing a code into the scan box is Tested in a browser walkthrough. A physical scanner: Built, not yet run. |
| Phone or tablet camera | Scan with the camera button. Take item photos. | Built, not yet run on any device |
| Brother P-touch Editor with the label spreadsheet | Design your own label from the CSV | CSV columns Tested. The merge in P-touch Editor: Built, not yet run. |
| Direct browser-to-printer printing | | Not built |

## Label formats and sizes

Choose the format on any print screen. Set your usual one under More, Labels, "My usual label" (owner or partner).

| Format name in the app | Paper | Labels per page | Use for |
|---|---|---|---|
| Brother small label (DK-1209) | 62 mm x 29 mm | 1 | Items, bins |
| 2 x 1 inch thermal label | 2 in x 1 in | 1 | Items, bins |
| Rollo 4 x 6 inch (several small labels per sheet) | 4 in x 6 in | 12 item labels (2 x 1 in each), or 3 bin labels (4 x 2 in each) | Items, bins |
| Letter sheet, 30 labels (Avery 5160 style) | US Letter, 3 across and 10 down, 2.625 x 1 in each | 30 | Items, bins |
| Garment hangtag | 2 in x 3.5 in card or tag stock cut to size, with a punch-hole guide | 1 | Items only |

What is on a label:

| Label | Contents |
|---|---|
| Item label | Item number in readable text, barcode, short product name, size, color, and the purchase number when the item is tied to a purchase. Never the cost. |
| Blank numbered label | Item number and barcode, with room to write |
| Shelf or bin label | The code in large text (for example `A-03-02`) and a barcode that carries `LOC:A-03-02` |
| Show label | The show's running number in large digits, plus the item's barcode |

Barcode style:

- **Bars (Code 128)** work with every scanner. This is the default.
- **QR square** is easier for a phone camera on small labels.
- If bars would print thinner than 0.25 mm in the space available, the label switches to QR by itself. Normal item numbers and bin codes like `A-03-02` stay as bars on every format. Long bin names become QR on small labels.

Limits: 1,000 labels per PDF. Larger runs are printed in groups. Characters outside the standard Western set (emoji, for example) are dropped from names on labels. Barcodes are not affected.

## Sample label templates

- A one-label test for any format: `/api/labels/test?format=dk1209` (also `thermal2x1`, `rollo4x6`, `letter30`, `hangtag`). In the app: More, Labels, **Print one test label**. It prints a thin outline at the label's edge and a barcode that reads `TEST-LABEL`.
- Setup help inside the app: `/labels/help` (More, Labels, Printer setup).
- [Sample label PDFs](samples/) for each format.
- Label spreadsheet for label software: More, Import & Export, **Download label spreadsheet**. Columns: `item_number, barcode_value, name, size, color`. The CSV button on a label print screen adds a `purchase` column.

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

- QL-800: connects by USB only, so it cannot print from an iPhone or iPad. Print from a computer.
- QL-810W, QL-820NWB: open the PDF, tap Share, then Print, choose the printer, and check that the paper shows 62 x 29 mm.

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

In the app choose "Rollo 4 x 6 inch". Item labels print twelve to a sheet for cutting apart. Shelf and bin labels print three large ones to a sheet.

**Mac**

1. Install the Rollo driver and add the printer.
2. In the print screen, Paper Size: 4 x 6 in (shown as 100 x 150 mm on some systems). Scale 100%. Print.

**Windows**

1. Install the Rollo driver.
2. In Printing Preferences set the paper size to 4 x 6 in (100 x 150 mm).
3. Print the PDF at Actual size.

**iPhone or iPad**: the wireless Rollo supports AirPrint: Share, Print, choose the Rollo, paper 4 x 6 in. The USB Rollo needs a computer.

**Shipping labels**: download the label from the marketplace, add it to the order with **Add label file** (PDF, PNG or JPG, under about 4 MB), then open and print it at 4 x 6 in. Whether iPhone Safari keeps the 4 x 6 page size for image labels is unknown.

### Any regular printer

In the app choose "Letter sheet, 30 labels (Avery 5160 style)". Load Avery 5160 layout sheets. Paper US Letter, scale 100%. Any "fit to page" scaling shifts the rows further down the sheet.

## Scanners

- Bluetooth and USB barcode scanners work like a keyboard: pair or plug in, tap the scan box in the app, and scan.
- The scanner should send Enter after each code. Most do out of the box.
- Camera: tap the camera button in a scan box and allow camera access the first time. Camera scanning needs the secure address (it starts with `https://`).
- You can always type a code and press return.

## Troubleshooting

| Problem | Likely cause | Fix |
|---|---|---|
| Label prints tiny, cut off, or across two labels | Paper size or scaling is wrong | Set the paper size to the label size. Scale 100%. Turn off Fit to page. |
| The outline on the test label is missing on one side | Paper size mismatch, or the printer's unprintable margin | Recheck paper size. If only a hair is missing and the code scans, it is fine. |
| Rows drift down the page on letter sheets | Fit to page is on | Print at 100% |
| QL-800 will not print from the computer | Editor Lite light is on | Hold the button until the light goes out |
| Scanner will not read the bars | Code 128 is off in the scanner, bars too faint, or the label is damaged | Check the scanner's manual to turn Code 128 on. Print darker. Or print with the QR square style. |
| Bin label scans but the app does not recognize it | The scanner is set to a non-US keyboard and changes the `:` in `LOC:` | Set the scanner to a US keyboard layout |
| Scanner types the code but nothing happens | Scanner is not sending Enter | Turn on the Enter (carriage return) suffix in the scanner's settings |
| Camera will not open | Permission was denied, or the page is not on `https://` | Allow the camera for the site in the device settings |
| Camera opens the front camera for photos | Device behavior. Not tested. | Switch cameras in the camera screen. Tell Rob. |
| A photo from the library will not display on a computer | It is a HEIC file. Most non-Apple browsers cannot show them. | View it in Safari. The original is stored untouched. |
| "Print in groups" message | More than 1,000 labels asked for at once | Print smaller ranges |
| A label got damaged | | More, Labels, **Reprint a label**. Scan what is left of it or type the number. |

## First print test

Do this once per printer, before any batch.

1. Load the labels. Note the exact size on the box.
2. In the app open **More, Labels**. Set "My usual label" to the matching format.
3. Tap **Print one test label**. A PDF opens.
4. Print it using the setup steps above for your printer. Paper size matching the label. Scale 100%.
5. Look at it: the thin outline should run along all four edges of the label, and the text should be sharp.
6. Open **Scan** in the app and scan the test label with the scanner you will use, then with the phone camera. Each should read `TEST-LABEL`.
7. Print one real item label (More, Labels, **Reprint a label**, type an item number). Scan it. The app should open that item.
8. Print one bin label (More, Labels, **Shelf and bin labels**). In Scan, choose Put away, scan the item label, then the bin label. The item should move to that bin.
9. Peel and stick one label on fabric or a poly bag and scan it again from arm's length.
10. Write down what worked: printer model, label stock, device used, paper size setting. Give that to Rob so this page can say Tested for your setup.

If step 6 fails with bars, repeat with the barcode style set to QR square.

What only a real device can show, and has not been checked: that the driver's paper size matches with no scaling or rotation, print darkness, read distance, how the 12-up Rollo sheet works for cutting apart, and alignment on real Avery sheets.
