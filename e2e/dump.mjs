// Prints the labels, inputs and buttons on a page so flows can be scripted. Usage: node e2e/dump.mjs <base> <path>
import { chromium, devices } from "playwright";
const [base, p] = process.argv.slice(2);
const b = await chromium.launch(); const c = await b.newContext({ ...devices["iPhone 14"] }); const page = await c.newPage();
await page.goto(base + "/login"); await page.fill("input[name=email]", "owner@example.test"); await page.fill("input[name=password]", "devpass");
await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login")), page.click("button[type=submit]")]);
await page.goto(base + p, { waitUntil: "load" }); await page.waitForTimeout(500);
console.log(await page.evaluate(() => [...document.querySelectorAll("main input, main select, main textarea, main button, main a[href]")].map((e) => {
  const lab = e.closest("label")?.querySelector("span")?.textContent ?? e.getAttribute("aria-label") ?? "";
  return `${e.tagName.toLowerCase()}${e.type ? "[" + e.type + "]" : ""} name=${e.getAttribute("name") ?? ""} label="${lab.trim().slice(0, 40)}" text="${(e.textContent ?? "").trim().slice(0, 40)}" ph="${e.getAttribute("placeholder") ?? ""}"${e.tagName === "A" ? " href=" + e.getAttribute("href") : ""}`;
}).join("\n")));
await b.close();
