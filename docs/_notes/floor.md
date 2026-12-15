# Floor module: labels, shelves and bins, photography

Owner files: `src/app/(app)/labels/**`, `src/app/(app)/locations/**`, `src/app/(app)/photo/**`, `src/app/api/labels/**`,
`src/server/labels.ts`, `src/server/locations.ts`, `src/server/photos.ts`, `tests/labels.test.ts`, `tests/locations.test.ts`.
No migration was needed (`0120_floor.sql` does not exist). No new npm dependencies.

## How this was checked

- `npx vitest run tests/labels.test.ts tests/locations.test.ts`: 2 files, 33 tests, all passing (real Postgres, real row level security).
- `npx tsc --noEmit` filtered to this module's paths: clean. `npx eslint` on this module's paths: clean.
- **No page was opened in a browser.** `next dev` / `next build` were not run (per CONVENTIONS). Every page and client component
  is type checked and linted only. Server logic and the label route handlers are exercised by tests; the screens are not.

## Routes

Labels
| Route | What it does |
|---|---|
| `/labels` | Print center: six choices, how printing works, one-label test print, default label (owner/partner can save). Redirects `?items=`, `?from=&to=`, `?lot=` to `/labels/items` and `?show=<id>` to `/labels/show`. |
| `/labels/items` | Labels for new items. Accepts `?items=ITM-..,ITM-..`, `?from=&to=`, `?lot=<purchase id>`, `?since=today\|week` (rolling 24 hours / 7 days). Without parameters: shortcuts (last 24h, last 7 days, recent purchases) and a from/to/list form. PDF and CSV. |
| `/labels/hangtags` | Same chooser, hangtag format only. |
| `/labels/blank` | Reserve N numbers (`core.reserveLabels`), then print them. Redirects to `?from=&to=&made=` so a reload does not reserve again. Shows unused reserved numbers for reprinting. |
| `/labels/bins` | Pick shelves/bins/racks/stations (tap tiles, select all per unit), `?codes=` preselects. |
| `/labels/reprint` | Scan or type an item number or bin; prints that one label again. |
| `/labels/show` | `?show=<id>` prints big-number labels from `show_items.lot_number` (falls back to `position`); otherwise lists planning/ready/live shows. |
| `/labels/help` | Printer setup and paper size steps, scanners. |

Label downloads (GET, `getCtx` check, 401 plain text when signed out, 400 plain text with a readable message for user errors)
| Route | Returns |
|---|---|
| `/api/labels/items?items=\|from=&to=\|lot=\|since=&format=&symbology=` | `application/pdf`, inline |
| `/api/labels/csv?...same item parameters` | `text/csv` attachment: `item_number,barcode_value,name,size,color,purchase` |
| `/api/labels/locations?codes=A-01-01,..&under=A` | PDF. `under` = every leaf spot inside a unit/rack/room |
| `/api/labels/show?show=<id>` | PDF |
| `/api/labels/test?format=` | One test label with an outline at the label edge, payload `TEST-LABEL` |

`format` = `dk1209 | thermal2x1 | rollo4x6 | letter30 | hangtag`; `symbology` = `code128 | qr`. Missing values fall back to
the `label` row in `settings`. Other modules can link straight to these or to `/labels?items=...`.

Locations
| Route | What it does |
|---|---|
| `/locations` | Counts (no shelf, processing, waiting to ship, missing; each opens a list via `?list=`), capacity bar, map (units as columns, shelves as rows with top shelf on top, bins as tiles with count/capacity, a word for nearly full / full / over, and a color legend), racks, stations, other bins, rooms and zones, recent counts. `?new=<code>` redirects to the single-bin form prefilled. |
| `/locations/new` | Shelving unit wizard with live preview, garment rack, one bin, station, room or zone. `?kind=&code=` prefill. |
| `/locations/[code]` | Contents with photos, capacity bar, print label, count it, scan items in continuously, move everything, edit name/capacity, archive if empty, children, missing-last-seen-here, recent movement history. Unknown code offers to add it. |
| `/locations/audit` | Scan bin (or `?bin=`), scan items, result: expected vs found, not found (mark missing), don't belong (record here), unknown codes. |

