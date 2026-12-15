// Flow 3: the wave 2 paths, in the real UI against the real app and database.
//   A. first run on an empty studio goes to /welcome              (needs E2E_EMPTY_BASE: a second server on an empty database)
//   B. an inventory assistant lands in the scan loop and cannot open Money
//   C. a hold blocks a sale; "sell it anyway" with a reason works and the reason is in the change history
//   D. correcting a sale's fee with a reason shows in the change history
//   E. a full refund with the item returned, then the inspection step puts it back in stock
//   F. writing off an item
//   G. a quantity to-do on Listings to Update, completed there
//   H. a receipt added with no connection waits on the device (status chip in the shell) and uploads when back online
//   I. a full backup on /data, part 1 downloaded and opened as a zip
// Usage (see docs/10-testing.md):
//   node e2e/flow3.mjs      with E2E_BASE (default http://localhost:3111) on the seeded dev database, ids from e2e/.seed.json,
//                           a helper sign-in inv@example.test / devpass (scripts/dev-user.sh ... inventory_assistant),
//                           and E2E_EMPTY_BASE pointing at a server whose database has only an owner sign-in.
import { chromium, devices } from "playwright";
import { unzipSync } from "fflate";
import fs from "fs";
import { execFileSync } from "child_process";
import { BASE as base, seedIds, signIn } from "./lib.mjs";

