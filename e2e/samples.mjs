import { chromium } from "playwright"; import fs from "fs";
const base = "http://localhost:3111"; const b = await chromium.launch(); const page = await (await b.newContext()).newPage();
await page.goto(base + "/login"); await page.fill("input[name=email]", "owner@example.test"); await page.fill("input[name=password]", "devpass");
await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login")), page.click("button[type=submit]")]);
const html = await (await page.request.get(base + "/labels/items?from=ITM-000001&to=ITM-000006")).text();
console.log([...new Set([...html.matchAll(/\/api\/labels\/[a-z]+\?[^"'\\ ]+/g)].map((m) => m[0].replace(/&amp;/g, "&")))].slice(0, 12).join("\n"));
for (const [name, url] of JSON.parse(process.argv[2] ?? "[]")) { const r = await page.request.get(base + url); console.log(r.status(), name); if (r.ok()) fs.writeFileSync("docs/samples/" + name, await r.body()); }
await b.close();
