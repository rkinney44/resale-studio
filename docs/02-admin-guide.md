# Admin guide

For Kaitlyn (the owner) and Rob. It covers who can do what, how to add and remove people, and the Settings and System check screens.

Status in one line: the access rules below are enforced by the database and are **Tested** on a local Postgres 16 database (`tests/core.test.ts`, `tests/team.test.ts`, `tests/infra.test.ts` and others). The same rules on a real Supabase project, the real Supabase sign-in, and real email and phone alerts are **Built, not yet run**.

## How access works

- Every person has one **role**, an on/off switch, an optional **end date**, and a **Can see money** switch.
- The rules live in the database (row level security), not only on the screens. A person who is turned off, expired or not on the team gets nothing, whatever screen they try.
- Nothing is available to someone who is not signed in. The only public addresses are the sign-in page, the password reset page (useless without a one-time link), `/api/health` (which returns only `{"ok":true}`), and the scheduled job and detailed health addresses (which need a secret). Tested: `tests/infra.test.ts` fails if another address becomes public.
- There is no sign-up. Signing in never puts anyone on the team.
- Source: migrations `0002_security.sql`, `0170_admin.sql`, `0220_infra.sql`, `0910_integration.sql`.

## How the first owner is created

The owner is not "whoever signs in first". Rob creates the owner once, with a script, when the site is set up ([03 Deployment](03-deployment.md), section 6). Kaitlyn receives a one-time link, opens it, and chooses her own password. From then on only an owner adds people.

- A person who somehow has a sign-in but is not on the team sees an "Almost there" page and no data. Tested.
- A second owner is added by the owner on the Team screen (role Owner). Rob's script refuses when an owner already exists, unless he asks for a second owner on purpose. Tested.
- Locked out as the only owner: Rob runs the same script with `--recovery-link` and sends a fresh link.

## The six roles

| Role (as shown on the Team screen) | In one line |
|---|---|
| Owner | Everything, including money and the team |
| Authorized partner | Runs the business day to day alongside the owner |
| Inventory assistant | Labels, shelves and organizes inventory |
| Photographer | Takes and manages photos |
| Fulfillment assistant | Picks, packs and ships orders |
| Accountant | Looks at the books. Changes nothing. |

## Exactly what each role can do

"See" means read. "Change" means add or edit. A blank cell means no access.

| Area | Owner | Partner | Inventory assistant | Photographer | Fulfillment assistant | Accountant |
|---|---|---|---|---|---|---|
| Items, products, sizes and colors, shelves and bins, suppliers, supplies | See, change, delete | See, change, delete | See, change | See. Can update an item and move it. | See. Can update an item and move it. | See |
| Photos and AI suggestions | See, add, delete | See, add, delete | See, add | See, add | See | See |
| Saving a bin count and marking items missing | Yes | Yes | Yes | No | No. The count screen says to tell the owner. | No |
| To-dos | See, add, change | See, add, change | See, add, change | See, mark done | See, mark done | See |
| Heads Up notices | See, mark read | See, mark read | See, mark read | See, mark read | See, mark read | See, mark read |
| Own work sessions | Yes | Yes | Yes | Yes | Yes | Yes |
| Listings, Where I Sell, live shows, settings | See, change | See, change | See | See | See | See |
| Orders | See, change | See, change | See | See | See, change (pick, pack, ship) | See |
| Order lines without prices, purchase list without money | See | See | See | See | See | See |
| Scan items picked and packed | Yes | Yes | | | Yes | |
| "Done, I removed it" on a take-down to-do | Yes | Yes | | | Yes | |
| Money records: purchases, receipts, item costs, sales, refunds, expenses, payouts, owner money, bank lines, sold examples, pricing rules | See, change | Only with Can see money: see, change | Only with Can see money: see | Only with Can see money: see | Only with Can see money: see | Only with Can see money: see |
| Change history for money records | See | With Can see money | With Can see money | With Can see money | With Can see money | With Can see money |
| Inventory spreadsheet import | Yes | Yes | Yes, cost column ignored | | | |
| Purchase and sales spreadsheet imports | Yes | With Can see money | | | | |
| Roll back an import | Yes | Yes (money imports need Can see money) | | | | |
| Team list | See, change | See only | | | | |
| Own password | Change | Change | Change | Change | Change | Change |

