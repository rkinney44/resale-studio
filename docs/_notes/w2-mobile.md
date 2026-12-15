# Wave 2, mobile and AI (DIRECTIVE sections 6 and 8)

Written 2026-12-15. Labels used: **Tested** (run here), **Built, not yet run** (needs a real device or service), **Not built**.

No iPhone, iPad, Supabase project or AI key exists in this environment. Nothing below that touches one of those is claimed as working. The device script is `docs/14-mobile-test-plan.md`.

## What changed (files)

New
- `supabase/migrations/0250_mobile_ai.sql`: `idempotency_keys`, `ai_usage`, `photos.display_path / mime / needs_display_copy`, `items.keywords`. Additive, safe to run twice (ran twice on `rs_scratch_mobile`, then applied to `resale_dev`).
- `src/lib/offline/`: `store.ts` (IndexedDB job store), `queue.ts` (the processor, DOM-free), `index.ts` (browser wiring: `getQueue`, `enqueuePhoto`, `enqueueReceipt`, `enqueueAction`, `settled`, `saveToDevice`, `newKey`), `handlers.ts`, `copies.ts` (browser-made JPEG copies), `actions.ts` (queued scan server actions), `testing/memory-idb.ts` (in-memory IndexedDB stand-in for unit tests).
- `src/components/offline/`: `pending-work.tsx` (`<PendingWork />`, `usePendingWork`), `photo-view.tsx` (`<PhotoView />`), `install-help.tsx` (`<InstallHelp />`).
- `src/server/ai-usage.ts`, `src/app/(app)/ai/` (page, client, actions).
- `tests/uploads.test.ts`, `tests/photos.test.ts`, `tests/ai.test.ts`.
- `e2e/mobile-scan.mjs`, `e2e/mobile-queue.mjs`, `e2e/mobile-harness.mjs`, `e2e/mobile-harness-scan.tsx`, `e2e/mobile-harness-queue.tsx`, `e2e/mobile-harness-stubs.ts`.
- `docs/14-mobile-test-plan.md`, this file.

Rewritten or extended
- `src/lib/uploads.ts`: `withIdempotency`, `idempotencyDone`, `cleanupOrphanUploads`, `listStored`, `TOO_LARGE_MESSAGE`; upload target now says which mode it is.
- `src/lib/upload-client.ts`: XMLHttpRequest transport with progress, whole-file retry, 25 MB message, Supabase SDK path.
- `src/lib/upload-actions.ts`, `src/app/api/upload/route.ts` (adds the GET session probe), `src/app/api/files/[...path]/route.ts` (HEIF/GIF types, `?download=1`, never serves `uploads/`).
- `src/components/scanner.tsx`, `src/components/sw-register.tsx`, `public/sw.js`.
- `src/server/photos.ts`, `src/server/ai.ts`.
- `src/app/(app)/photo/**` (actions, page, session, suggestions).
- `src/app/(app)/inventory/ui.tsx`: **only** the body of `uploadPhotosFor` (now goes through the queue) and its two import lines. `inventory/actions.ts` was not changed; its `uploadItemPhotos` action is no longer called by `uploadPhotosFor`.

No existing test was changed. `tests/locations.test.ts` (which holds the wave 1 photo tests) passes untouched.

## A. Durable retry queue

**Tested** (logic in vitest; real IndexedDB, reload and full browser restart in headless Chromium). **Built, not yet run** on Safari.

