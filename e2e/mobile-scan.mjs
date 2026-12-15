// End-to-end camera scan in headless Chromium, using the app's real <Scanner> component.
//
//   node e2e/mobile-scan.mjs
//
// What it does: prints real labels with the app's own label maker (bwip-js, same settings as src/server/labels.ts uses),
// turns each one into a short video with ffmpeg, and feeds that video to Chromium as its camera
// (--use-fake-device-for-media-stream --use-file-for-fake-video-capture). The Scanner then has to find and read the code
// from live video frames, exactly as it would from a phone camera.
// It also checks typing, a handheld scanner typing with nothing focused, the on-screen keyboard staying down on touch
// devices, the remembered camera choice, sound unlock, and the camera-blocked instructions.
//
// What it does NOT prove: a real iPhone camera (focus, glare, motion, low light), the torch (the fake camera has none),
// sound actually coming out of a speaker, or iOS keyboard behaviour. Those are in docs/14-mobile-test-plan.md.
import { chromium, devices } from "playwright";
import bwipjs from "bwip-js";
import { execFileSync } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { bundle, page as html, reporter, serve } from "./mobile-harness.mjs";

const { check, done } = reporter("mobile-scan");
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rs-scan-"));
let ffmpeg = true;
try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { ffmpeg = false; }
if (!ffmpeg) { console.log("ffmpeg is not installed: the camera test can't run here."); process.exit(2); }

const LABELS = [
  { name: "Code 128 item label", bcid: "code128", text: "ITM-000123", opts: { scale: 3, height: 12, includetext: true }, width: 760 },
  { name: "Code 128 bin label", bcid: "code128", text: "LOC:A-03-02", opts: { scale: 3, height: 12 }, width: 760 },
  { name: "QR bin label", bcid: "qrcode", text: "LOC:GARAGE-RACK-12", opts: { scale: 6 }, width: 360 },
  { name: "QR item label", bcid: "qrcode", text: "ITM-1234567", opts: { scale: 6 }, width: 360 },
  { name: "EAN-13 product code", bcid: "ean13", text: "4006381333931", opts: { scale: 3, height: 14, includetext: true }, width: 520 },
  { name: "UPC-A product code", bcid: "upca", text: "012345678905", opts: { scale: 3, height: 14, includetext: true }, width: 520 },
  { name: "EAN-8 product code", bcid: "ean8", text: "96385074", opts: { scale: 3, height: 14, includetext: true }, width: 420 },
];

/** label PNG -> 1280x720 white frame with the label in the middle -> y4m video for the fake camera */
async function video(label, i) {
  const png = await bwipjs.toBuffer({ bcid: label.bcid, text: label.text, paddingwidth: 12, paddingheight: 12, backgroundcolor: "FFFFFF", ...label.opts });
  const pngPath = path.join(tmp, `label-${i}.png`), out = path.join(tmp, `label-${i}.y4m`);
  await fs.writeFile(pngPath, png);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-loop", "1", "-i", pngPath, "-t", "1", "-r", "10",
    "-vf", `scale=${label.width}:-2:flags=neighbor,pad=1280:720:(ow-iw)/2:(oh-ih)/2:white,format=yuv420p`, "-pix_fmt", "yuv420p", out]);
  return out;
}

const script = await bundle("mobile-harness-scan.tsx");
const site = await serve(async (req, res, url) => {
  if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html" }); res.end(html("Scanner harness", script)); return true; }
  return false;
});
const scans = (p) => p.evaluate(() => window.__scans);
const waitScan = (p, text, ms = 15000) => p.waitForFunction((t) => window.__scans.includes(t), text, { timeout: ms }).then(() => true, () => false);

