// Phone screenshots of Add Item after scanning a new store barcode: one found online, one not found.
// Needs cached rows in barcode_lookups (the sandbox can't reach UPCitemdb), for example:
//   196012345671 found (payload with image https://img.example/levis-724.jpg), 099999999993 not found.
// The web picture is answered locally by this script, so no outside request is made.
// Usage: node e2e/upc-shots.mjs [base]   -> /tmp/shots/upc-*.png
import { chromium, devices } from "playwright";
import fs from "fs";
import { BASE, signIn } from "./lib.mjs";

const base = process.argv[2] ?? BASE;
const FOUND = process.env.UPC_FOUND ?? "196012345671", MISS = process.env.UPC_MISS ?? "099999999993";
fs.mkdirSync("/tmp/shots", { recursive: true });
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices["iPhone 14"] });
await ctx.route("https://img.example/**", (r) => r.fulfill({ path: "/tmp/fake-jeans.png", contentType: "image/png" }));
const page = await ctx.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));
await signIn(page, base);
let bad = 0;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "BAD "} ${what}`); if (!ok) bad++; };

for (const [upc, name, want] of [[FOUND, "found", "online-found"], [MISS, "not-found", "online-not-found"]]) {
  // batch tab: the new product form shows straight away
  await page.goto(`${base}/add?upc=${upc}&mode=batch`, { waitUntil: "load" });
  await page.getByTestId(want).waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
  check(true, `${name}: batch form shows ${want}`);
  if (name === "found") {
    const nameVal = await page.getByLabel("Name").inputValue();
    check(nameVal === "Women's 724 High Rise Straight Jeans", `name prefilled without the repeated brand (${nameVal})`);
    check((await page.getByText("Found online, please check").count()) >= 4, "fields are marked Found online, please check");
    check(await page.getByText("Picture from the web, not your photo").isVisible(), "picture is labeled as from the web");
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(overflow <= 4, `${name}: no sideways overflow (${overflow}px)`);
  await page.screenshot({ path: `/tmp/shots/upc-${name}-batch.png`, fullPage: true });

  // one at a time: scan step, then straight to the details
  await page.goto(`${base}/add?upc=${upc}`, { waitUntil: "load" });
  await page.getByRole("button", { name: /No label yet/ }).click();
  const skip = page.getByRole("button", { name: "Skip photo" });
  if (await skip.isVisible().catch(() => false)) await skip.click();
  await page.getByTestId(want).waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
  if (name === "found") {
    check((await page.getByLabel("Size").inputValue()) === "28x30", "size prefilled into this item's size");
    check((await page.getByLabel("Color").inputValue()) === "Dark Indigo", "color prefilled into this item's color");
  }
  await page.screenshot({ path: `/tmp/shots/upc-${name}-single.png`, fullPage: true });
}
check(errors.length === 0, `no console errors${errors.length ? ": " + errors.join(" | ") : ""}`);
console.log(bad ? `${bad} problems` : "all clean");
await browser.close();
process.exit(bad ? 1 : 0);