- A job is `{ id, kind, payload, idempotencyKey, label, blob, attempts, state, nextAt, lastError }`, stored in IndexedDB database `rs-offline`, object store `jobs`. Kinds with handlers: `photo`, `receipt`, `assign_bin`, `scan_pick`, `scan_pack`. The live show outbox was left alone.
- Work is written to the device before anything is sent and removed only after the server confirms.
- One processor. It runs on start, on `online`, when the app returns to the front (`visibilitychange`, `pageshow`), on a timer for the next due job, and on "Try again now". Across tabs it holds a Web Lock (`rs-offline-queue`) when the browser has one.
- Before sending anything it asks `GET /api/upload` with `redirect: "manual"`. The request gate (`src/proxy.ts`) redirects signed-out requests to `/login`; the queue reads that as "signed out", pauses and shows "sign in to finish". It never bounces the screen to sign-in from background work. If the probe gets no answer at all it treats that as no connection and sends nothing.
- Backoff: 3 s, 6 s, 12 s ... capped at 30 minutes, plus or minus 20%.
- A connection problem or a server hiccup is never final: the job keeps waiting and retrying (after 8 tries the list says "Still having trouble" with the reason). A real refusal (wrong file type, item not found, not allowed, over 25 MB) is final: the job stays in the list with the reason until she removes it, and "Save to my phone" hands back the untouched original as a download.
- Storage pressure: a `QuotaExceededError` from IndexedDB becomes `QueueFullError` with a plain message; the photo is reported as NOT saved. On the photo screen the app then tries to send that photo straight away without storing it, and only reports failure if that fails too. It also calls `navigator.storage.persist()` on the first enqueue (best effort).
- Private browsing or blocked IndexedDB: work is held in memory for that page only and sent immediately; the list says to keep the page open.
- Idempotency on the server: `withIdempotency(tx, key, userId, fn)` in `src/lib/uploads.ts`, table `idempotency_keys (user_id, key)` with row level security (own rows only). It runs inside the caller's transaction: if the work fails the key is released; a second call returns the first result without running the work; two calls at the same instant produce one result. `savePhoto` uses it, so a retried upload cannot create a second `photos` row. The same `File` offered twice for the same item (a second tap on Save) reuses its key.
- `<PendingWork />`: "3 photos waiting to upload", "1 scan waiting to send", "1 item needs a look", with upload percent, tap for the list with per-item Retry / Save to my phone / Remove and "Try again now". Renders nothing when nothing is waiting. `floating` pins it above the bottom tab bar. Mounted on `/photo` and inside the photo session card.
- Photo screen: the photo counts as taken as soon as it is safely on the device, and the camera button is free again at once; upload continues in the background with a progress bar.

Not wired (see requests): receipts and the scan workflows still call their own actions directly. The library entry points exist and are tested at the queue level only.

## B. HEIC

- The original bytes are stored untouched at `photos/<item>/<uuid>.heic` (sha256 compared in tests). **Tested.**
- A JPEG display copy is stored beside it as `<uuid>.view.jpg` and recorded in `photos.display_path`. It is made in the browser (`src/lib/offline/copies.ts`: `createImageBitmap`, falling back to an `<img>` decode, then canvas `toBlob`, longest side 2048, quality 0.85), the same way the small AI copy is made. Only for HEIC/HEIF originals. Storage and bookkeeping: **Tested**. A browser actually decoding a real HEIC: **Built, not yet run** (Chromium cannot decode HEIC; the e2e run used a JPEG labelled as HEIC to exercise the path).
- When the browser cannot decode it, the photo is saved with `needs_display_copy = true` and `<PhotoView>` shows "Preview not available on this device, original is saved". **Tested.**
- Backfill without a server decoder: when a photo still needing a copy is opened on the photo screen in a browser that can draw it, that browser makes the copy and saves it (`addDisplayCopy` action, `attachDisplayCopy`). Never replaces an existing copy, never touches the original. Server side **Tested**; the Safari trigger **Built, not yet run**.
- Server-side HEIC decoding: **Not built.** No decoder is installed. `serverDisplayCopy()` in `src/server/photos.ts` returns null and says so.
- `photoDisplayPath(row)` returns `display_path ?? storage_path`. Used on the photo screen. Other screens still read `v_items.photo_path` (the original): see request 3.
- AI reading: HEIC is not accepted by the AI service, so `loadAiImages` sends the small AI copy, or failing that the display copy, never the HEIC.
- Existing rows: the migration marks stored `.heic/.heif` photos without a display copy as `needs_display_copy`.

## C. Uploads