Photography
| Route | What it does |
|---|---|
| `/photo` | Scan an item label or pick from "Waiting for photos" (on-hand items with zero photos, oldest first). |
| `/photo/[code]` | Guided shot list, big camera button (`<input type="file" accept="image/*" capture="environment">`), upload on capture, tick per shot, auto-advance, skip, retake, extra photos, reorder, make cover, remove (owner/partner), "Next item". AI suggestions with per-field accept. `?t=apparel\|footwear\|handbag\|general` switches the list for this visit. |
| `/photo/templates` | Owner/partner editor for the `photo_templates` setting, one shot per line, empty = built-in list. |

## Server functions

`src/server/labels.ts`: `FORMATS`, `makeBarcode`, `chooseSymbology`, `code128ModuleMm`, `renderLabels`, `loadItemLabels`,
`loadLocationLabels`, `loadShowLabels`, `itemsCsv`, `parseItemCodes`, `itemQueryFromParams`, `hasItemQuery`, `getLabelSettings`,
`saveLabelSettings`, `reserveLabelRun`, `reservedUnused`, `recentLabelGroups`, `showsForLabels`.

`src/server/locations.ts`: `unitCodes`, `createUnit`, `createRack`, `createPlace`, `cleanCode`, `storageOverview`, `buildMap`,
`fullness`, `listFloorItems`, `locationDetail`, `updateLocation`, `archiveLocation`, `moveAll`, `scanInto`, `auditExpected`,
`saveAudit`, `markMissing`, `moveHere`, `recentAudits`, `holdingSpots`, `spotCodesUnder`, `PRESENT`.

`src/server/photos.ts`: `DEFAULT_TEMPLATES`, `getTemplates`, `saveTemplates`, `photoItem`, `itemPhotos`, `photoQueue`, `savePhoto`,
`removePhoto`, `reorderPhotos`, `setCover`, `loadAiImages`, `storeIdentification`, `latestSuggestion`, `applySuggestion`,
`rejectSuggestion`, `aiCopyPath`, `extFor`.

## Design decisions worth knowing

- **Labels never read money.** Label queries use `v_items` and the money-free `lot_labels` view only. Tests run them as an
  inventory assistant who has no access to `item_costs` or `purchase_lots`.
- **Barcode sizing.** Bars are sized to a whole number of printer dots (300 dpi for Brother/letter/hangtag, 203 dpi for
  thermal/Rollo). If a Code 128 bar would print narrower than 0.25 mm in the space available, the label switches to QR by
  itself. `ITM-000001` and seven-digit `ITM-1234567` stay Code 128 on every format (0.34 mm bars on DK-1209).
  `LOC:A-03-02` stays Code 128; long bin names such as `LOC:GARAGE-RACK-12` become QR on small labels.
- **Occupancy** counts items whose status is in stock, processing, listed, reserved, sold (still on the shelf until shipped)
  or returned. Shipped, missing, donated, disposed, removed and blank reserved labels do not count.
- **Codes.** Units and racks take 1 to 3 letters so every generated code (`A-03-02`, `R-01`) is recognised by
  `classifyScan` when typed by hand. Rooms, stations and single bins take free codes (letters, digits, dashes, 20 max); those
  that do not match the hand-typed pattern (for example `PHOTO`) only resolve from a scanned label (`LOC:` prefix) or a link.
- **Counting changes nothing by itself.** `saveAudit` records the result and stamps `last_audited_at` on items actually seen.
  Marking missing and recording strays are separate, explicit taps. One exception: an item already marked missing that is
  scanned in the bin it was last recorded in is set back to in stock, and its open `missing_item` task is closed.
- **Marking missing** creates one open `missing_item` task per item (urgent when the item is sold and waiting to ship) and a
  `missing_inventory` notification with dedupe key `missing:<item id>:<date>`.
- **Originals.** `savePhoto` writes the uploaded bytes unchanged to `photos/<item_code>/<uuid>.<ext>` with `is_original = true`.
  The browser also makes a smaller JPEG (longest side 1568 px) that is stored next to it as `<uuid>.ai.jpg` with no `photos`
  row. It exists only so AI can read large phone photos; it is never listed, shown or used as the item's photo.