// ---------- 1. camera reads every kind of label the app prints or meets ----------
for (const [i, label] of LABELS.entries()) {
  const file = await video(label, i);
  const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-video-capture=${file}`] });
  const ctx = await browser.newContext({ ...devices["iPhone 14"], permissions: ["camera"] });
  const p = await ctx.newPage();
  await p.goto(site.base + "/");
  const t0 = Date.now();
  await p.getByRole("button", { name: "Scan with camera" }).click();
  const ok = await waitScan(p, label.text);
  check(`camera reads ${label.name} "${label.text}"`, ok, ok ? `${Date.now() - t0} ms from tapping the camera button` : `read instead: ${JSON.stringify(await scans(p))}`);
  if (i === 0 && ok) {
    await p.waitForTimeout(5000); // the label stays in view: it must not fire again and again
    check("a label held in front of the camera is reported once, not repeatedly", (await scans(p)).length === 1, `${(await scans(p)).length} read in 5 s`);
    check("camera button now offers to turn the camera off", await p.getByRole("button", { name: "Turn camera off" }).isVisible());
    check("no light button when the camera has no light (fake camera)", (await p.getByRole("button", { name: /Turn the light/ }).count()) === 0);
    // remembered per device: after a reload the camera comes back on by itself
    await p.reload(); await p.evaluate(() => { window.__scans.length = 0; });
    const auto = await waitScan(p, label.text);
    check("camera choice is remembered: on again after a reload without tapping", auto, `stored value: ${await p.evaluate(() => localStorage.getItem("rs.scanner.camera"))}`);
    await p.getByRole("button", { name: "Turn camera off" }).click();
    await p.reload(); await p.waitForTimeout(1500);
    check("turned off is remembered too: stays off after a reload", (await p.getByRole("button", { name: "Scan with camera" }).isVisible()) && (await scans(p)).length === 0);
  }
  await browser.close();
}

// ---------- 2. a format the app doesn't use is ignored (formats are restricted for speed) ----------
{
  const file = await video({ bcid: "code39", text: "NOTOURS1", opts: { scale: 3, height: 12 }, width: 760 }, 99);
  const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-video-capture=${file}`] });
  const p = await (await browser.newContext({ ...devices["iPhone 14"], permissions: ["camera"] })).newPage();
  await p.goto(site.base + "/");
  await p.getByRole("button", { name: "Scan with camera" }).click();
  await p.waitForTimeout(4000);
  check("a Code 39 barcode (not one of the five allowed formats) is not read", (await scans(p)).length === 0, JSON.stringify(await scans(p)));
  await browser.close();
}

