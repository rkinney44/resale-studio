# Resale Studio: build conventions (read fully before writing code)

Spec: `docs/SPEC.md`. Schema: `supabase/migrations/0001..0004`. Read both first.

## Stack facts
- Next.js 16 App Router (this version has breaking changes; when unsure read `node_modules/next/dist/docs/`). `params` and `searchParams` are Promises: `await` them. Request gate is `src/proxy.ts` (not middleware).
- All app pages live under `src/app/(app)/...` and are dynamic (the group layout sets `force-dynamic` and requires sign-in).
- Tailwind v4, tokens in `src/app/globals.css` (colors: ivory, paper, blush, sage, taupe, charcoal, amber, rose, each with -soft/-deep). Fonts: `font-display` for headings.
- Database: Postgres via `postgres` (porsager). No ORM, no supabase-js for data.

## Shared code you MUST use and MUST NOT edit
- `src/lib/auth.ts`: `requireUser()`, `requireFin()`, `requireAdmin()`, `can(ctx, area)`. `ctx.db(tx => ...)` runs queries as the user under row level security. `ctx.userId`, `ctx.profile.role`, `ctx.canFin`, `ctx.isAdmin`.
- `src/lib/db.ts`: `Tx` type. `asService` is ONLY for sign-in plumbing, invitations and cron jobs.
- `src/lib/money.ts`: `parseCents`, `fmtCents`, `bp`, `allocate`. Money is integer cents everywhere. Never use floats on money. Unknown is `null`, never 0.
- `src/lib/codes.ts`: `classifyScan`, `fmtCode`, `locationPayload`, `binCode`.
- `src/lib/storage.ts`: `putFile`, `getFile`, `fileUrl`, `fileUrls`. Paths: `photos/<item_code>/<uuid>.<ext>`, `documents/<yyyy>/<uuid>.<ext>` (documents/* is financial-only), `labels/...`.
- `src/lib/action.ts`: `run(fn)` wraps server action bodies and returns `{ok,data}|{ok:false,error}`.
- `src/server/core.ts`: `createItems`, `reserveLabels`, `createBatch`, `moveItems`, `findLocation`, `resolveScan`, `allocateLotCosts`, `setItemCost`, `estimateFees`, `recordSale`, `recordRefund`, `importOnce`, `startImport`, `finishImport`, `UserError`. ALL sales and refunds go through `recordSale` / `recordRefund`. Never insert into `sales` or `refunds` directly.
- `src/server/reports.ts`: `summary`, `inventorySnapshot`, `cashSummary`, `receivables`, `periodFor`. This is the single definition of profit. Do not re-derive profit elsewhere.
- `src/server/ai.ts`: `aiConfigured`, `identifyItem`, `draftListing`, `extractReceipt`. Results are suggestions; store in `ai_suggestions`, show confidence, require a person to confirm. When not configured, show a calm "AI help isn't set up" state and keep manual entry fully working.
- UI kit `src/components/ui/index.tsx`: Button, LinkButton, buttonClass, Card, CardTitle, PageHeader, Input, Select, Textarea, Field, Badge, Money, Stat, Progress, EmptyState, Notice, Thumb, Row, SectionTitle. `src/components/form.tsx`: SubmitButton, ConfirmButton. `src/components/scanner.tsx`: `<Scanner onScan={code => ...} />` (camera + Bluetooth/USB scanner + typing).
- Views: `v_items` (item + product + variant + location + first photo + age), `v_sale_profit`, `lot_labels` (money-free purchase list for floor staff), `order_lines` (money-free). `app.mark_scanned(sale_id, 'pick'|'pack')`.
- Navigation is in `src/lib/nav.ts` and `src/components/shell.tsx`. Routes are fixed there. Do not edit them; build the routes assigned to you.

If you believe a shared file has a bug or is missing something, do NOT edit it. Work around it in your module and describe it in your notes file.

## Ownership and parallel work (other agents are editing this repo at the same time)
- Only create or edit files inside the directories listed in your assignment.
- Your module's server logic goes in `src/server/<yourfile>.ts`: plain functions taking `(tx: Tx, ...)`. No Next.js imports there, so tests can call them. Server actions (`"use server"`) live next to pages in `actions.ts` and do: `const ctx = await requireUser(); return run(() => ctx.db(tx => fn(tx, ...)))`, then `revalidatePath`.
- Schema additions: additive only, in your own migration file (name given in your assignment). Enable RLS and add policies in the same style as `0002_security.sql` for any new table, and grant to `authenticated`. Apply to the dev database with: `psql -h /tmp -p 54329 -U postgres -d resale_dev -v ON_ERROR_STOP=1 -f supabase/migrations/<file>`. Never edit migrations 0001 to 0004.
- No new npm dependencies. Installed and available: postgres, zod, bwip-js, pdf-lib, papaparse, fflate, date-fns, lucide-react, @zxing/browser, jose, clsx, tailwind-merge. If something is truly missing, note it in your notes file and work without it.
- Do NOT run `next build`, `next dev`, or `npm install`. To check your work: `npx tsc --noEmit 2>&1 | grep -E "<your paths>"` (ignore errors in other agents' files) and `npx vitest run tests/<yourfile>.test.ts`.
- Tests: `tests/<module>.test.ts` using `tests/helpers.ts` (`testDb("<unique-name>")` gives a fresh real Postgres with migrations applied; call it ONCE per test file; `makeUser(role)`, `asUser(userId, tx => ...)`). See `tests/core.test.ts`. Test real behavior against the database. No mocks of the database.
- Dev sign-in for reference: owner@example.test / devpass on database `resale_dev`.
- When done, write `docs/_notes/<module>.md`: routes built, server functions, what was tested and how, anything NOT done, anything needing credentials or physical hardware to verify, known limitations. Be exact and honest. Never describe untested behavior as working.

## postgres.js notes
- `await tx\`select ... where id = ${id}\`` returns an array of rows. `bigint` comes back as a JS number. Use `count(*)::int`.
- IN lists: `where id in ${tx(ids)}` (guard against empty arrays first). Arrays: `${ids}::uuid[]` with `unnest`/`any`. JSON: `${tx.json(obj)}`. Dynamic identifiers: `${tx(name)}`.
- Fragments compose: `const where = cond ? tx\`and status = ${s}\` : tx\`\``.
- Dates: pass `Date` objects.

## Product rules (from the spec; these are requirements)
- The user is Kaitlyn, running a home resale business from her iPhone and iPad. She is not a developer, accountant or warehouse manager. No jargon on screen: say "purchase" or "haul" not "lot", "cost" not "COGS" or "landed cost", "item number" not "SKU", "shelf/bin" not "location code", "where I sell" not "channel".
- Mobile first: design at 390px wide, big tap targets (44px minimum, primary buttons 48 to 56px), one primary action per screen, minimal typing, sensible defaults, save and advance. Must also work on iPad and desktop.
- Look: warm boutique, product photos forward, calm, uncluttered. Not accounting software. Subtle motion only (`animate-rise`, `animate-pop`).
- Tone: encouraging and practical, never scolding. No guilt language, no arbitrary productivity targets.
- Never show $0.00 for an unknown amount. Use `<Money>` (renders "Unknown"). Where data is incomplete, say the number is provisional and why. No false precision.
- AI output is always labeled as a suggestion with confidence, and needs approval. Never fabricate product details, never alter photos, always keep originals.
- Nothing is published, discounted or sent externally without the owner tapping approve.
- Integrations that need credentials or hardware must show their true state ("Not connected", "Needs testing with your printer"). Never fake success, never mock data into the UI.
- Financial data (costs, sales amounts, profit) only for `ctx.canFin`. Pages that are purely financial call `requireFin()`. Mixed pages hide cost sections when `!ctx.canFin` and must not query financial tables for those users.
- Every list needs an empty state that tells her the next step. Every form shows clear errors next to the action.
- Accessibility: labels on inputs, alt text, visible focus, color is never the only signal.