Notes that matter:

- **Can see money** is always on for an owner. For a partner it gives full money access (see and record). For every other role it gives read-only money pages.
- An **Accountant** needs Can see money turned on to be useful. Without it they see inventory, listings and orders only.
- A partner cannot add people, change roles, turn access on or off, or reset passwords. Only an owner can.
- Only an owner or partner can delete things. Items are never deleted from the screens. They are marked removed, donated, disposed or missing, and their numbers are never reused.
- The More menu hides Purchases, Before I Buy, Money and Sales from people without Can see money, and Team from everyone except owner and partner. Import & Export and Settings are shown to everyone, and each page then shows only what that person may use.
- A turned-off person can still read their own team row and nothing else.

## Adding a person

Open **More, Team**. Only an owner can do this.

1. Tap **Add a person**.
2. Enter their email and name, and choose a role.
3. Set a **Temporary password** of at least 10 characters. Tell them in person. No email is sent.
4. Optional: set an **End date**, and turn on **Can see money**.
5. Tap **Add to the team**.
6. They sign in with that email and password, then change the password under More, Settings, **Change my password**.

Status: Tested in local sign-in mode. In Supabase mode the app creates the sign-in with the project's secret key on the server. That path is Built, not yet run.

If the Team screen says `SUPABASE_SECRET_KEY` is missing, new sign-ins cannot be created. Rob fixes that in Vercel (see [03 Deployment](03-deployment.md)).

## Changing or removing a person

| To do this | On the Team screen |
|---|---|
| Change a role, the money switch, the end date or the name | **Change role or access**, then **Save changes** |
| Remove a person | **Turn off access now**. It takes effect immediately, even if they are signed in, and their sign-in is blocked. |
| Give access back | **Turn access back on**. Their sign-in is unblocked. |
| Reset a forgotten password | **Set a new password**. Or they use **Forgot your password?** on the sign-in page. |

There is no delete button. Turning a person off is how you remove them. Two things happen:

1. **Their data access ends at once.** The database refuses them everything from that moment. Tested.
2. **Their sign-in is blocked.** They cannot sign in at all, and a session they still have open cannot be renewed. The message on the Team screen says whether this second step went through. If the sign-in service did not answer, the app retries by itself (after page loads, and from the Team screen). Tested with the local stand-in. With Supabase this uses a ban on the user, which is Built, not yet run.

The sign-in is blocked, not deleted, on purpose: their name stays on past records and in the change history, and you can turn them back on. The change history shows "Sign-in blocked" and "Sign-in unblocked".

A helper whose end date passes is blocked the same way.

The database refuses to demote, turn off or delete the only active owner. To step down as owner, make someone else an owner first.

## Temporary helpers

1. Add them as **Inventory assistant** (or the role that fits).
2. Set an **End date**. An owner cannot have an end date.
3. Leave **Can see money** off.

What happens at the end date:

- The end date is the last day they can work. The database stops their access when that date has passed, using the business time zone (America/Chicago unless changed). Tested: `tests/core.test.ts`, "ends a temporary helper's access the day after their end date".
- The daily scheduled job then flips their account to "Turned off" so the Team screen shows it. Opening the Team screen as owner does the same. The scheduled job on Vercel is Built, not yet run.
- If you turn someone back on after their date passed, the old date is cleared.

## Financial access

- Turn **Can see money** on only for people who need costs, sale amounts, profit, receipts and the change history.
- People without it never have cost or sale data sent to their screens. Labels, picking lists and packing screens are built from money-free views.
- Heads Up notices contain counts only, never dollar amounts, because every active team member can read them.
- Exports follow the same rule. A person without money access who downloads inventory gets no cost columns, even if they ask for them.

## Audit log

Two views of the same record:

| Screen | Who can open it | What it shows |
|---|---|---|
| More, Team, "Recent access changes" | An owner, or a partner with Can see money | People added, turned off or on, role changes, money switch changes, end dates, owner password resets |
| More, Money, **Change history** | People with Can see money | Every change to money records: who, when, before and after |

What is recorded automatically by the database: every insert, change and delete on purchases, item costs, sales, refunds, expenses, payouts, owner money, bank lines, team members, Where I Sell entries and pricing rules, plus every item status change. Rows cannot be edited or deleted through the app.