const ids = seedIds();
const emptyBase = process.env.E2E_EMPTY_BASE;
const b = await chromium.launch();
const errs = [];
let failed = 0;
const check = (label, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${label}${extra ? `  (${extra})` : ""}`); if (!ok) failed++; };
const phone = async () => { const c = await b.newContext({ ...devices["iPhone 14"], acceptDownloads: true }); const p = await c.newPage(); p.on("pageerror", (e) => errs.push(String(e))); p.on("dialog", (d) => d.accept()); return { c, p }; };
const text = (p) => p.evaluate(() => document.querySelector("main")?.innerText ?? document.body.innerText);
const path = (p) => new URL(p.url()).pathname;
const formWith = (p, button) => p.locator("form", { has: p.getByRole("button", { name: button }) }).first();
const scanInto = async (p, code) => { const i = p.locator("main input[enterkeyhint=go]").first(); await i.fill(code); await i.press("Enter"); await p.waitForTimeout(1200); };
const price = (n) => n.toFixed(2);

// ---------- A ----------
console.log("--- A. first run on an empty studio");
if (!emptyBase) check("E2E_EMPTY_BASE is set (a server on an empty database)", false, "skipped");
else {
  const { c, p } = await phone();
  await signIn(p, emptyBase);
  await p.waitForTimeout(800);
  check("the owner of an empty studio lands on /welcome", path(p) === "/welcome", path(p));
  const t = await text(p);
  check("the welcome screen walks through setup", /shel|label|first/i.test(t), t.split("\n").slice(0, 3).join(" | "));
  await p.screenshot({ path: "/tmp/shots/w2-welcome.png", fullPage: true });
  await p.goto(emptyBase + "/"); await p.waitForTimeout(500);
  check("Home sends a first-run owner to /welcome too", path(p) === "/welcome", path(p));
  await c.close();
}

// ---------- B ----------
console.log("--- B. an inventory assistant");
{
  const { c, p } = await phone();
  await signIn(p, base, "inv@example.test", "devpass");
  await p.waitForTimeout(800);
  check("lands on Get Organized (the scan loop)", path(p) === "/recovery", path(p));
  check("the scan box is there", await p.locator("main input[enterkeyhint=go]").count() > 0);
  await p.goto(base + "/money"); await p.waitForTimeout(600);
  const t = await text(p);
  check("cannot open Money", path(p) !== "/money" && !/Am I making money|Profit/i.test(t), `${path(p)}: ${t.split("\n").find((l) => /owner|cleared/i.test(l)) ?? ""}`);
  await c.close();
}

const { c, p } = await phone();
await signIn(p);

// ---------- C ----------
console.log("--- C. a hold blocks a sale; overriding it needs a reason");
const holdReason = `For Dana, paying Friday (${Date.now().toString(36)})`;
await p.goto(base + "/orders/hold"); await p.waitForTimeout(600);
await p.getByLabel("Why is it on hold?").fill(holdReason);
await scanInto(p, ids.holdItem);
check(`${ids.holdItem} is on hold`, (await text(p)).includes(ids.holdItem));
await p.goto(`${base}/sales/new?item=${ids.holdItem}`); await p.waitForTimeout(800);
check("the sale form says the item is on hold", /This item is on hold/.test(await text(p)));
const sale = formWith(p, "Record sale");
await sale.locator("input[name=price]").fill("40.00");
await sale.locator("select[name=channel_id]").selectOption({ label: "Whatnot" });
await p.getByRole("button", { name: "Record sale" }).click(); await p.waitForTimeout(800);
check("without ticking 'Sell it anyway' nothing is recorded", path(p) === "/sales/new");
const overrideWhy = `Sold to Dana on Whatnot after all ${Date.now().toString(36)}`;
await sale.locator("input[name=override_hold]").check();
await sale.locator("input[name=override_reason]").fill(overrideWhy);
await p.getByRole("button", { name: "Record sale" }).click(); await p.waitForURL(/\/sales\/[0-9a-f-]{36}/, { timeout: 15000 }).catch(() => {});
check("with the override and a reason the sale is recorded", /^\/sales\/[0-9a-f-]{36}$/.test(path(p)), path(p));
const heldSaleUrl = p.url();
await p.goto(base + "/money/audit?what=items"); await p.waitForTimeout(800);
check("the override reason is in the change history", (await text(p)).includes(overrideWhy));

// ---------- D ----------
console.log("--- D. correcting a sale's fee with a reason");
await p.goto(heldSaleUrl); await p.waitForTimeout(800);
await p.locator("summary", { hasText: "Correct this sale" }).click(); await p.waitForTimeout(300);
const fix = formWith(p, "Save the correction");
await fix.locator("input[name=marketplace_fee]").fill("2.50");
const feeWhy = `Whatnot statement shows 2.50 ${Date.now().toString(36)}`;
await fix.locator("input[name=reason]").fill(feeWhy);
await p.getByRole("button", { name: "Save the correction" }).click(); await p.waitForTimeout(1500);
check("the corrected fee is on the sale", /2\.50/.test(await text(p)));
await p.goto(base + "/money/audit?what=sales"); await p.waitForTimeout(800);
const audit = await text(p);
check("the fee correction and its reason are in the change history", audit.includes(feeWhy) && /2\.50/.test(audit));
await p.screenshot({ path: "/tmp/shots/flow3-audit.png", fullPage: true });

// ---------- E ----------
console.log("--- E. a full refund with the item returned, then the inspection");
await p.goto(`${base}/sales/new?item=${ids.refundItem}`); await p.waitForTimeout(800);
const s2 = formWith(p, "Record sale");
await s2.locator("input[name=price]").fill(price(30));
await s2.locator("select[name=channel_id]").selectOption({ label: "eBay" });
await p.getByRole("button", { name: "Record sale" }).click(); await p.waitForURL(/\/sales\/[0-9a-f-]{36}/, { timeout: 15000 }).catch(() => {});
check(`sold ${ids.refundItem}`, /^\/sales\/[0-9a-f-]{36}$/.test(path(p)), path(p));
const refund = formWith(p, "Record refund");
await refund.locator("input[name=amount]").fill(price(30));
await refund.locator("input[name=item_returned]").check();
if (await refund.locator("input[name=restock]").isChecked()) await refund.locator("input[name=restock]").uncheck();
await refund.locator("input[name=reason]").fill("Didn't fit");
await p.getByRole("button", { name: "Record refund" }).click(); await p.waitForTimeout(1800);
check("the sale shows as refunded", /refunded/i.test(await text(p)));
await p.goto(base + "/stock/returns"); await p.waitForTimeout(800);
let t = await text(p);
check(`${ids.refundItem} waits under Returned, to check`, t.includes(ids.refundItem));
const row = p.locator("main li, main form, main div", { hasText: ids.refundItem }).last();
const back = p.getByRole("button", { name: /back in stock|restock|put it back/i }).first();
if (await back.count()) { await back.click(); await p.waitForTimeout(1500); }
else console.log((await row.innerText()).slice(0, 300));
await p.goto(`${base}/inventory/${ids.refundItem}`); await p.waitForTimeout(600);
check("after the inspection it is in stock again", /In stock/i.test(await text(p)));

// ---------- F ----------
console.log("--- F. writing off an item");
await p.goto(`${base}/money/writeoffs?item=${ids.writeOffItem}`); await p.waitForTimeout(800);
const wo = formWith(p, "Write it off");
await wo.locator("select").first().selectOption({ index: 0 });
await wo.locator("input[name=note]").fill("Donated to the shelter");
await p.getByRole("button", { name: "Write it off" }).click(); await p.waitForTimeout(1500);
t = await text(p);
check(`${ids.writeOffItem} is written off`, t.includes(ids.writeOffItem) && /donated|written off/i.test(t));
await p.goto(`${base}/inventory/${ids.writeOffItem}`); await p.waitForTimeout(600);
check("the item page shows it as donated", /Donated/i.test(await text(p)));

// ---------- G ----------
console.log("--- G. a quantity to-do on Listings to Update");
await p.goto(`${base}/sales/new?item=${ids.qtyItem}`); await p.waitForTimeout(800);
const s3 = formWith(p, "Record sale");
await s3.locator("input[name=price]").fill(price(38));
await s3.locator("select[name=channel_id]").selectOption({ label: "Whatnot" });
await p.getByRole("button", { name: "Record sale" }).click(); await p.waitForURL(/\/sales\/[0-9a-f-]{36}/, { timeout: 15000 }).catch(() => {});
await p.goto(base + "/listings/tasks"); await p.waitForTimeout(800);
t = await text(p);
check("Listings to Update asks to change the quantity on eBay", /quantity/i.test(t) && /eBay/.test(t), t.split("\n").filter((l) => /quantity/i.test(l)).slice(0, 2).join(" | "));
await p.screenshot({ path: "/tmp/shots/w2-listings-tasks.png", fullPage: true });
const done = p.getByRole("button", { name: /done|changed it|I updated/i }).first();
check("there is a button to say it's done", await done.count() > 0);
if (await done.count()) { await done.click(); await p.waitForTimeout(1500); }
await p.goto(base + "/listings/tasks"); await p.waitForTimeout(800);
check("the quantity to-do is gone after completing it", !/Set the quantity to 2/.test(await text(p)));
const left = execFileSync("psql", ["-h", "/tmp", "-p", "54329", "-U", "postgres", "-d", process.env.E2E_DB ?? "resale_dev", "-Atc",
  `select count(*) from tasks where listing_id = '${ids.qtyListing}' and kind = 'update_quantity' and status = 'done'`], { encoding: "utf8" }).trim();
check("the database has the quantity to-do as done", left === "1", left);

// ---------- H ----------
console.log("--- H. a receipt with no connection waits on the device, then uploads");
const receipt = "/tmp/flow3-receipt.png";
execFileSync("python3", ["-c", `from PIL import Image, ImageDraw; im=Image.new('RGB',(600,900),'white'); d=ImageDraw.Draw(im); d.text((40,40),'THRIFT RUN  ${Date.now()}',fill='black'); d.text((40,90),'TOTAL 23.50',fill='black'); im.save('${receipt}')`]);
await p.goto(base + "/purchases/receipts"); await p.waitForTimeout(800);
const before = (await text(p)).match(/receipt/gi)?.length ?? 0;
const up = formWith(p, "Add receipt");
await up.locator("input[type=file]").setInputFiles(receipt);
await c.setOffline(true);
await p.getByRole("button", { name: "Add receipt" }).click(); await p.waitForTimeout(1500);
t = await text(p);
check("offline: it says the receipt is saved on this device", /saved on this device/i.test(t));
const chip = p.locator("[data-testid=pending-chip]");
check("the waiting-work chip shows in the app shell", await chip.count() > 0 && await chip.isVisible());
await p.screenshot({ path: "/tmp/shots/w2-pending-chip.png" });
if (await chip.count()) {
  const box = await chip.boundingBox(), nav = await p.locator("nav[aria-label=Main]").boundingBox();
  check("the chip sits above the tab bar and its Add button", !!box && !!nav && box.y + box.height <= nav.y - 24, box && nav ? `chip bottom ${Math.round(box.y + box.height)}, tab bar top ${Math.round(nav.y)}` : "");
}
await c.setOffline(false);
await p.evaluate(() => window.dispatchEvent(new Event("online")));
for (let i = 0; i < 30 && await chip.count(); i++) await p.waitForTimeout(1000);
check("back online, the receipt uploads by itself and the chip goes away", await chip.count() === 0);
await p.goto(base + "/purchases/receipts"); await p.waitForTimeout(800);
const after = (await text(p)).match(/receipt/gi)?.length ?? 0;
const docs = execFileSync("psql", ["-h", "/tmp", "-p", "54329", "-U", "postgres", "-d", process.env.E2E_DB ?? "resale_dev", "-Atc", "select count(*) from documents where created_at > now() - interval '5 minutes'"], { encoding: "utf8" }).trim();
check("the receipt is in the database", Number(docs) >= 1, `documents in the last 5 minutes: ${docs}; mentions on the page ${before} -> ${after}`);

// ---------- I ----------
console.log("--- I. a full backup, part 1 downloaded as a zip");
await p.goto(base + "/data"); await p.waitForTimeout(800);
await p.getByRole("button", { name: "Start a full backup" }).click();
const part1 = p.locator("a[href*='/api/backup/runs/'][href*='/parts/0']").first();
await part1.waitFor({ timeout: 60000 }).catch(() => {});
check("the backup lists its parts", await part1.count() > 0);
await p.screenshot({ path: "/tmp/shots/w2-data-backup.png", fullPage: true });
if (await part1.count()) {
  const [dl] = await Promise.all([p.waitForEvent("download", { timeout: 120000 }), part1.click()]);
  const file = `/tmp/flow3-backup-part1.zip`;
  await dl.saveAs(file);
  const bytes = fs.readFileSync(file);
  let names = [];
  try { names = Object.keys(unzipSync(new Uint8Array(bytes))); } catch (e) { console.log("unzip failed", String(e)); }
  check("part 1 is a valid zip with the database in it", names.length > 0, `${bytes.length} bytes, ${names.length} entries: ${names.slice(0, 5).join(", ")}`);
}

check("no page errors", errs.length === 0, errs.slice(0, 3).join(" / "));
await b.close();
console.log(`\nflow3: ${failed ? `${failed} failed` : "all passed"}`);
if (failed) process.exitCode = 1;
