// The waiting-work queue, upload client, status chip, HEIC handling, update banner and service worker in headless Chromium.
//
//   node e2e/mobile-queue.mjs
//
// It bundles the app's real client code and serves it from a small local server (see mobile-harness.mjs), with a real
// browser profile on disk so "close the app and open it again" is a real browser restart with real IndexedDB.
// The server side of an upload (the three server actions) is a stand-in here: the real server path, including the
// database guarantee that a retried upload can't create a second photo, is tested in tests/photos.test.ts and tests/uploads.test.ts.
//
// What it does NOT prove: Safari on an iPhone or iPad (storage rules, HEIC decoding, background behaviour), a real
// Supabase bucket, or real poor reception. Those are in docs/14-mobile-test-plan.md.
import { chromium, devices } from "playwright";
import { execFileSync } from "child_process";
import { createHash, randomUUID } from "crypto";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { ROOT, bundle, page as html, parseMultipart, reporter, serve } from "./mobile-harness.mjs";

const { check, done } = reporter("mobile-queue");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rs-queue-"));
const profile = path.join(tmp, "profile");

// ---------- test files ----------
const jpg = (name, size, extra = []) => { const out = path.join(tmp, name); execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}`, ...extra, "-frames:v", "1", "-q:v", "1", out]); return out; };
const small = [jpg("a.jpg", "640x480"), jpg("b.jpg", "800x600"), jpg("c.jpg", "1024x768")];
const big = jpg("big-phone-photo.jpg", "4032x3024", ["-vf", "noise=alls=60:allf=t"]);   // a full-size phone photo, well over the 3 MB direct-upload line
const garbageHeic = path.join(tmp, "IMG_0001.HEIC"); await fs.writeFile(garbageHeic, Buffer.from(Array.from({ length: 40_000 }, (_, i) => (i * 13) % 256)));
const tooBig = path.join(tmp, "huge.jpg"); await fs.writeFile(tooBig, Buffer.alloc(26 * 1024 * 1024, 1));
const bigBytes = await fs.readFile(big);

// ---------- the stand-in server ----------
const mode = { down: false, signedOut: false, reject: null, dropAnswerOnce: false, putFailTimes: 0, supabase: false };
const log = { photoAttempts: [], photos: new Map(), puts: new Map(), putCalls: 0, tickets: 0, actions: [], supa: [], probes: 0 };
let swVersion = 1;
const queuePage = html("Queue harness", await bundle("mobile-harness-queue.tsx"));
const swSource = await fs.readFile(path.join(ROOT, "public/sw.js"), "utf8");
const tinyJpeg = await fs.readFile(small[0]);
const json = (res, obj, status = 200) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };

const site = await serve(async (req, res, url, body) => {
  const p = url.pathname;
  if (p === "/" && req.method === "GET") { res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }); res.end(queuePage); return true; }
  if (p === "/sw.js") { res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }); res.end(`${swSource}\n// build ${swVersion}\n`); return true; }
  if (p === "/_next/static/app.js") { res.writeHead(200, { "content-type": "text/javascript" }); res.end("window.__static = 1;"); return true; }
  if (p === "/api/private") { json(res, { secret: "cost data" }); return true; }
  if (p === "/private-page") { res.writeHead(200, { "content-type": "text/html" }); res.end("<h1>Private page</h1>"); return true; }
  if (p === "/login") { res.writeHead(200, { "content-type": "text/html" }); res.end("<h1>Sign in</h1>"); return true; }
  if (p === "/harness/ok.jpg") { res.writeHead(200, { "content-type": "image/jpeg" }); res.end(tinyJpeg); return true; }
  if (p.endsWith(".heic")) { res.writeHead(200, { "content-type": "image/heic" }); res.end(Buffer.from("not something Chromium can draw")); return true; }

  if (mode.down && req.method !== "GET" && p === "/harness/photo") log.photoAttempts.push({ idem: parseMultipart(req.headers["content-type"], body).fields.idem, landed: false });
  if (mode.down && (p.startsWith("/harness/") || p === "/api/upload" || p.startsWith("/storage/"))) { req.socket.destroy(); return true; } // the connection just dies

  if (p === "/api/upload" && req.method === "GET") { // "am I signed in?": the app's request gate redirects signed-out requests to /login
    log.probes++;
    if (mode.signedOut) { res.writeHead(307, { location: "/login" }); res.end(); } else json(res, { ok: true });
    return true;
  }
  if (p === "/harness/ticket") {
    log.tickets++;
    const id = randomUUID();
    if (mode.supabase) json(res, { ok: true, mode: "supabase", ticket: id, url: `${site.base}/storage/v1/object/upload/sign/private/uploads/tmp/${id}?token=tok-${id}`, supabaseUrl: site.base, publishableKey: "sb_publishable_test_key", bucket: "private", path: `uploads/tmp/${id}`, token: `tok-${id}`, contentType: JSON.parse(body.toString()).mime || "application/octet-stream" });
    else json(res, { ok: true, mode: "local", ticket: id, url: `/harness/put?id=${id}`, headers: { "content-type": JSON.parse(body.toString()).mime || "application/octet-stream" } });
    return true;
  }
  if (p === "/harness/put" && req.method === "PUT") {
    log.putCalls++;
    if (mode.putFailTimes > 0) { mode.putFailTimes--; res.writeHead(503); res.end("try later"); return true; } // (a reset connection would be retried by the browser itself)
    log.puts.set(url.searchParams.get("id"), body); json(res, { ok: true }); return true;
  }
  if (p.startsWith("/storage/v1/object/upload/sign/") && req.method === "PUT") {
    const parts = parseMultipart(req.headers["content-type"], body);
    log.supa.push({ method: req.method, path: p, token: url.searchParams.get("token"), headers: req.headers, fields: parts.fields, file: Object.values(parts.files)[0] ?? null, fileField: Object.keys(parts.files)[0] });
    log.puts.set(p.split("/").pop(), Object.values(parts.files)[0]?.data ?? body);
    json(res, { Key: p.replace("/storage/v1/object/upload/sign/", "") }); return true;
  }
  if (p === "/harness/photo") {
    const { fields, files } = parseMultipart(req.headers["content-type"], body);
    const original = fields["__ticket:file"] ? log.puts.get(fields["__ticket:file"]) : files.file?.data;
    const attempt = { idem: fields.idem, landed: false };
    log.photoAttempts.push(attempt);
    if (mode.reject) { json(res, { ok: false, retry: false, error: mode.reject }); return true; }
    if (!original) { json(res, { ok: false, retry: true, error: "upload not found" }); return true; }
    if (!log.photos.has(fields.idem)) log.photos.set(fields.idem, { fields, original, name: files.file?.filename ?? null, preview: files.preview?.data ?? null, display: files.display?.data ?? null, viaTicket: !!fields["__ticket:file"] });
    attempt.landed = true;
    // saved, but the answer never reaches the phone: a gateway error page comes back instead
    if (mode.dropAnswerOnce) { mode.dropAnswerOnce = false; res.writeHead(502, { "content-type": "text/html" }); res.end("<html>Bad gateway</html>"); return true; }
    json(res, { ok: true, data: { id: fields.idem, needsDisplayCopy: false } }); return true;
  }
  if (p === "/harness/action") { log.actions.push({ kind: url.searchParams.get("kind"), ...JSON.parse(body.toString()) }); json(res, { ok: true, message: "done" }); return true; }
  return false;
});