- **AI acceptance.** Storing a suggestion applies nothing. Each field is accepted separately with the value the person
  approves. Low confidence (and any unrecognised confidence value) is refused server side unless the person ticks "I checked
  this myself". Condition and flaws go on the item. Brand, type and material go on the product: a new product is created if
  the item has none; a product shared with other items only has blanks filled (a conflicting value is kept and the person
  is told). Size, color, pattern and style choose or create the matching variant for this item only.
  Status becomes `accepted` when every offered, applicable field has been accepted, otherwise `partially_accepted`.
  What was accepted is stored under `_accepted` inside the suggestion JSON.

## Tests (what each proves)

`tests/labels.test.ts` (19 tests)
- 100 items from one batch purchase -> 100 page PDF on 62 x 29 mm pages (parsed back with pdf-lib), 100 distinct payloads
  equal to the item numbers, all Code 128, narrowest bar >= 0.25 mm; long names truncated.
- No cost anywhere: items have a real cost of $77.90; drawn text across all 5 formats x 2 symbologies and the CSV contain no
  `$`, "cost", "price" or the amount. Label data loads as a role that cannot read costs.
- CSV: header exact, 100 rows, 100 distinct barcode values.
- Page sizes and counts: 2 x 1 in (100 pages), Rollo 4 x 6 (9 pages, 12 up), Letter (4 pages, 30 up), hangtag 2 x 3.5 in.
- Reserved labels: 25 + 5 numbers are consecutive, unique, status `reserved_label`, print as number-only write-in labels.
- **Decode:** a generated Code 128 PNG and QR PNGs are decoded back to their text with `@zxing/library`
  (`RGBLuminanceSource` + `HybridBinarizer` + `MultiFormatReader`) using an inline zlib PNG reader. Works.
- QR fallback when Code 128 would be too thin; "too small" error when nothing fits.
- Bin labels carry `LOC:` payloads; 3 large bin labels fit one Rollo sheet; hangtag refused for bins.
- Show labels ordered by show number with item barcode.
- Default label setting: owner can save, assistant cannot.
- Route handlers (`/api/labels/*`): 401 when signed out, PDF headers and page counts when signed in, default format from
  settings, plain-language 400s, CSV, bin, show and test label routes. Only `getCtx` is replaced in these tests (there are
  no cookies in a test run); the database is real.

`tests/locations.test.ts` (14 tests; also holds the photography tests because this module owns two test files)
- Unit wizard codes and parent links; re-running adds only what is missing; shelves without bins; rack; room; station;
  single bin; bad input; fulfillment role cannot create.
- Scan-in loop: counts, already here, over capacity warning, wrong label types.
- Occupancy and capacity totals, free space never negative, attention lists, `fullness` levels, map shape.
- Batch move: 11 items -> 11 `item_movements` rows with reason `batch_move`, from, to and who.
- Edit, archive only when empty (including a unit with items inside its bins).
- Audit: expected / found / missing / unexpected / unknown, saved to `inventory_audits`, `last_audited_at`, mark missing
  creates tasks and notifications once, move strays here, recovery of a missing item, urgent task for a sold item.
- Photos: default templates match the spec; settings override and fallback; upload stored byte for byte (sha256 compared),
  path shape, `is_original`, sort and cover; delete is owner/partner only; fulfillment role cannot upload.
- AI: low confidence blocked without the tick, field-by-field apply, product/variant creation, shared product protected,
  dismissed suggestion cannot be applied.

One-off checks done by hand in this environment (not part of the test run):
- Sample PDFs for every format and both symbologies were rasterised with `pdftoppm` and looked at.
- Code 128 decoded with zxing-js from the rasterised **pages** (DK-1209 and letter and hangtag at 300 dpi, 2 x 1 and Rollo bin sheet at 203 dpi).
- QR decoded from rasterised pages with OpenCV's `QRCodeDetector` (DK-1209 at 300 and 600 dpi, 2 x 1 at 203, hangtag,
  letter sheet). zxing-js was unreliable on whole-page QR images (it read the cropped QR with one binarizer and failed with
  the other), so OpenCV was used as the second opinion. On the dense 12-up Rollo QR sheet OpenCV's multi-detect returned 3
  of the 5 codes in one pass; the same QR artwork decoded on the other sheets.

## Hardware

### What is implemented
- Print-ready PDFs at exact media sizes, and a CSV for label software. That is the whole printing path.
- **Not implemented and not claimed:** sending a job from the browser straight to a Brother or Rollo printer (no Brother
  b-PAC/SDK, no WebUSB, no Rollo API). The Labels page and the help page say this in plain words and say that printing has
  not been tried on her printer yet.
