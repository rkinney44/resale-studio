// Visits every listed page signed in, at a given screen size. Reports HTTP status, crashes and browser errors.
// Usage: node e2e/crawl.mjs <base> <size> <paths-file> [shots]
import { chromium, devices } from "playwright";
import fs from "fs";
import { fillPath, seedIds, signIn } from "./lib.mjs";
// paths may name seeded ids as {name} (see e2e/seed.ts); they are filled from e2e/.seed.json
const [base, size = "mobile", file, shots] = process.argv.slice(2);
const raw = fs.readFileSync(file, "utf8").split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
const ids = raw.some((p) => p.includes("{")) ? seedIds() : {};
const paths = raw.map((p) => fillPath(p, ids));
const opts = size === "mobile" ? devices["iPhone 14"] : size === "ipad" ? devices["iPad (gen 7) landscape"] : { viewport: { width: 1280, height: 850 } };
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...opts });
const page = await ctx.newPage();
let errs = [];
page.on("console", (m) => { if (m.type() === "error" && !/404 \(Not Found\)|favicon/.test(m.text())) errs.push(m.text().slice(0, 300)); });
page.on("pageerror", (e) => errs.push("PAGEERROR " + String(e).slice(0, 300)));
await signIn(page, base);
let bad = 0;
for (const p of paths) {
  errs = [];
  let status = 0, note = "";
  try {
    const res = await page.goto(base + p, { waitUntil: "load", timeout: 30000 });
    status = res?.status() ?? 0;
    await page.waitForTimeout(350);
    const text = await page.evaluate(() => document.body.innerText);
    if (/Application error|couldn.t load|Internal Server Error|Unhandled Runtime Error/i.test(text)) note = "CRASH-TEXT";
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 4) note += ` OVERFLOW+${overflow}px`;
    if (new URL(page.url()).pathname !== p.split("?")[0]) note += ` ->${new URL(page.url()).pathname}`;
    if (shots) await page.screenshot({ path: `/tmp/shots/${size}-${p.replace(/^\//, "").replace(/[\/?=&:]/g, "_") || "home"}.png`, fullPage: true });
  } catch (e) { note = "NAV-FAIL " + String(e).slice(0, 120); }
  const ok = status === 200 && !/CRASH|NAV-FAIL|OVERFLOW/.test(note) && errs.length === 0;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "BAD "} ${status} ${p} ${note}${errs.length ? "\n     " + errs.join("\n     ") : ""}`);
}
console.log(`\n${paths.length - bad} of ${paths.length} pages clean at ${size}`);
await browser.close();