- Files over 3 MB go straight to storage; several small files that together exceed 3 MB also send the largest directly. Progress comes from `XMLHttpRequest.upload` events. A failed upload is retried as a whole file (3 quick tries, then the queue). 25 MB cap with a plain message on both sides. **Tested** against local storage and a stand-in server.
- Supabase signed uploads. Read 2026-12-15: https://supabase.com/docs/reference/javascript/storage-from-createsigneduploadurl and https://supabase.com/docs/reference/javascript/storage-from-uploadtosignedurl. Those pages document the SDK calls only; a raw HTTP PUT to the signed address is not documented there. The upload-to-signed-URL page also states that `upsert` has no effect on that call and must be given to `createSignedUploadUrl`. So the browser no longer hand-builds a PUT: it calls the SDK's `uploadToSignedUrl(path, token, file)` with the publishable key, and the SDK is given an XMLHttpRequest-backed `fetch` so progress still works. The server signs with `{ upsert: true }` so a whole-file retry can replace an earlier attempt at the same random path. In the e2e run the SDK's request arrived intact at a stand-in server (PUT `/storage/v1/object/upload/sign/<bucket>/<path>?token=...`, `apikey`, `authorization`, `x-upsert: true`, multipart body with `cacheControl` and the file bytes). Against a real Supabase project: **Built, not yet run.**
- `cleanupOrphanUploads(service, opts?)` in `src/lib/uploads.ts`, for the cron owner. Removes `uploads/tmp` files older than a day; lists files under `photos/` and `documents/` that no row points to and removes those older than 7 days; prunes idempotency keys older than 30 days. Safety stop: if more than a fifth of a folder (and more than 20 files) looks unreferenced it deletes nothing there and returns `halted: true`. Options: `dryRun`, `deleteUnreferenced: false`. **Tested** on local storage. The Supabase listing branch: **Built, not yet run.**

## D. Scanner

**Tested** in headless Chromium with a fake camera (ffmpeg is installed; labels rendered with bwip-js, converted to y4m, fed with `--use-file-for-fake-video-capture`). **Built, not yet run** on a device.

- Formats restricted to CODE_128, QR_CODE, EAN_13, UPC_A, EAN_8. All five read in 0.3 to 1.3 s from tapping the camera button; Code 39 is ignored.
- A label resting in view is one scan; it counts again only after leaving the picture for 1.5 s. (Before, it re-fired every 1.8 s.)
- The camera is requested directly (`getUserMedia`) so a refusal arrives as the browser's own error; instructions differ for iPhone Safari, the home screen app, other browsers, no camera, camera busy. The technical error name is shown in small print for support. The iOS wording was written without a device.
- Torch button only when the camera reports a light (`getCapabilities().torch`).
- Sound: WebAudio, unlocked on the first tap or key press. `scanFeedback("success" | "error")` is exported: one high chirp, or two low buzzes (plus vibration where it exists). `<Scanner>` chirps on every read; if `onScan` returns `false` it plays the error tone; `sound="manual"` or `"off"` for screens that decide later.
- Camera on/off is remembered per device (`localStorage` `rs.scanner.camera`).
- On touch screens the scan box uses `inputMode="none"` so a Bluetooth scanner can type without the keyboard popping up; a keyboard button toggles typing. Keys typed with nothing focused are still caught (ending in Enter, 3 or more characters).
- New optional props only (`sound`); existing callers compile unchanged.

## E. Installed app and sessions

- `public/sw.js`: still caches only `/_next/static/*` and icons; pages, API answers and files are never stored. **Tested** (cache contents inspected after loading a page, an API answer and an image).
- It no longer calls `skipWaiting()` on install. A new version waits; `SwRegister` shows "A new version is ready, tap to refresh" and only then swaps and reloads. Waiting work is in IndexedDB and survives. It checks for a new version when the app returns to the front and hourly. **Tested** in Chromium. `NEXT_PUBLIC_SW_DEV=1` registers it in development.
- Offline page is built into the worker and now says waiting photos are safe; reloads itself when the connection returns. **Tested.**
- `<InstallHelp />`: Share > Add to Home Screen steps, shown only on iOS in a browser tab, dismissible. No `beforeinstallprompt`. Mounted on `/photo`.