- Scanning uses the shared `<Scanner>` (camera, Bluetooth/USB keyboard-style scanner, typing). This module adds no scanner code.

### What was verified here (software only)
| Thing | Verified |
|---|---|
| DK-1209 page size | 62 mm x 29 mm (175.75 x 82.20 pt), one label per page |
| 2 x 1 in thermal | 144 x 72 pt, one per page |
| Rollo 4 x 6 | 288 x 432 pt; 12 item labels (2 x 1 in cells) or 3 bin labels (4 x 2 in cells) per page |
| US Letter 30-up | 612 x 792 pt; 3 x 10 cells of 2.625 x 1 in, 0.5 in top margin, 0.1875 in side margin, 2.75 in column pitch (Avery 5160 published geometry) |
| Hangtag | 144 x 252 pt (2 x 3.5 in), punch-hole guide circle |
| Barcode content | Code 128 and QR decode back to the exact text (see above) |
| Bar width | >= 0.25 mm on every format for 6 and 7 digit item numbers (computed, and asserted in tests) |

### What can only be verified with the physical device (none of it has been)
- **Brother QL-800 series + DK-1209:** that the driver's "62mm x 29mm" paper matches the PDF page with no scaling or
  rotation; that the 6 pt side / 9 pt top-bottom keep-clear zone clears the printer's unprintable margins; print darkness;
  that the printed Code 128 reads with her scanner and phone. QL-800 (USB only) cannot print from iPhone/iPad; the
  AirPrint path applies to QL-810W / QL-820NWB and is untested.
- **2 x 1 in thermal:** driver stock size, gap/black-mark calibration, whether a custom paper size is needed on macOS,
  203 dpi dot alignment (the design assumes 203 dpi; a 300 dpi model still works but bars are no longer dot-aligned).
- **Rollo 4 x 6:** driver paper size, that the 12-up sheet is acceptable to cut apart (it is a sheet layout on continuous
  4 x 6 labels, not 2 x 1 die-cut stock), AirPrint on the wireless model.
- **Letter sheets:** registration on real Avery 5160 stock. Any "fit to page" scaling shifts rows progressively.
- **Bluetooth / USB HID scanners:** pairing, Enter suffix, Code 128 enabled, reading the `:` in `LOC:` payloads correctly
  (some scanners set to a non-US keyboard layout change punctuation), read distance at 0.34 mm bars.
- **Phone camera:** scanning printed labels under her lighting; `capture="environment"` opening the rear camera on her iOS
  version inside the installed app; upload time for full-size photos on her connection; HEIC handling (see limits).
- **Brother P-touch Editor CSV merge:** the CSV columns are correct by test, but the merge steps were not run in P-touch Editor.

### Printer setup, step by step
The same steps are shown in the app at `/labels/help`. They are written from how these drivers generally work and were not
run on the devices; menu names can differ slightly by driver version.

All printers: paper size must match the label size chosen in the app; scale 100% / "Actual size" (never "Fit to page");
print the test label from `/labels` first and scan it.

Brother QL-800 series, DK-1209 (app format "Brother small label (DK-1209)")
- macOS: install the Brother QL driver, add the printer in System Settings > Printers & Scanners. On a QL-800 make sure the
  Editor Lite light is off. Open the PDF > File > Print > choose the Brother > Paper Size "62mm x 29mm" > Scale 100% > Print.
- Windows: install the Brother QL driver. Editor Lite light off. Open the PDF > Print > choose the Brother > Printer
  Properties / Preferences > Paper Size "62mm x 29mm" > back in the print screen choose "Actual size" > Print.
- iOS / iPadOS: QL-800 has no wireless, so print from a computer. QL-810W / QL-820NWB: open the PDF > Share > Print >
  choose the printer > confirm paper shows 62 x 29 mm > Print.
- P-touch Editor alternative: download the CSV in the app > new DK-1209 label > File > Database > Connect > choose the CSV >
  place `item_number` as text and `barcode_value` as a Code 128 or QR barcode > print all records.

2 x 1 inch thermal (app format "2 x 1 inch thermal label")
- macOS: install the maker's driver. Print > Paper Size > if no 2 x 1 in entry, Manage Custom Sizes > width 2 in, height
  1 in, margins 0 > Scale 100% > Print.
