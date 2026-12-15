// Downloads sample label files into docs/samples, straight from the label routes (the screens go through a tracked
// print run first; these direct links still work and are what the print run opens). Ids come from e2e/.seed.json.
// Usage: node e2e/samples.mjs            (writes the default set)
//        node e2e/samples.mjs '[["name.pdf", "/api/labels/items?..."]]'   (your own list)
import { chromium } from "playwright"; import fs from "fs";
import { BASE as base, seedIds, signIn } from "./lib.mjs";
const ids = seedIds();
const items = `from=${ids.firstItem}&to=ITM-000006`;
const DEFAULT = [
  ["item-labels-brother-dk1209-code128.pdf", `/api/labels/items?${items}&format=dk1209&symbology=code128`],
  ["item-labels-brother-dk1209-qr.pdf", `/api/labels/items?${items}&format=dk1209&symbology=qr`],
  ["item-labels-2x1-thermal.pdf", `/api/labels/items?${items}&format=thermal2x1`],
  ["item-labels-rollo-4x6-sheet.pdf", `/api/labels/items?${items}&format=rollo4x6`],
  ["item-labels-letter-30up.pdf", `/api/labels/items?${items}&format=letter30`],
  ["hangtags.pdf", `/api/labels/items?${items}&format=hangtag`],
  ["label-data-for-brother-software.csv", `/api/labels/csv?${items}`],
  ["show-labels.pdf", `/api/labels/show?show=${ids.show}`],
];
const list = process.argv[2] ? JSON.parse(process.argv[2]) : DEFAULT;
const b = await chromium.launch(); const page = await (await b.newContext()).newPage();
await signIn(page, base);
fs.mkdirSync("docs/samples", { recursive: true });
let bad = 0;
for (const [name, url] of list) {
  const r = await page.request.get(base + url);
  console.log(r.status(), r.headers()["content-type"], name);
  if (r.ok()) fs.writeFileSync("docs/samples/" + name, await r.body()); else bad++;
}
await b.close();
if (bad) process.exitCode = 1;
