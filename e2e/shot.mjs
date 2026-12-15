// Usage: node e2e/shot.mjs <base> <path>[,<path>...] [mobile|desktop|ipad] -> screenshots in /tmp/shots, console errors printed
import { chromium, devices } from "playwright";
const [base, paths, size = "mobile"] = process.argv.slice(2);
const browser = await chromium.launch();
const opts = size === "mobile" ? devices["iPhone 14"] : size === "ipad" ? devices["iPad (gen 7) landscape"] : { viewport: { width: 1280, height: 850 } };
const ctx = await browser.newContext({ ...opts });
const page = await ctx.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(base + "/login");
await page.fill('input[name=email]', process.env.E2E_EMAIL ?? "owner@example.test");
await page.fill('input[name=password]', process.env.E2E_PASSWORD ?? "devpass");
await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login")), page.click('button[type=submit]')]);
for (const p of paths.split(",")) {
  const res = await page.goto(base + p, { waitUntil: "load" });
  await page.waitForTimeout(700);
  const name = (p === "/" ? "home" : p.replace(/^\//, "").replace(/[\/?=&]/g, "_")) + "-" + size + ".png";
  await page.screenshot({ path: "/tmp/shots/" + name, fullPage: true });
  console.log(res?.status(), p, "->", name);
}
if (errors.length) console.log("CONSOLE ERRORS:\n" + errors.join("\n"));
await browser.close();