- Windows: install the maker's driver. Printer Properties / Preferences > label (stock) size 2.00 x 1.00 in (sometimes under
  Page Setup or Stocks) > print the PDF at "Actual size".
- iOS / iPadOS: only if the printer supports AirPrint or through the maker's app. Share > Print > choose printer > paper 2 x 1 in.

Rollo 4 x 6 (app format "Rollo 4 x 6 inch")
- macOS: install the Rollo driver. Print > Paper Size "4 x 6 in" (may show as 100 x 150 mm) > Scale 100% > Print.
- Windows: install the Rollo driver. Printing Preferences > paper size 4 x 6 in (100 x 150 mm) > print at "Actual size".
- iOS / iPadOS: wireless Rollo supports AirPrint: Share > Print > choose the Rollo > paper 4 x 6 in. USB Rollo needs a computer.

Any regular printer (app format "Letter sheet, 30 labels"): load Avery 5160-layout sheets, paper US Letter, scale 100%.

## Not done / known limitations

- **Screens are unverified in a browser** (see top). Nothing was tested on a real phone, iPad or desktop browser.
- **AI identification was never run against the real service** (no key here). `identifyItem` is called only from the
  `suggestFromPhotos` server action, which no test executes. Storing and applying suggestions is tested with a hand-made
  result. The "AI help isn't set up" state is driven by `aiConfigured()` and was not seen on screen.
- **Supabase storage mode is untested**; photo tests use local storage mode.
- **Removing a photo deletes the database row only.** `src/lib/storage.ts` has no delete function, so the file (and its
  `.ai.jpg` copy) stays in storage. Needs a `deleteFile` in the shared storage module.
- **AI copy depends on the browser** decoding the photo (`createImageBitmap`). If it cannot (for example a HEIC picked from
  the library in a browser without HEIC support), only the original is stored; AI then uses the original only if it is
  JPEG/PNG/WebP/GIF and under about 3.6 MB, otherwise that photo is skipped and the person is told how many were skipped.
  At most 8 photos are sent.
- **Search words ("keywords") from AI are shown but not saved anywhere** except inside the suggestion row; there is no
  keywords column on items or products. The listing module can read them from `ai_suggestions`.
- **A photographer cannot accept brand/type/material/size** when that needs a new product or variant: row level security
  only lets owner, partner and inventory assistant write products and variants. They get the standard "not allowed"
  message. Condition and flaws work for photographers.
- **Fulfillment assistants cannot mark items missing** (no insert on `tasks`); the count screen tells them to let the owner know.
- **No "label printed" tracking.** There is no column for it, so "Labels for new items" offers recent items and purchases
  instead of "not printed yet". Would need a column plus a write on a GET, so it was left out.
- **`since=today` means the last 24 hours**, not her calendar day (the server clock is not in her time zone).
- **Label text is Helvetica (WinAnsi).** Characters outside it (emoji, CJK and similar) are dropped from names on labels. Barcodes are unaffected.
- **Photo list choice (`?t=`) is per visit.** It is not saved to the product's `photo_template`. Items without a product default to the clothing list.
- **An in-progress count lives in the browser tab** (`sessionStorage`), so it survives a reload but not a different device or a closed tab.
- **Re-adding an archived code** of the same kind un-archives it but does not update its name or capacity.
- **Capacity totals** include every spot with a limit; if she sets limits on both a shelf and its bins, both are counted.
  The wizard never does this (limits go on bins, or on shelves when there are no bins).
- **Max 1,000 labels per PDF.** Larger ranges get a message asking to print in groups.
- The bin picker passes codes in the link; very large selections are capped with a "one unit at a time" message.

## Notes on shared code (not edited)

- `bwip-js` must be imported as `bwip-js/node` in this project: with `moduleResolution: "bundler"` the bare `bwip-js`
  specifier does not resolve to any type declarations (its export map has only browser / electron / react-native / node conditions).
- `tests/helpers.ts` `testDb` sets `LOCAL_STORAGE_DIR` per test database; photo tests write under `/tmp/resale-storage-test-locations`.
- `core.moveItems` only resets `missing` to `in_stock` when the location changes; `locations.scanInto` and `saveAudit`
  handle the "found in the same bin" case themselves.
- Occupancy relies on status, not on other modules clearing `location_id` when an item ships.
