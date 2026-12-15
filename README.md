# Resale Studio

Resale Studio is a private web app for running a home resale business from an iPhone, iPad or computer. It gives every physical item its own number and label, tracks which shelf or bin it is in, keeps photos, prepares listings, records purchases, sales and refunds, runs pick and pack, supports Whatnot live shows through spreadsheet files, and reports profit without ever treating an unknown cost as zero. It is built with Next.js and a Supabase Postgres database, and is meant to be hosted on Vercel.

## Status (2026-12-15)

Three labels are used across all docs: **Tested** (an automated test or a browser walkthrough ran here), **Built, not yet run** (code exists, never executed against the real service or device), **Not built**.

| Status | What |
|---|---|
| Tested | 291 automated tests in 17 files pass against a real local Postgres 16 with every migration applied (`npm test`, run 2026-12-15). Typecheck clean. Production build succeeds (95 routes). |
| Tested | Headless Chromium against a production build on a seeded local database: all 85 screens load without a crash, console error or sideways scrolling at iPhone 14, iPad landscape and 1280 px desktop sizes. |
| Tested | Five scripted walkthroughs in the real screens: batch of 100 items and its 100 page label PDF, scan item then bin, a 5.1 MB photo stored byte for byte, a sale with its profit breakdown, packing with a wrong item refused. |
| Built, not yet run | Every other form and button in a browser (covered by server level tests only). |
| Built, not yet run | Anything on a real iPhone or iPad, camera scanning, any printer, any handheld scanner. |
| Built, not yet run | Supabase sign-in, Supabase file storage, the Vercel scheduled jobs. Nothing has been deployed. No Supabase project, Vercel project or GitHub repository exists yet. |
| Built, not yet run | Whatnot API connection (never called). AI help (never called, no key). A Whatnot listing file has never been uploaded to Whatnot. |
| Not built | Printing straight from the browser to a printer, email and push notifications, restore from backup inside the app, sending anything to a marketplace. |

Read [docs/11-limitations.md](docs/11-limitations.md) before relying on it for real work.

## Documentation

| Doc | For | What it covers |
|---|---|---|
| [01 Owner guide](docs/01-owner-guide.md) | Kaitlyn | Day to day use, by task |
| [02 Admin guide](docs/02-admin-guide.md) | Kaitlyn and Rob | Team roles, access, settings, system check |
| [03 Deployment](docs/03-deployment.md) | Rob | First deployment and maintenance |
| [04 Hardware and printing](docs/04-hardware-and-printing.md) | Both | Printers, scanners, label sizes, first print test |
| [05 Inventory recovery](docs/05-inventory-recovery.md) | Kaitlyn | Getting the existing inventory labeled and shelved |
| [06 Data import and export](docs/06-data-import-export.md) | Both | Spreadsheet templates, rules, rollback, exports |
| [07 Marketplaces and Whatnot](docs/07-marketplaces-and-whatnot.md) | Both | Where I Sell, Whatnot files, connection steps |
| [08 Financial calculations](docs/08-financial-calculations.md) | Kaitlyn, her accountant | Every money figure, with formulas and an example |
| [09 Backup and recovery](docs/09-backup-and-recovery.md) | Rob | Backups, restore steps, what is not covered |
| [10 Testing](docs/10-testing.md) | Rob | How tests work, acceptance criteria, what still needs a device |
| [11 Limitations](docs/11-limitations.md) | Rob | One prioritized list of what is open |

Background material: [docs/SPEC.md](docs/SPEC.md) (the original requirements), [CONVENTIONS.md](CONVENTIONS.md) (build rules), `docs/_notes/` (builder notes per module).

## Repository layout

| Path | What is in it |
|---|---|
| `src/app/(app)/` | Every signed-in screen (Home, Scan, Add Item, Orders, Inventory and the More menu) |
| `src/app/(auth)/` | Sign in, and the "not invited" page |
| `src/app/api/` | Downloads (labels, exports), scheduled jobs (`cron`), `health`, local-only file routes |
| `src/server/` | Business logic as plain functions. `core.ts` (items, costs, sales, refunds) and `reports.ts` (the one definition of profit) |
| `src/lib/` | Sign-in, database access, storage, money math, navigation (`nav.ts`), environment (`env.ts`) |
| `src/components/` | Shared screen parts, including the scanner |
| `src/proxy.ts` | Sends signed-out visitors to the sign-in page |
| `supabase/migrations/` | Database schema and security rules, applied in file name order |
| `supabase/storage.sql` | Creates the private file bucket. Run once per Supabase project |
| `public/templates/` | Spreadsheet templates for imports |
| `public/sw.js` | Small service worker (app shell files only) |
| `tests/` | Automated tests (Vitest), one fresh database per test file |
| `e2e/` | Browser scripts (Playwright) and the development seed |
| `scripts/` | `localdb.sh` (local database), `dev-user.sh` (local sign-in) |
| `.env.example` | Every setting the app reads, with no real values |
| `vercel.json` | Schedule for the daily and weekly jobs |

## Run it locally

You need Node.js, and PostgreSQL 16 with its programs at `/usr/lib/postgresql/16/bin` (the script uses that path) plus `psql`.

1. Install packages: `npm install`
2. Create the local database: `npm run db:local`
   - This starts a throwaway Postgres on port 54329 and applies every migration to a database named `resale_dev`.
   - Warning: it drops and recreates `resale_dev` every time you run it.
3. Create a sign-in: `scripts/dev-user.sh owner@example.test devpass`
4. Create `.env.local` in the project folder (git ignores it):

   ```
   DATABASE_URL=postgres://postgres@127.0.0.1:54329/resale_dev
   AUTH_MODE=local
   ALLOW_LOCAL_AUTH=yes
   AUTH_SECRET=<any long random text>
   STORAGE_MODE=local
   ```

5. Optional sample data: `npx tsx e2e/seed.ts` (needs Python 3 with Pillow for the placeholder pictures).
6. Start it: `npm run dev`, then open http://localhost:3000 and sign in.

The first person to sign in on an empty database becomes the owner. Local sign-in and local file storage are stand-ins for Supabase. The app refuses to start in local sign-in mode on Vercel.

## Test it

| Command | What it does |
|---|---|
| `npm test` | Runs all tests. Each test file builds its own fresh database with `scripts/localdb.sh`, so local Postgres 16 must be installed. |
| `npm run typecheck` | TypeScript check |
| `npm run lint` | ESLint |
| `npm run build` | Production build |
| `node e2e/crawl.mjs <base url> <mobile, ipad or desktop> e2e/static-paths.txt` | Opens every listed screen signed in and reports crashes, console errors and sideways overflow |

Details, and what still needs real hardware or accounts, are in [docs/10-testing.md](docs/10-testing.md).

## Secrets

No real keys or passwords belong in this repository, in chat, in email or in screenshots. Real values live only in Vercel's environment variables and in your own `.env.local`. See [docs/03-deployment.md](docs/03-deployment.md).
