// Flow 2: shelve an item by scanning, photograph it, sell it, refuse a second sale, pack the order (wrong item first).
// Real app, real database. Ids from e2e/.seed.json; needs a large photo at /tmp/big.jpg (or E2E_BIG_PHOTO).
import { chromium, devices } from "playwright";
import { BASE as base, seedIds, signIn } from "./lib.mjs";
const ids = seedIds();
const N = Number(ids.freeItem.slice(4));
const ITEM = ids.freeItem, OTHER = `ITM-${String(N + 1).padStart(6, "0")}`, BIG = process.env.E2E_BIG_PHOTO ?? "/tmp/big.jpg";
const ORDER = `WN-FLOW-${Date.now().toString(36)}`;
const b = await chromium.launch(); const c = await b.newContext({ ...devices["iPhone 14"] }); const page = await c.newPage();
const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
const main = () => page.evaluate(() => document.querySelector("main").innerText);
const scan = async (label, code) => { const i = page.locator("main input[enterkeyhint=go]").first(); await i.fill(code); await i.press("Enter"); await page.waitForTimeout(900); };
await signIn(page);

console.log("--- 1. scan an item, then a bin");
await page.goto(base + "/scan"); await page.waitForTimeout(500);
await page.locator("main button", { hasText: "Put away" }).first().click(); await page.waitForTimeout(400);
await scan("Scan or type a code", ITEM); await scan("Scan or type a code", "LOC:B-03-04");
console.log((await main()).split("\n").filter((l) => (l.includes(ITEM) || /B-03-04|put|moved|shelf/i.test(l))).slice(0, 4).join(" | "));
await page.goto(`${base}/inventory/${ITEM}`); await page.waitForTimeout(400);
console.log("item page shows bin B-03-04:", /B-03-04/.test(await main()));

console.log("--- 2. take a large photo (goes straight to private storage)");
await page.goto(`${base}/photo/${ITEM}`); await page.waitForTimeout(500);
await page.setInputFiles('input[type=file]', BIG); await page.waitForTimeout(5000);
const t = await main(); console.log("front marked taken:", !/Front \(not taken yet\)/.test(t), "| error shown:", /didn.t|couldn.t|too large|went wrong/i.test(t));
await page.screenshot({ path: "/tmp/shots/flow-photo.png", fullPage: true });

console.log("--- 3. record a sale");
await page.goto(`${base}/sales/new?item=${ITEM}`); await page.waitForTimeout(600);
await page.fill("input[name=price]", "42.00"); await page.selectOption("select[name=channel_id]", { label: "Whatnot" });
await page.fill("input[name=order_number]", ORDER); await page.fill("input[name=shipping_charged]", "5.99");
await page.getByRole("button", { name: "Record sale" }).click(); await page.waitForTimeout(1800);
console.log("after sale url:", new URL(page.url()).pathname.replace(/[0-9a-f-]{36}/, "<id>"));
console.log((await main()).split("\n").filter((l) => /profit|cost|fee|\$/i.test(l)).slice(0, 10).join(" | "));
await page.screenshot({ path: "/tmp/shots/flow-sale.png", fullPage: true });

console.log("--- 4. selling it again is refused");
await page.goto(`${base}/sales/new?item=${ITEM}`); await page.waitForTimeout(600);
console.log("refused:", (await main()).split("\n").filter((l) => /already sold/i.test(l)).slice(0, 1).join(" | "));

console.log("--- 5. pack the order: wrong item, then the right one");
await page.goto(base + "/orders"); await page.waitForTimeout(500);
const href = await page.evaluate((o) => [...document.querySelectorAll("main a[href^='/orders/']")].find((a) => a.textContent.includes(o))?.getAttribute("href"), ORDER);
console.log("order found in Awaiting:", !!href);
await page.goto(base + href); await page.waitForTimeout(500);
console.log("Packed disabled before scanning:", await page.getByRole("button", { name: "Packed" }).isDisabled());
await scan("Scan each item into the box", OTHER);
console.log("wrong item warning:", (await main()).split("\n").filter((l) => /isn.t|wrong|not in this order|doesn.t belong/i.test(l)).slice(0, 1).join(""));
console.log("Packed still disabled:", await page.getByRole("button", { name: "Packed" }).isDisabled());
await scan("Scan each item into the box", ITEM);
console.log("Packed enabled after right item:", await page.getByRole("button", { name: "Packed" }).isEnabled());
await page.getByRole("button", { name: "Packed" }).click(); await page.waitForTimeout(1200);
await page.screenshot({ path: "/tmp/shots/flow-packed.png", fullPage: true });
console.log("order shows packed:", /packed/i.test(await main()));
if (errs.length) console.log("ERRORS", errs);
await b.close();