// ---------- browser ----------
const launch = () => chromium.launchPersistentContext(profile, { ...devices["iPhone 14"], acceptDownloads: true });
let ctx = await launch();
let page = ctx.pages()[0] ?? (await ctx.newPage());
const hook = (p) => { p.on("dialog", (d) => d.accept()); };
hook(page);
const counts = () => page.getByTestId("counts").innerText();
const until = (re, ms = 20000) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector('[data-testid="counts"]')?.textContent ?? ""), re.source, { timeout: ms }).then(() => true, () => false);
const pick = async (files) => {
  const before = await page.getByTestId("msg").innerText();
  await page.getByTestId("file").setInputFiles(files);
  await page.waitForFunction((b) => { const t = document.querySelector('[data-testid="msg"]')?.textContent ?? ""; return t !== b && /kept/.test(t); }, before);
};
/** wait until the stand-in server holds this many photos */
const stored = async (n, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (log.photos.size >= n) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
// "Try again now". The queue may already have retried by itself and emptied the list; that is fine, the caller checks the outcome.
const tryNow = async () => { try { await page.getByTestId("pending-chip").click({ timeout: 4000 }); await page.getByTestId("pending-try-now").click({ timeout: 4000 }); } catch { /* nothing left to retry */ } };
const closeList = async () => { if (await page.getByRole("button", { name: "Close" }).count()) await page.getByRole("button", { name: "Close" }).click(); };
const chipText = () => page.getByTestId("pending-chip").innerText();

await page.goto(site.base + "/");
await until(/waiting=0/);
check("this browser keeps waiting work on disk (IndexedDB)", await page.evaluate(() => window.__durable()));
check("nothing waiting: the chip is not shown", (await page.getByTestId("pending-chip").count()) === 0);

// ---------- A. a full-size photo goes straight to storage with progress, byte for byte ----------
{
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 40, downloadThroughput: 4_000_000, uploadThroughput: 1_500_000 }); // a slow connection
  let sawPct = null;
  const watch = page.waitForFunction(() => { const t = document.querySelector('[data-testid="pending-chip"]')?.textContent ?? ""; const m = /(\d+)%/.exec(t); return m && Number(m[1]) > 0 && Number(m[1]) < 100 ? m[1] : false; }, null, { timeout: 60000 }).then(async (h) => { sawPct = await h.jsonValue(); }, () => {});
  const t0 = Date.now();
  await pick(big);
  await watch;
  const drained = await until(/waiting=0 failed=0/, 120000);
  const stored = [...log.photos.values()].at(-1);
  check(`large photo (${(bigBytes.length / 1048576).toFixed(1)} MB) uploads over a slow connection`, drained && !!stored, `${((Date.now() - t0) / 1000).toFixed(1)} s`);
  check("it went straight to storage (not through the 4.5 MB request limit)", stored?.viaTicket === true && log.putCalls === 1);
  check("the stored original is byte for byte the file from the camera", !!stored && sha(stored.original) === sha(bigBytes));
  check("a small JPEG copy for AI reading was made in the browser and sent alongside", !!stored?.preview && stored.preview[0] === 0xff && stored.preview[1] === 0xd8 && stored.preview.length < bigBytes.length / 4, `${stored?.preview?.length} bytes`);
  check("an ordinary JPEG gets no display copy", stored?.display === null);
  check("the chip showed upload progress as a percentage while it uploaded", sawPct !== null, `saw ${sawPct}%`);
  // progress events from the upload client itself
  await page.evaluate(() => { window.__progress.length = 0; });
  await page.evaluate(() => window.__direct(4 * 1024 * 1024));
  const prog = await page.evaluate(() => window.__progress);
  const rising = prog.every((p, i) => i === 0 || p.loaded >= prog[i - 1].loaded);
  check("upload progress events arrive, only go up, and finish at 100%", prog.length >= 3 && rising && prog.at(-1).loaded === prog.at(-1).total, `${prog.length} events`);
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

  // B. the connection drops mid-upload twice: the whole file is sent again and the third try lands
  mode.putFailTimes = 2; const before = log.putCalls;
  await page.evaluate(() => { window.__progress.length = 0; });
  const ticket = await page.evaluate(() => window.__direct(3_500_000)).catch((e) => String(e));
  const attempts = await page.evaluate(() => Math.max(...window.__progress.map((p) => p.attempt)));
  check("a dropped upload is retried as a whole file and succeeds on the third try", typeof ticket === "string" && log.puts.has(ticket) && log.puts.get(ticket).length === 3_500_000 && log.putCalls - before === 3, `attempt ${attempts}`);
}