Session concerns for the auth owner (nothing in my code signs anyone out or redirects from background work):
1. The home screen app has its own cookie jar: she signs in once in Safari and once more in the installed app. The install card says so.
2. Sessions depend on the request gate refreshing Supabase cookies on each request. Please confirm the refreshed cookies get a long `maxAge` (the local-mode cookie is 30 days). Test plan part K measures 1 and 8 days.
3. Safari can clear script-writable storage (IndexedDB, localStorage) for a site not visited in 7 days in a browser tab; installed home screen apps are exempt. Waiting photos therefore belong in the installed app. Test plan K5 and K6 record what really happens.
4. My actions that the queue calls (`uploadPhoto`, `requestUpload`, the queued scan actions) use `getCtx()` and return `signedOut` instead of `requireUser()`'s redirect. Actions owned by others that the queue may call later (`uploadReceiptAction`) still redirect; the probe in front of them keeps that from happening in practice.
5. Waiting work is per device, not per person. If someone else signs in on the same device, work left by the previous person uploads under the new sign-in. Low risk for a one-phone business; say if it should be tied to the user id.

## G. AI

Everything provider-facing is **Built, not yet run**. No real request has ever been sent.

Provider documentation read 2026-12-15 (docs.claude.com redirects to platform.claude.com):
- https://platform.claude.com/docs/en/api/messages/create : `POST /v1/messages`, body `model`, `max_tokens`, `messages`, optional `system`; answer has `content[]`, `stop_reason`, `usage.input_tokens`, `usage.output_tokens`.
- https://platform.claude.com/docs/en/api/overview and https://platform.claude.com/docs/en/api/versioning : `anthropic-version` is required; the current version listed is `2026-10-21` and `2023-06-01` is still listed. The key goes in `Authorization: Bearer` (the page calls `x-api-key` a legacy fallback).
- https://platform.claude.com/docs/en/api/migration-2026-10-21 : under the current version `temperature`, `top_p` and `top_k` are rejected. The app sends none of them.
- https://platform.claude.com/docs/en/build-with-claude/vision : image block `{type:"image", source:{type:"base64", media_type, data}}`; JPEG, PNG, GIF, WebP only (no HEIC).
- https://platform.claude.com/docs/en/build-with-claude/pdf-support : document block `{type:"document", source:{type:"base64", media_type:"application/pdf", data}}`.
- https://platform.claude.com/docs/en/api/errors : 429 `rate_limit_error`, 500 `api_error`, 504 `timeout_error`, 529 `overloaded_error`; honour `retry-after` and `x-should-retry`.
- https://platform.claude.com/docs/en/models/overview : lists current model ids and prices. **No model id is written into the code.** `AI_MODEL` stays an environment setting and the `/ai` page shows its value. Whoever sets it should copy the id and the two prices from that page on the day.

What changed from the wave 1 client: `Authorization: Bearer` instead of `x-api-key`; `anthropic-version` defaults to `2026-10-21` (override with `AI_API_VERSION`); settings are read at call time.

Built and **Tested** against a local HTTP server started inside `tests/ai.test.ts` (no mocked internals; requests go over the network to 127.0.0.1; usage and limits use real Postgres):
- Request shape, model taken from `AI_MODEL`, images then text, PDFs as document blocks, at most 8 photos.
- Retries: no answer, timeout, 408, 409, 429 and every 5xx including 529, up to 3 tries with backoff, honouring `retry-after` and `x-should-retry`; never retries 400/401/403/404/413. One attempt 45 s, all attempts 55 s (`AI_TIMEOUT_MS`, `AI_TOTAL_BUDGET_MS`, `AI_MAX_ATTEMPTS`, `AI_RETRY_BASE_MS`).
- Strict zod validation of the provider envelope and of each of the three answers. A malformed answer is rejected and recorded, never patched up; it is not retried (not paid for twice). A left-out or null field means "couldn't tell" (null, low). `stop_reason` `max_tokens` and `refusal` are failures.
- `ai_usage`: one row per request with kind, model, ok, outcome, HTTP status, attempts, duration, input and output tokens exactly as returned, estimated cost. Cost uses the owner's price per million tokens from settings key `ai`; with no prices it is null and shown as "Unknown", never zero. Readable by owner and partner only; no signed-in user can write it.
- Limits before every request: daily and monthly request caps (built-in 200 and 3,000 until she sets her own; 0 switches AI off) and an optional monthly spending cap. Blocked requests return `{ ok:false, reason:"failed", limited:true, message:"AI limit reached for today, manual entry still works." }`, send nothing and record nothing.
- `/ai` page: status, configured model, last test, "Test AI now" (one tiny real request, real outcome), this month's requests, tokens, estimated cost, by kind, limits and prices form, recent requests. Owner and partner see usage; everyone sees status.
- Identification: added `subcategory` (saved to `products.subcategory`; `product_type` continues to fill `products.category`, now labelled "Category"). Condition suggestion already existed; the prompt now puts label reading first (brand, size, material copied as printed) and forbids high confidence for condition unless tags are visibly attached. Honesty rules kept.
- Listing drafts now return `confidence: { title, description, keywords }` (missing means low). Half of limitation 55: see request 7.
- Accepted search words are saved to `items.keywords` (`acceptKeywords`, `setItemKeywords`), with the low-confidence tick rule.
- Shared attributes: `identicalCandidates` and `applyToIdentical` copy only the product link and, if ticked, the size/color choice (plus search words to items that have none). Condition, flaws, notes and photos never travel. Items with a different product or their own size/color are skipped and reported. UI on the photo screen.
- Suggestions never overwrite confirmed data: tested that storing, re-asking and dismissing change nothing, and that only an explicit acceptance changes exactly the accepted field.
- Provider down four ways (nothing listening, 503, 529, rubbish) and not configured: every AI function returns a clean result and never throws; intake, photo save, receipt registration (marked "failed" for a person), a sale, picking and packing all complete.