The Change history can be downloaded as a CSV from Money, Reports (up to 50,000 rows).

## Settings

Open **More, Settings**. Everyone sees their own account, **Change my password** and the install steps. Owner and partner also see:

| Setting | What it does |
|---|---|
| Business name, your name | Shown in the app |
| Time zone (owner only) | Where the business is. "Today", the dates and times on every screen, report days and helper end dates follow it. United States zones are listed first. Tested. |
| Alerts | Which Heads Up notices also reach you by email or on your phone. See below. |
| Problems (owner only) | Anything that failed in the last two weeks, in plain words, with how often. See below. |
| My usual label, barcode style | Default label size and Code 128 bars or QR square. You can still pick a different one each time you print. |
| Bookkeeping | Shows how cost is matched to each sale. Tick "I've reviewed this with my accountant" and set the date once you have. Until then reports say they have not been reviewed. |
| AI help | Shows On or Not set up. Never shows the key. |
| Photos and files | Shows where files are kept |

Other settings live on their own screens: Photo lists (Photos), Ideas by age (Move It Along), My buying guide (Before I Buy), Choose what I get (Heads Up), fees and rules for each place (Where I Sell), Pricing rules (Listings).

The business time zone is set in one place: Settings, **Time zone**. It starts as America/Chicago.

## Alerts by email and on your phone

Open **More, Settings, Set up alerts** (owner or partner).

| What | How it works |
|---|---|
| Email | Enter the address alerts should go to and save. The urgent one, "Sold but still listed elsewhere", is switched on for email by default. Everything else starts off. |
| This phone or tablet | Tap **Turn on alerts on this device**. Each device is turned on separately. On an iPhone or iPad, alerts only work from the app on the Home Screen (iOS 16.4 or later; source: https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/, read 2026-12-15). |
| What to send | One row per kind of notice, with an Email box and a Phone box |
| Send me a test | Sends one test and tells you exactly what the email or phone service answered |
| Recently sent | Each alert, whether it was sent, and the reason if it was not |

How it behaves (Tested with stand-in services; real email and phone alerts are **Built, not yet run**):

- Only notices created after you switch a kind on are sent. Turning alerts on never sends a backlog.
- Each notice is sent once per way of reaching you. If the service is down it is retried after 1, 5, 30 and 120 minutes, then marked "Not sent".
- Alerts never contain dollar amounts.
- Until Rob connects an email service the screen says "Email isn't connected yet". You can still choose your settings. Nothing is sent.
- Which notices appear inside the app is chosen separately, under Heads Up.

## Problems

Open **More, Settings, See recent problems** (owner only; the database shows this list to nobody else).

Each entry says where it happened in the words used on screen, how many times, when, and what to do if anything. "Details for whoever looks after the site" holds the technical message and a reference to quote to Rob. Passwords and keys are blanked out before anything is written down. **Clear this list** empties it.

When a screen fails, the person sees "Something went wrong. Your work is saved up to the last step" with **Try again**, and the failure is recorded here. Recording is Tested. That the live host reports failures the same way is Built, not yet run.

## System check

Open **More, Settings**, then **Run system check** (owner or partner). It saves one tiny test file, reads it back and removes it. It shows whether secret settings exist, never what they are.

| Line | Good result | If it needs attention |
|---|---|---|
| Database | Reachable | `DATABASE_URL` is wrong, or the database is paused or down |
| Photo and file storage | Wrote and read the test file | Bucket missing (run `npm run migrate`), wrong `STORAGE_BUCKET`, or wrong secret key |
| Sign-in | Supabase sign-in | Supabase URL or publishable key missing, or the site is still using Supabase's older key names. "Development sign-in" must never appear on the live site. |
| Adding people and resetting passwords | The server key is set | `SUPABASE_SECRET_KEY` missing |
| AI help | Set up, or Off | Off is fine. Everything works by hand. |
| Whatnot connection token | A token is set, or Off | Off is fine. Files work without it. |
| Daily background job | `CRON_SECRET` is set | Not set: reminders and the daily turn-off for helpers do not run by themselves |
| App version | Build number | Informational |

The Whatnot and background job lines only say a value exists, not that it works. If something needs attention, share the list with Rob. Never share the keys themselves.
