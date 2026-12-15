// Takes phone-sized, first-screen pictures of the main screens for a quick look. Usage: node e2e/showcase.mjs <base> '<json paths>'
import { chromium, devices } from "playwright";
const [base, json] = process.argv.slice(2);
const list = JSON.parse(json);
const b = await chromium.launch(); const c = await b.newContext({ ...devices["iPhone 14"] }); const page = await c.newPage();
const errs = []; page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
await page.goto(base + "/login"); await page.screenshot({ path: "/tmp/shots/show-01-signin.png" });
await page.fill("input[name=email]", "owner@example.test"); await page.fill("input[name=password]", "devpass");
await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login")), page.click("button[type=submit]")]);
for (const [name, p] of list) {
  const r = await page.goto(base + p, { waitUntil: "load" }); await page.waitForTimeout(900);
  await page.screenshot({ path: `/tmp/shots/show-${name}.png` });
  console.log(r?.status(), p, new URL(page.url()).pathname);
}
if (errs.length) console.log("ERRORS", errs);
await b.close();