// ---------- C. server unreachable: photos are kept, survive a reload and a full restart, then upload once each ----------
{
  mode.down = true;
  const had = log.photos.size;
  await pick(small);
  await until(/waiting=3/);
  await page.waitForTimeout(1500);
  check("with the server unreachable, 3 photos are kept and the chip says so", /3 photos waiting to upload/.test(await chipText()), (await chipText()).replace(/\s+/g, " "));
  await page.reload(); await until(/waiting=3/);
  check("after reloading the page they are still there", /waiting=3/.test(await counts()));
  await ctx.close();                               // quit the browser completely
  ctx = await launch(); page = ctx.pages()[0] ?? (await ctx.newPage()); hook(page);
  await page.goto(site.base + "/");
  check("after quitting and reopening the browser they are still there", await until(/waiting=3/), await counts());
  await page.getByTestId("pending-chip").click();
  const labels = await page.getByTestId("pending-item").allInnerTexts();
  check("the list names each one and says it is saved on this device", labels.length === 3 && labels.every((l) => /Front for ITM-000123/.test(l)) && /saved on this device/i.test(await page.getByRole("dialog").innerText()));
  const sentWhileDown = log.photoAttempts.filter((a) => !a.landed).length;
  mode.down = false;
  await page.getByTestId("pending-try-now").click();
  const ok = await until(/waiting=0 failed=0/, 30000);
  const fresh = [...log.photos.entries()].slice(had);
  check("when the server is back, \"Try again now\" uploads all three", ok && fresh.length === 3);
  check("no upload was attempted while the server couldn't be reached (it asks \"am I connected and signed in?\" first)", sentWhileDown === 0);
  check("each was stored exactly once, each under its own key", new Set(fresh.map(([k]) => k)).size === 3 && fresh.every(([k]) => typeof k === "string" && k.length >= 16), `${log.photoAttempts.filter((a) => fresh.some(([k]) => k === a.idem)).length} attempts for 3 photos`);
  const originals = await Promise.all(small.map((f) => fs.readFile(f)));
  check("their bytes are unchanged", originals.every((o) => fresh.some(([, v]) => sha(v.original) === sha(o))));
  check("the chip goes away when nothing is waiting", (await page.getByTestId("pending-chip").count()) === 0);
}