// ---------- 3. typing, handheld scanner, keyboard, sound, blocked camera ----------
{
  const browser = await chromium.launch();
  // phone: touch screen
  const phone = await (await browser.newContext({ ...devices["iPhone 14"] })).newPage();
  await phone.goto(site.base + "/");
  const box = phone.locator("[data-scanner-input]");
  check("touch device: the scan box is focused and ready for a handheld scanner", await box.evaluate((el) => document.activeElement === el));
  check("touch device: the on-screen keyboard is held down (inputMode none)", (await box.getAttribute("inputmode")) === "none");
  await phone.keyboard.type("itm-000042"); await phone.keyboard.press("Enter"); // a Bluetooth scanner types and presses Enter
  check("handheld scanner typing into the focused box is read", (await scans(phone)).includes("itm-000042"));
  check("the box is cleared for the next scan", (await box.inputValue()) === "");
  await phone.getByRole("button", { name: "Type the code with the keyboard" }).tap();
  check("keyboard button switches the box to typing (inputMode text) and keeps it focused", (await box.getAttribute("inputmode")) === "text" && (await box.evaluate((el) => document.activeElement === el)));
  await phone.getByRole("button", { name: "Hide the keyboard" }).tap();
  check("keyboard button switches back", (await box.getAttribute("inputmode")) === "none");
  // she taps something else, so nothing is focused: the scanner still gets through
  await phone.locator("#elsewhere").tap(); await phone.evaluate(() => document.activeElement?.blur?.());
  await phone.keyboard.type("LOC:B-02-01", { delay: 5 }); await phone.keyboard.press("Enter");
  check("handheld scanner is still read when nothing on the page is focused", (await scans(phone)).includes("LOC:B-02-01"), JSON.stringify(await scans(phone)));
  await phone.keyboard.type("LOC:B-02-01", { delay: 5 }); await phone.keyboard.press("Enter");
  check("the same code twice in a row within 2 seconds counts once", (await scans(phone)).filter((s) => s === "LOC:B-02-01").length === 1);
  // sound: unlocked by her first tap; distinct success and error tones both start
  const tones = await phone.evaluate(() => [window.__tone("success"), window.__tone("error")]);
  check("sound is unlocked after the first tap and both tones start", tones[0] === true && tones[1] === true, "this shows the audio graph runs; whether a speaker is audible needs a real device");
  await phone.close();

  // before any tap, sound is not available yet and nothing breaks
  const fresh = await (await browser.newContext({ ...devices["iPhone 14"] })).newPage();
  await fresh.goto(site.base + "/");
  check("before the first tap, asking for a tone is harmless", (await fresh.evaluate(() => window.__tone("error"))) === false);
  await fresh.close();

  // desktop: a normal text box
  const desk = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
  await desk.goto(site.base + "/");
  check("desktop: the box is a normal text box", (await desk.locator("[data-scanner-input]").getAttribute("inputmode")) === "text" && (await desk.getByRole("button", { name: "Type the code with the keyboard" }).count()) === 0);
  await desk.close();

  // camera blocked: clear recovery steps, and typing still works.
  // Headless Chromium can't produce a real "permission refused", so the page's camera request is made to fail with the
  // same error a browser raises when the person taps Don't Allow (NotAllowedError). This checks our instructions, not the browser.
  const deny = () => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError")); };
  const blockedCtx = await browser.newContext({ ...devices["iPhone 14"] });
  await blockedCtx.addInitScript(deny);
  const blocked = await blockedCtx.newPage();
  await blocked.goto(site.base + "/");
  await blocked.getByRole("button", { name: "Scan with camera" }).click();
  const help = await blocked.getByRole("alert").innerText({ timeout: 8000 }).catch(() => "");
  check("camera blocked: iPhone Safari recovery steps are shown", /turned off for this site/.test(help) && /Website Settings/.test(help) && /Settings app/.test(help), help.replace(/\s+/g, " ").slice(0, 160));
  check("camera blocked: it says a scanner or typing still works", /handheld scanner or type the number/.test(help));
  await blocked.locator("[data-scanner-input]").focus(); await blocked.keyboard.type("ITM-000777"); await blocked.keyboard.press("Enter");
  check("camera blocked: typing a code still scans", (await scans(blocked)).includes("ITM-000777"));
  await blocked.close();

  // the installed home-screen app gets its own instructions
  const installedCtx = await browser.newContext({ ...devices["iPhone 14"] });
  await installedCtx.addInitScript(deny);
  await installedCtx.addInitScript(() => { Object.defineProperty(navigator, "standalone", { get: () => true }); });
  const installed = await installedCtx.newPage();
  await installed.goto(site.base + "/");
  await installed.getByRole("button", { name: "Scan with camera" }).click();
  const help2 = await installed.getByRole("alert").innerText({ timeout: 8000 }).catch(() => "");
  check("camera blocked in the home screen app: app-specific steps are shown", /turned off for this app/.test(help2) && /Close this app completely/.test(help2), help2.replace(/\s+/g, " ").slice(0, 120));
  check("the technical error name is shown for support", /NotAllowedError/.test(help2));

  // no camera at all (a desktop without one): says so, still usable
  const none = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
  await none.goto(site.base + "/");
  await none.getByRole("button", { name: "Scan with camera" }).click();
  const help3 = await none.getByRole("alert").innerText({ timeout: 8000 }).catch(() => "");
  check("no camera on the device: says so plainly", /No camera was found/.test(help3), help3.replace(/\s+/g, " ").slice(0, 100));
  await browser.close();
}

await site.close();
await fs.rm(tmp, { recursive: true, force: true });
done();
