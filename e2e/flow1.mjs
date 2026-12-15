import { chromium, devices } from "playwright";
import { PDFDocument } from "pdf-lib";
const base = "http://localhost:3111";
const b = await chromium.launch(); const c = await b.newContext({ ...devices["iPhone 14"] }); const page = await c.newPage();
const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
await page.goto(base + "/login"); await page.fill("input[name=email]", "owner@example.test"); await page.fill("input[name=password]", "devpass");
await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login")), page.click("button[type=submit]")]);
const t0 = Date.now();
await page.goto(base + "/add?mode=batch&product=6ee185d3-2475-4270-b195-d692d8051d17"); await page.waitForTimeout(600);
for (const s of ["S", "M", "L", "XL"]) await page.getByRole("button", { name: s, exact: true }).click();
await page.getByRole("textbox", { name: "Colors" }).fill("Ivory"); await page.getByRole("button", { name: "Add colors" }).click();
await page.getByRole("textbox", { name: "Same number for all" }).fill("25"); await page.getByRole("button", { name: "Fill in" }).click();
await page.getByRole("button", { name: "New with tags" }).click();
await page.screenshot({ path: "/tmp/shots/flow-batch-before.png", fullPage: true });
await page.getByRole("button", { name: /Create/ }).click();
await page.waitForTimeout(2500);
await page.screenshot({ path: "/tmp/shots/flow-batch-after.png", fullPage: true });
console.log("batch seconds:", ((Date.now() - t0) / 1000).toFixed(1));
const text = await page.evaluate(() => document.querySelector("main").innerText);
console.log(text.slice(0, 600));
const links = await page.evaluate(() => [...document.querySelectorAll("main a[href]")].map((a) => a.textContent.trim().slice(0, 40) + " -> " + a.getAttribute("href")));
console.log(links.join("\n"));
const labelHref = links.map((l) => l.split(" -> ")[1]).find((h) => h.startsWith("/labels"));
if (labelHref) {
  const q = labelHref.split("?")[1];
  const res = await page.request.get(`${base}/api/labels/items?${q}&format=dk1209`);
  console.log("label pdf status", res.status(), res.headers()["content-type"]);
  if (res.ok()) { const pdf = await PDFDocument.load(await res.body()); const s = pdf.getPage(0).getSize(); console.log("pages:", pdf.getPageCount(), "size mm:", (s.width / 72 * 25.4).toFixed(1), "x", (s.height / 72 * 25.4).toFixed(1)); }
  else console.log(await res.text());
}
if (errs.length) console.log("ERRORS", errs);
await b.close();