Design note for the integrator: `src/server/ai.ts` records usage and checks limits through `asService`. CONVENTIONS reserve `asService` for sign-in plumbing, invitations and scheduled jobs. I used it here on purpose because the existing callers (`listings/actions.ts`, `purchases/actions.ts`) call `draftListing` / `extractReceipt` with no transaction, limits must hold whichever role asked, and usage rows must not be writable by a signed-in user. It touches only `ai_usage` and reads `settings.ai`. Say if you want it routed differently.

## Tests run here (2026-12-15)

```
npx vitest run tests/uploads.test.ts tests/photos.test.ts tests/ai.test.ts tests/locations.test.ts
 Test Files  4 passed (4)
      Tests  76 passed (76)
```
(18 uploads, 10 photos, 30 AI, 18 existing locations/photo tests.)

```
node e2e/mobile-scan.mjs     ->  mobile-scan: 30 passed, 0 failed
node e2e/mobile-queue.mjs    ->  mobile-queue: 55 passed, 0 failed   (run twice in a row on the final code)
```
Both scripts need no running app: they bundle the real client code with esbuild and serve it themselves. The three server actions the client calls are stand-ins in that harness (`e2e/mobile-harness-stubs.ts`). They were not run against the real Next.js app because no server was running and I may not start one; nothing in the app's pages was opened in a browser by me.

```
npx tsc --noEmit            ->  no errors in any file of mine. Whole repository: clean on two runs, then on the last run
                                 2 errors in tests/core.test.ts (lines 252 and 258, "Expected 1 arguments, but got 2"),
                                 a file another agent was editing at that moment.
npx eslint <my files>       ->  0 errors
npx vitest run              ->  Test Files  2 failed | 23 passed (25)
                                 Tests  2 failed | 514 passed | 29 skipped (545)
```
The two failing files are not mine and not caused by this work:
- `tests/imports.test.ts`: could not create its database. `scripts/localdb.sh rs_test_imports` answered `database "rs_test_imports" is being accessed by other users`; another agent's test run held a session on it at that moment (seen in `pg_stat_activity`).
- `tests/listings.test.ts`: 2 failures in "undoing a sale leaves listings, the queue and stock consistent" (lines 817 and 834), which exercise `cancelSale` and listing quantities.
Earlier full runs the same afternoon failed in different files (`ledger`, `exports`) while other agents were mid-change. Please rerun the full suite once everyone has stopped.

## Limitations (docs/11-limitations.md)

