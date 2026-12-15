// Phone-size screenshots of the wave 2 screens into /tmp/shots/w2-*.png, for a person to look at.
// The floor flow, Listings to Update with a to-do, the waiting-work chip and the backup card after a run are taken by
// flow1.mjs and flow3.mjs while they work. Usage: node e2e/w2-shots.mjs  (E2E_EMPTY_BASE for /welcome)
import { chromium, devices } from "playwright";
import fs from "fs";
import { BASE as base, signIn } from "./lib.mjs";
fs.mkdirSync("/tmp/shots", { recursive: true });
const b = await chromium.launch();
const shoot = async (b0, list) => {
  const c = await b.newContext({ ...devices["iPhone 14"] }); const p = await c.newPage();
  await signIn(p, b0);
  for (const [name, path, fullPage = true] of list) {
    await p.goto(b0 + path); await p.waitForTimeout(900);
    if (name === "data") await p.locator("text=Full backup").first().scrollIntoViewIfNeeded().catch(() => {});
    await p.screenshot({ path: `/tmp/shots/w2-${name}.png`, fullPage });
    console.log(`w2-${name}.png  ${new URL(p.url()).pathname}`);
  }
  await c.close();
};
await shoot(base, [["home", "/"], ["stock", "/stock"], ["money", "/money"], ["money-exceptions", "/money/exceptions"], ["listings-tasks-empty", "/listings/tasks"], ["data", "/data"], ["settings", "/settings"], ["more", "/more"]]);
if (process.env.E2E_EMPTY_BASE) await shoot(process.env.E2E_EMPTY_BASE, [["welcome", "/welcome"]]);
await b.close();