// ---------- D. the photo is saved but the answer is lost: the retry carries the same key ----------
{
  const had = log.photos.size, attemptsBefore = log.photoAttempts.length;
  mode.dropAnswerOnce = true;
  await pick(small[0]);
  const t0 = Date.now();
  const ok = await until(/waiting=0 failed=0/, 20000); // no tap: the queue retries by itself after its first pause (about 3 seconds)
  const mine = log.photoAttempts.slice(attemptsBefore);
  check("lost answer: the photo is sent again by itself with the SAME key, so the server can refuse the duplicate", ok && mine.length === 2 && mine[0].idem === mine[1].idem && log.photos.size === had + 1, `${mine.length} attempts, ${log.photos.size - had} stored, retried after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

// ---------- E. the phone itself reports no connection, then gets it back ----------
{
  const had = log.photos.size, attemptsBefore = log.photoAttempts.length;
  await ctx.setOffline(true);
  await pick(small[1]);
  await until(/paused=offline/);
  check("offline: the photo waits, nothing is sent, and the chip says there is no connection", /waiting=1/.test(await counts()) && /no connection/.test(await chipText()) && log.photoAttempts.length === attemptsBefore);
  await ctx.setOffline(false);
  const ok = await until(/waiting=0 failed=0 paused=no/, 20000);
  check("back online: it uploads by itself, without a tap", ok && log.photos.size === had + 1);
}

// ---------- F. the server says no: it stays, with the reason, and the original can be saved back to the phone ----------
{
  mode.reject = "ITM-000123 isn't in the system, so this photo has nowhere to go.";
  await pick(small[2]);
  await until(/failed=1/);
  check("refused: it is not dropped and the chip asks for a look", /1 item needs a look/.test(await chipText()), (await chipText()).replace(/\s+/g, " "));
  await page.reload(); await until(/failed=1/);
  await page.getByTestId("pending-chip").click();
  const text = await page.getByTestId("pending-item").innerText();
  check("the list shows the reason and that the original is still safe", /Couldn.t be finished/.test(text) && /isn't in the system/.test(text) && /original photo is still safe on this device/.test(text));
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Save to my phone" }).click()]);
  const saved = await fs.readFile(await download.path());
  check("\"Save to my phone\" hands back the untouched original", sha(saved) === sha(await fs.readFile(small[2])) && download.suggestedFilename() === "c.jpg", download.suggestedFilename());
  await page.waitForTimeout(3500);
  check("a refused photo is not retried by itself and is still in the list", /failed=1/.test(await counts()));
  mode.reject = null;
  await page.getByRole("button", { name: "Remove" }).click();          // the confirmation is accepted by the test
  check("it leaves the list only when she removes it", await until(/waiting=0 failed=0/));
}

// ---------- G. signed out: nothing is sent, nothing is lost, it finishes after signing in ----------
{
  const attemptsBefore = log.photoAttempts.length, had = log.photos.size;
  mode.signedOut = true;
  await pick(small[0]);
  await until(/paused=signed_out/);
  check("signed out: the photo waits and nothing is sent", /waiting=1/.test(await counts()) && log.photoAttempts.length === attemptsBefore && /sign in to finish/.test(await chipText()));
  check("the page was not bounced to the sign-in screen", new URL(page.url()).pathname === "/");
  await page.getByTestId("pending-chip").click();
  check("the list offers a Sign in button", await page.getByRole("link", { name: "Sign in" }).isVisible());
  mode.signedOut = false;
  await page.getByTestId("pending-try-now").click();
  check("after signing in it uploads", (await until(/waiting=0 failed=0/)) && log.photos.size === had + 1);
  await closeList();
}

// ---------- H. HEIC ----------
{
  let had = log.photos.size;
  await pick(garbageHeic); // Chromium cannot decode HEIC, like every non-Apple browser
  await stored(had + 1); await until(/waiting=0 failed=0/);
  let p = [...log.photos.values()].at(-1);
  check("a HEIC this browser can't read is still uploaded untouched", log.photos.size === had + 1 && sha(p.original) === sha(await fs.readFile(garbageHeic)) && p.name === "IMG_0001.HEIC");
  check("no display copy is invented for it (the server will mark it as needing one)", p.display === null && p.preview === null);
  // A file the browser CAN decode, labelled as HEIC, exercises the display-copy path the way Safari would for a real HEIC.
  had = log.photos.size;
  await page.getByTestId("file").setInputFiles({ name: "IMG_0002.HEIC", mimeType: "image/heic", buffer: await fs.readFile(small[2]) });
  await stored(had + 1); await until(/waiting=0 failed=0/);
  p = [...log.photos.values()].at(-1);
  check("when the browser can decode a HEIC-labelled photo, a JPEG display copy is sent beside it", log.photos.size === had + 1 && !!p.display && p.display[0] === 0xff && p.display[1] === 0xd8, `${p.display?.length ?? 0} bytes (decoding real HEIC needs Safari)`);
  check("and the original is still sent unchanged, as its own file", sha(p.original) === sha(await fs.readFile(small[2])) && sha(p.display ?? Buffer.alloc(0)) !== sha(p.original));
  const tiles = await page.getByTestId("photo-no-preview").allInnerTexts();
  check("a photo that can't be drawn shows a calm tile instead of a broken image", tiles.length === 1 && /Preview not available on this device, original is saved/.test(tiles[0]));
  check("a photo with a display copy shows the display copy", (await page.locator('img[alt="Back of test item"]').getAttribute("src")) === "/harness/ok.jpg");
}

// ---------- I. 25 MB limit ----------
{
  const puts = log.putCalls;
  await pick(tooBig);
  await until(/failed=1/);
  await page.getByTestId("pending-chip").click();
  const text = await page.getByTestId("pending-item").innerText();
  check("a 26 MB file is refused with the 25 MB message and nothing is sent", /larger than 25 MB/.test(text) && log.putCalls === puts);
  await page.getByRole("button", { name: "Remove" }).click(); await until(/failed=0/);
}

// ---------- J. a scan step waits like a photo does ----------
{
  mode.down = true;
  await page.evaluate(() => window.__enqueueScan());
  await until(/waiting=1/); await page.waitForTimeout(800);
  check("a scan step that couldn't be sent is kept and counted", /1 scan waiting to send/.test(await chipText()), (await chipText()).replace(/\s+/g, " "));
  mode.down = false;
  await tryNow(); await until(/waiting=0/);
  const a = log.actions.at(-1);
  check("it is sent once the server is back, with its key", a?.kind === "assign_bin" && a.itemCode === "ITM-000007" && a.binCode === "A-01-02" && typeof a.idempotencyKey === "string" && a.idempotencyKey.length >= 16);
  await closeList();
}

// ---------- K. the Supabase path: the SDK builds the request, our transport carries it ----------
{
  mode.supabase = true;
  await page.evaluate(() => { window.__progress.length = 0; });
  const ticket = await page.evaluate(() => window.__direct(4 * 1024 * 1024)).catch((e) => String(e));
  const r = log.supa.at(-1);
  check("signed upload: PUT to /storage/v1/object/upload/sign/<bucket>/<path> with the token", r?.method === "PUT" && r.path === `/storage/v1/object/upload/sign/private/uploads/tmp/${ticket}` && r.token === `tok-${ticket}`);
  check("signed upload: the SDK's headers (publishable key, x-upsert) arrive intact", r?.headers.apikey === "sb_publishable_test_key" && r.headers.authorization === "Bearer sb_publishable_test_key" && r.headers["x-upsert"] === "true", `x-upsert=${r?.headers["x-upsert"]}`);
  check("signed upload: the SDK's multipart body arrives intact (cacheControl + the file bytes)", /^multipart\/form-data/.test(r?.headers["content-type"] ?? "") && r.fields.cacheControl === "3600" && r.file?.data.length === 4 * 1024 * 1024 && r.file.data.every((b) => b === 9), `file field "${r?.fileField}", ${r?.file?.data.length} bytes`);
  check("signed upload: progress is still reported", (await page.evaluate(() => window.__progress.length)) >= 1);
  mode.supabase = false;
}

// ---------- L. the device is full ----------
{
  await page.evaluate(() => { window.__realPut = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function () { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); }; });
  await pick(small[0]);
  const msg = await page.getByTestId("msg").innerText();
  check("device full: she is told plainly and the photo is not reported as kept", /^not kept: This device is out of space for photos that are waiting to upload/.test(msg), msg.slice(0, 90));
  check("device full: the chip carries the same warning", /out of space/.test(await chipText()));
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.__realPut; });
}

// ---------- M. service worker: caches only static files, offline page, update without losing waiting work ----------
{
  await page.reload();
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload(); // now controlled by the worker
  check("the service worker controls the page", await page.evaluate(() => !!navigator.serviceWorker.controller));
  check("first install shows no update banner", (await page.getByTestId("update-ready").count()) === 0);
  await page.evaluate(async () => { await fetch("/_next/static/app.js"); await fetch("/api/private"); await fetch("/private-page"); await fetch("/harness/ok.jpg"); });
  await page.goto(site.base + "/private-page"); await page.goto(site.base + "/");
  const cached = await page.evaluate(async () => { const out = []; for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) out.push(new URL(r.url).pathname); return out; });
  check("its cache holds only static build files: no pages, no API answers, no photos", cached.length === 1 && cached[0] === "/_next/static/app.js", JSON.stringify(cached));

  // work is waiting when a new version arrives
  mode.down = true;
  await pick(small[1]); await until(/waiting=1/);
  swVersion = 2;
  await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); });
  const banner = page.getByTestId("update-ready");
  await banner.waitFor({ timeout: 15000 }).catch(() => {});
  check("a new version shows \"A new version is ready, tap to refresh\" and does not reload by itself", (await banner.count()) === 1 && /A new version is ready, tap to refresh/.test(await banner.innerText()));
  const marker = await page.evaluate(() => (window.__stay = Math.random()));
  await page.waitForTimeout(1500);
  check("the page stays as it is until she taps", (await page.evaluate(() => window.__stay)) === marker);
  await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => {}), banner.click()]);
  await until(/waiting=1/);
  check("after tapping, the app refreshes onto the new version", (await page.evaluate(() => window.__stay)) === undefined && (await page.getByTestId("update-ready").count()) === 0);
  check("the photo that was waiting is still waiting after the update", /waiting=1/.test(await counts()));
  mode.down = false;
  await tryNow(); check("and it uploads afterwards", await until(/waiting=0 failed=0/));

  await ctx.setOffline(true);
  await page.goto(site.base + "/private-page").catch(() => {});
  const offline = await page.locator("body").innerText();
  check("with no connection, opening a page shows the offline page, not a cached copy", /You're offline\./.test(offline) && /still saved on this device/.test(offline) && !/Private page/.test(offline));
  await ctx.setOffline(false);
}

await ctx.close();
await site.close();
await fs.rm(tmp, { recursive: true, force: true });
done();
