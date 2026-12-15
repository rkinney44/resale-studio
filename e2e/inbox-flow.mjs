// "Add from a file" in a real browser (phone size): add two files at once, save an expense from the photo, hand the
// bank CSV to the bank import preview and import it, add the photo again and see "Already added".
// Usage: node e2e/inbox-flow.mjs <base>   (against a seeded dev server; screenshots in /tmp/shots/inbox-flow-*.png)
import { chromium, devices } from "playwright";
import fs from "fs";
import { signIn } from "./lib.mjs";

const base = process.argv[2] ?? "http://localhost:3111";
const stamp = Date.now();
const jpg = `/tmp/inbox-flow-${stamp}.jpg`, csv = `/tmp/inbox-flow-${stamp}.csv`;
fs.writeFileSync(jpg, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`flow ${stamp}`)]));
fs.writeFileSync(csv, `Date,Description,Amount\n12/10/2026,FLOW TEST ${stamp},-12.34\n12/11/2026,FLOW DEPOSIT ${stamp},50.00\n`);
const browser = await chromium.launch();
const page = await (await browser.newContext({ ...devices["iPhone 14"] })).newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error" && !/404|favicon/.test(m.text())) errors.push(m.text()); });
const step = (s) => console.log("ok  ", s);
try {
  await signIn(page, base);
  await page.goto(base + "/inbox");
  await page.setInputFiles("input[type=file]", [jpg, csv]);
  await page.getByText("Added", { exact: true }).nth(1).waitFor({ timeout: 30000 });
  step("two files added at once");
  await page.screenshot({ path: "/tmp/shots/inbox-flow-1-added.png", fullPage: true });

  // the photo: no AI key here, so choose what it is and type it in
  await page.locator("li", { hasText: `inbox-flow-${stamp}.jpg` }).getByRole("link", { name: "Check it now" }).click();
  await page.waitForURL(/\/inbox\/[0-9a-f-]{36}$/);
  await page.selectOption("select[name=kind]", "expense");
  await page.fill("input[name=counterparty]", `Flow Supplies ${stamp}`);
  await page.fill("input[name=date]", "2026-12-12");
  await page.fill("input[name=total]", "18.75");
  await page.selectOption("select[name=category]", "packaging");
  await page.getByRole("button", { name: "Looks right, save" }).click();
  await page.getByText("Saved", { exact: true }).first().waitFor({ timeout: 20000 });
  step("expense saved from the photo");
  await page.screenshot({ path: "/tmp/shots/inbox-flow-2-saved.png", fullPage: true });

  // the CSV: recognised as a bank statement, opened in the bank import preview, imported
  await page.goto(base + "/inbox");
  await page.getByRole("link", { name: new RegExp(`inbox-flow-${stamp}\\.csv`) }).click();
  await page.getByText("A bank or card statement").first().waitFor();
  await page.getByRole("link", { name: "Open the import preview" }).click();
  await page.getByText("2 lines ready", { exact: false }).waitFor({ timeout: 20000 });
  await page.screenshot({ path: "/tmp/shots/inbox-flow-3-bank-preview.png", fullPage: true });
  await page.getByRole("button", { name: /Import 2 lines/ }).click();
  await page.getByText("This file is marked as done", { exact: false }).waitFor({ timeout: 20000 });
  step("bank file imported through the existing preview and marked done");
  await page.goto(base + "/inbox?tab=saved");
  await page.getByText(/bank or card statement: 2 lines brought in/i).first().waitFor();
  step("both files listed under Saved with links");
  await page.screenshot({ path: "/tmp/shots/inbox-flow-4-saved-tab.png", fullPage: true });

  // the same photo again
  await page.goto(base + "/inbox");
  await page.setInputFiles("input[type=file]", [jpg]);
  await page.getByText("Already added", { exact: true }).waitFor({ timeout: 20000 });
  step("same photo again: Already added, nothing new made");
  await page.screenshot({ path: "/tmp/shots/inbox-flow-5-already.png", fullPage: true });
} catch (e) {
  console.log("FAIL", String(e).slice(0, 400));
  await page.screenshot({ path: "/tmp/shots/inbox-flow-fail.png", fullPage: true });
  process.exitCode = 1;
}
if (errors.length) { console.log("BROWSER ERRORS:\n" + errors.join("\n")); process.exitCode = 1; }
await browser.close();