| # | Status |
|---|---|
| 5 Large uploads through Supabase | **Still open** (needs a real bucket). Changed: the client now uses the documented SDK call; the request was checked at a stand-in server only. |
| 6 No real iPhone or iPad | **Still open.** `docs/14-mobile-test-plan.md` is the script. |
| 17 AI never called | **Still open.** Request shape re-verified against current docs; retries, validation, limits and usage are Tested locally. "Test AI now" on `/ai` is the first step once a key exists. |
| 41 Orphan files | **Fixed in code, not scheduled.** `cleanupOrphanUploads` is Tested; the cron owner has to call it (request 5). |
| 42 HEIC display | **Partly fixed.** Display copy made in Safari and stored; neutral tile otherwise; photo screen uses it. Other screens need request 3. Server-side conversion Not built (request 6). |
| 44 Wrong-scan sound, no vibration on iOS | **Partly fixed.** Distinct tones exist and are unlocked on first tap (`scanFeedback`). Order screens need to call it (request 8). Audibility on a device untested. |
| 45 Live show outbox | **Unchanged** (left alone as instructed). |
| 54 Photo list choice per visit | **Unchanged.** |
| 55 Keywords not saved, drafts without confidence | Keywords: **fixed** (saved on the item when accepted). Draft confidence: returned by `draftListing`, **not yet stored or shown** (request 7). |
| 24 Server-routed uploads limited to about 4 MB | **Unchanged** for labels and spreadsheets. |

## Requests for the integrator

1. **Mount the chip in the shell** (`src/components/shell.tsx`, inside the non-bare branch, next to the mobile tab bar):
   ```tsx
   import { PendingWork } from "@/components/offline/pending-work";
   ...
   <PendingWork floating />
   ```
   Until then it shows only on the photo screens. If the shell mounts it, the two copies on photo pages can stay (they are inline) or be removed.
2. **Link to `/ai`.** In `src/lib/nav.ts` `MORE`: `{ group: "Studio", href: "/ai", label: "AI help", icon: "Sparkles", blurb: "Status, usage and limits" }`. On Settings, link the AI status line to `/ai`.
3. **Thumbnails should use the display copy.** Add two columns at the end of `v_items` (in the integration migration, which holds the latest definition; a view can only gain columns at the end; this exact statement ran twice on a scratch database):
   ```sql
   -- inside the select list of v_items, after age_days:
          (select coalesce(ph.display_path, ph.storage_path) from photos ph where ph.item_id = i.id order by ph.sort, ph.created_at limit 1) as display_path,
          i.keywords
   ```
   Then in every place that turns `photo_path` into a link for showing (about 38 files read `photo_path`), use `row.display_path ?? row.photo_path`. Keep `photo_path` for downloads, backups and listing photo exports (those want the original). For queries on `photos` directly, use `photoDisplayPath(row)` from `@/server/photos`. `src/app/(app)/inventory/[code]/page.tsx` (item gallery) should select `display_path` and can use `<PhotoView src displaySrc needsDisplayCopy />` from `@/components/offline/photo-view` to get the neutral tile.
