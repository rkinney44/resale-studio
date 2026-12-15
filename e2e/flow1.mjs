// Flow 1: adding stock on the floor (guided one-at-a-time flow), then a batch and its labels through a tracked print run.
// Real app, real database. Usage: node e2e/flow1.mjs   (server on E2E_BASE, default http://localhost:3111; ids from e2e/.seed.json)
import { chromium, devices } from "playwright";
import { PDFDocument } from "pdf-lib";
import { BASE as base, seedIds, signIn } from "./lib.mjs";
const ids = seedIds();
const b = await chromium.launch(); const c = await b.newContext({ ...devices["iPhone 14"] }); const page = await c.newPage();
const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
const main = () => page.evaluate(() => document.querySelector("main").innerText);
const check = (label, ok) => { console.log(`${ok ? "PASS" : "FAIL"} ${label}`); if (!ok) process.exitCode = 1; };
await signIn(page);

console.log("--- 1. guided floor flow: one item, new number, no photo, a recent product, label, bin");
await page.goto(base + "/add"); await page.waitForTimeout(600);
await page.getByRole("button", { name: /No label yet: make a new number/ }).click(); await page.waitForTimeout(400);
await page.getByRole("button", { name: "Skip photo" }).click(); await page.waitForTimeout(300);
await page.getByRole("button", { name: /Wrap Midi Dress/ }).first().click(); await page.waitForTimeout(500);
await page.getByRole("button", { name: "Good", exact: true }).click();
await page.getByRole("button", { name: "Save", exact: true }).click(); await page.waitForTimeout(1500);
let t = await main();
const code = t.match(/ITM-\d{6}/)?.[0];
check(`saved with a new item number (${code})`, !!code);
await page.getByRole("button", { name: "The label is on it" }).click(); await page.waitForTimeout(400);
const bin = page.locator("main input[enterkeyhint=go]").first(); await bin.fill("A-02-03"); await bin.press("Enter"); await page.waitForTimeout(1200);
t = await main();
check("done step names the bin", /A-02-03/.test(t));
await page.screenshot({ path: "/tmp/shots/w2-floor-flow.png", fullPage: true });
await page.goto(base + `/inventory/${code}`); await page.waitForTimeout(500);
check("item page shows the bin", /A-02-03/.test(await main()));

console.log("--- 2. a batch of the same product");
const t0 = Date.now();
await page.goto(base + `/add?mode=batch&product=${ids.dress}`); await page.waitForTimeout(600);
for (const s of ["S", "M", "L", "XL"]) await page.getByRole("button", { name: s, exact: true }).click();
await page.getByRole("textbox", { name: "Colors" }).fill("Ivory"); await page.getByRole("button", { name: "Add colors" }).click();
await page.getByRole("textbox", { name: "Same number for all" }).fill("25"); await page.getByRole("button", { name: "Fill in" }).click();
await page.getByRole("button", { name: "New with tags" }).click();
await page.getByRole("button", { name: /Create/ }).click();
await page.waitForTimeout(2500);
console.log("batch seconds:", ((Date.now() - t0) / 1000).toFixed(1));
t = await main();
check("batch made 100 items", /100/.test(t));
const links = await page.evaluate(() => [...document.querySelectorAll("main a[href]")].map((a) => a.getAttribute("href")));
const labelHref = links.find((h) => h.startsWith("/labels?batch="));
check(`batch links to its labels by batch (${labelHref})`, !!labelHref);

console.log("--- 3. labels through a tracked print run");
await page.goto(base + labelHref); await page.waitForTimeout(800);
await page.screenshot({ path: "/tmp/shots/flow1-labels.png", fullPage: true });
const startRun = page.getByRole("button", { name: /labels ready to print/ }).first();
check("labels page offers a print run", await startRun.count() > 0);
await startRun.click(); await page.waitForURL(/\/labels\/job\//, { timeout: 15000 }).catch(() => {});
check(`print run page opened (${new URL(page.url()).pathname.replace(/[0-9a-f-]{36}/, "<id>")})`, /\/labels\/job\//.test(page.url()));
const pdfHref = await page.evaluate(() => [...document.querySelectorAll("a[href^='/api/labels/job']")].map((a) => a.getAttribute("href"))[0]);
check("print run has a PDF link", !!pdfHref);
if (pdfHref) {
  const res = await page.request.get(base + pdfHref);
  check(`label PDF ${res.status()} ${res.headers()["content-type"]}`, res.ok() && /pdf/.test(res.headers()["content-type"] ?? ""));
  if (res.ok()) { const pdf = await PDFDocument.load(await res.body()); const s = pdf.getPage(0).getSize(); console.log("pages:", pdf.getPageCount(), "size mm:", (s.width / 72 * 25.4).toFixed(1), "x", (s.height / 72 * 25.4).toFixed(1)); }
}
// open the file the way she would (a new tab), which is what enables the "did these print?" answer
const [tab] = await Promise.all([c.waitForEvent("page", { timeout: 15000 }).catch(() => null), page.locator("main a[href^='/api/labels/job']").first().click()]);
if (tab) await tab.close();
const fine = page.getByRole("button", { name: /printed fine/i }).first();
check("print run asks for confirmation", await fine.count() > 0);
if (await fine.count()) { await fine.click(); await page.waitForTimeout(1500); }
const after = await main();
check("confirming marks the run printed", /printed/i.test(after) && !/printed fine/i.test(after.split("\n").filter((l) => /^They printed fine/i.test(l)).join("")));
console.log(after.split("\n").filter((l) => /print/i.test(l)).slice(0, 4).join(" | "));
await page.screenshot({ path: "/tmp/shots/flow1-job.png", fullPage: true });
check("no page errors", errs.length === 0); if (errs.length) console.log("ERRORS", errs);
await b.close();