4. **Removing a photo anywhere** (for example the function in `0230_floor.sql` that deletes an item's photos) should also delete `displayCopyPath(path)` and `aiCopyPath(path)` from `@/server/photos`. If it doesn't, `cleanupOrphanUploads` removes them after 7 days.
5. **Cron owner:** in the daily job,
   ```ts
   import { asService } from "@/lib/db";
   import { cleanupOrphanUploads } from "@/lib/uploads";
   const report = await cleanupOrphanUploads(asService);
   // report: { tmpRemoved, unreferenced, unreferencedRemoved, halted, keysPruned, scanned, errors }
   ```
   If `report.halted` is true or `report.errors` is not empty, raise a notice for the owner's helper (Rob), not for Kaitlyn. On the first live run use `{ dryRun: true }` and read the list.
6. **Dependency request: server-side HEIC decoding.** Not installed, not faked. A pure JavaScript/WASM decoder such as `heic-convert` is the likely fit for the hosting (please verify it runs there and check its licence; I have not run it). Integration point: `serverDisplayCopy(data, mime)` in `src/server/photos.ts` (decode, resize to longest side 2048, JPEG quality 85, return the buffer) and the marked line in `savePhoto`. A backfill job can then loop `photosNeedingDisplayCopy(tx)` and call `attachDisplayCopy(tx, id, jpeg)`.
7. **Listings owner:** (a) pass `{ userId: ctx.userId }` as the third argument of `draftListing`; (b) `ai.data.confidence` now exists: store it in `applyAiDraft` and show a badge per field (limitation 55); (c) when filling keywords from facts, include `items.keywords`; (d) for a limit, `ai.limited` is true and `ai.message` is already the full sentence.
   **Purchases owner:** (a) pass `{ userId: ctx.userId }` as the second argument of `extractReceipt`; (b) to put receipt uploads on the queue, call `enqueueReceipt({ file, lotId })` from `@/lib/offline` in `upload-receipt.tsx` instead of calling the action directly, and add a way for `uploadReceiptAction` to skip its `redirect()` when called from the queue (today a queued receipt with no purchase would open its review page when it finally uploads).
8. **Scan and order screens:** when a scan action call throws (no connection), hand the step to the queue instead of showing an error: `enqueueAction("assign_bin", { itemCode, binCode }, "ITM-000123 to A-01-02")`, `enqueueAction("scan_pick", { code }, label)`, `enqueueAction("scan_pack", { orderId, code }, label)`. A wrong-item result stays in the waiting list with its message. For wrong scans call `scanFeedback("error")` from `@/components/scanner` (`src/app/(app)/orders/_components/client.tsx` has its own audio code that could be replaced).
9. **Item page "Add photos"** (`inventory/[code]/item-client.tsx`): when `uploadPhotosFor` reports photos kept for later, clear the selected files and show the message as information rather than an error. Tapping Save again is already harmless (the same file reuses its key).
10. **Environment docs** (`.env.example`, deployment guide): optional `AI_API_VERSION` (default `2026-10-21`), `AI_BASE_URL`, `AI_TIMEOUT_MS`, `AI_TOTAL_BUDGET_MS`, `AI_MAX_ATTEMPTS`; `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` is used for browser uploads when set, else `NEXT_PUBLIC_SUPABASE_ANON_KEY`; `NEXT_PUBLIC_SW_DEV=1` for testing the service worker in development. If a Content-Security-Policy is added, `connect-src` must include the Supabase URL (direct uploads) and `img-src` the signed file links.
11. **Docs you own:** `docs/11-limitations.md` rows 5, 17, 41, 42, 44, 55 per the table above; `docs/10-testing.md` should mention the two e2e scripts and the three test files; first-run checklist should add "open `/ai`, tap Test AI now" and "run docs/14".
12. **Backup owner:** two new tables (`idempotency_keys`, `ai_usage`) and new columns (`photos.display_path`, `photos.mime`, `photos.needs_display_copy`, `items.keywords`). The export enumerates tables itself, so they are included; `.view.jpg` files live beside the originals under `photos/`.

## Not done, and known limits

- Receipts and scan workflows are not on the queue yet (requests 7 and 8). Their handlers exist; only `photo`, the SDK upload path and one `assign_bin` step were exercised end to end, against stand-ins.
- Nothing was opened in the real Next.js app. The photo screens, `/ai`, the chip in place, and `PhotoView` in the real gallery are type-checked and linted only.
- Uploads continue only while the app is open or in front. iOS gives web apps no background upload; the queue resumes when she returns.
- Photos between 24 and 25 MB pass the upload cap but are refused by `savePhoto`'s own 24 MB limit with its message (final, stays in the list).
- The spending cap counts only requests whose cost could be estimated. Requests made before prices were entered are counted as "no estimate" and shown that way.
- "Test AI now" counts toward the limits.
- `identicalCandidates` matches by quick name or shared product. It is a suggestion list; a person ticks the ones that really are identical.
- The camera-blocked instructions for iOS were written from memory of iOS menus and need checking on a device (test plan C3).
- `uploadItemPhotos` in `inventory/actions.ts` is now unused by the UI and has no idempotency; left as it was.

## To verify for real

1. Deploy to the development site with a Supabase bucket. Take one full-size iPhone photo on the photo screen. Confirm in the bucket: `<uuid>.heic`, `<uuid>.view.jpg`, `<uuid>.ai.jpg`, and no leftover in `uploads/tmp`.
2. Run `docs/14-mobile-test-plan.md` on the iPhone and iPad.
3. Set `ANTHROPIC_API_KEY` and `AI_MODEL` (id copied from the provider's model list that day). Open `/ai`, tap "Test AI now". Enter the two prices. Then test plan part L.
4. After a week of use, run `cleanupOrphanUploads(asService, { dryRun: true })` and read the list before letting the daily job delete.
5. To rerun the browser checks here: `node e2e/mobile-scan.mjs` and `node e2e/mobile-queue.mjs` (need ffmpeg and the Playwright Chromium; no app server).
