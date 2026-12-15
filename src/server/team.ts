// Team, access and studio settings. Functions take a transaction running as the signed-in user, so the database's
// own rules decide what is allowed (only the owner can add people or change roles). No Next.js imports here.
// The few calls that must reach the sign-in system with a privileged key are isolated in `authAdmin` at the bottom.
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import type { Tx } from "@/lib/db";
import { asService } from "@/lib/db";
import { env } from "@/lib/env";
import { UserError } from "@/server/core";
import { todayISO } from "@/lib/time";

export type Role = "owner" | "partner" | "inventory_assistant" | "photographer" | "fulfillment_assistant" | "accountant";
export const ROLES: Role[] = ["owner", "partner", "inventory_assistant", "photographer", "fulfillment_assistant", "accountant"];

/** Plain-language summary of what each role can do. Kept in step with supabase/migrations/0002_security.sql. */
export const ROLE_INFO: Record<Role, { label: string; summary: string; can: string[]; cannot: string[]; money: string }> = {
  owner: {
    label: "Owner",
    summary: "Everything, including money and the team.",
    can: ["See and change everything", "Add people, change roles, turn access on and off, reset passwords", "Always sees costs, sales and profit"],
    cannot: [],
    money: "Always on.",
  },
  partner: {
    label: "Authorized partner",
    summary: "Runs the business day to day alongside the owner.",
    can: ["Add and edit inventory, products, shelves, photos", "Create listings, run shows, manage orders and where you sell", "Change studio settings", "See the team list"],
    cannot: ["Add people, change roles or reset passwords (owner only)"],
    money: "Off unless you turn it on. With it on, a partner can see and also record purchases, costs, sales, refunds and expenses.",
  },
  inventory_assistant: {
    label: "Inventory assistant",
    summary: "Labels, shelves and organizes inventory.",
    can: ["Add and edit items, products and shelves", "Move items, run shelf checks, take photos", "Import an inventory spreadsheet (without costs)", "See listings and orders (without prices)"],
    cannot: ["Create listings, record sales or change orders", "See the team list or change settings"],
    money: "Off unless you turn it on. With it on they can look at money pages but not change them.",
  },
  photographer: {
    label: "Photographer",
    summary: "Takes and manages photos.",
    can: ["See inventory, products and shelves", "Add photos and photo suggestions", "Update an item and move it between shelves"],
    cannot: ["Add new items, products or shelves", "Create listings, record sales or change orders", "See the team list or change settings"],
    money: "Off unless you turn it on. With it on they can look at money pages but not change them.",
  },
  fulfillment_assistant: {
    label: "Fulfillment assistant",
    summary: "Picks, packs and ships orders.",
    can: ["See inventory and where each item is", "See orders and what to pick (without prices)", "Scan items picked and packed, update orders and tracking", "Update an item and move it between shelves"],
    cannot: ["Add new items, products, shelves or photos", "Create listings or record sales", "See the team list or change settings"],
    money: "Off unless you turn it on. With it on they can look at money pages but not change them.",
  },
  accountant: {
    label: "Accountant",
    summary: "Looks at the books. Changes nothing.",
    can: ["See inventory, listings and orders", "With financial access on: see purchases, costs, sales, refunds, expenses, receipts and the change history"],
    cannot: ["Change inventory, listings, orders, money records or settings", "See the team list"],
    money: "Turn this on for an accountant: without it they can't see any amounts. It is always look-only.",
  },
};

export type Member = { user_id: string; email: string | null; display_name: string; role: Role; can_view_financials: boolean; active: boolean; expires_on: string | null; created_at: Date };

const isRole = (r: unknown): r is Role => typeof r === "string" && (ROLES as string[]).includes(r);
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
function cleanDate(v: string | null | undefined): string | null {
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw new UserError("Choose a real end date.");
  return v;
}
export function checkPassword(pw: string) {
  if (pw.length < 10) throw new UserError("Use a password with at least 10 characters.");
  if (pw.length > 72) throw new UserError("Use a password of 72 characters or fewer.");
}
export function cleanEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError("Enter a full email address.");
  return email;
}
/** Database errors that carry a message meant for the person (the "only owner" safeguard) become normal friendly errors. */
function rethrow(e: unknown): never {
  if ((e as { code?: string })?.code === "P0001") throw new UserError((e as Error).message);
  throw e;
}

export async function listTeam(tx: Tx): Promise<Member[]> {
  return tx<Member[]>`
    select user_id, email, display_name, role, can_view_financials, active, to_char(expires_on, 'YYYY-MM-DD') as expires_on, created_at
    from profiles order by active desc, case role when 'owner' then 0 when 'partner' then 1 else 2 end, created_at`;
}

async function mustBeOwner(tx: Tx) {
  if (!(await tx`select app.is_owner() as ok`)[0].ok) throw new UserError("Only the owner can change who is on the team.");
}

/** Checks to run before a sign-in is created, so a refused request leaves nothing behind. */
export async function checkNewMember(tx: Tx, a: { email: string; role: string; expiresOn?: string | null }) {
  await mustBeOwner(tx);
  const email = cleanEmail(a.email);
  if (!isRole(a.role)) throw new UserError("Choose a role.");
  cleanDate(a.expiresOn);
  if ((await tx`select 1 from profiles where lower(email) = ${email}`).length) throw new UserError("Someone with that email is already on the team. If they were turned off, turn them back on from the list.");
  return email;
}

/** Put a person on the team. `userId` is their id in the sign-in system (create that first with authAdmin.createUser). */
export async function addMember(tx: Tx, a: { userId: string; email: string; name?: string; role: string; canViewFinancials?: boolean; expiresOn?: string | null }): Promise<Member> {
  await mustBeOwner(tx);
  if (!isUuid(a.userId)) throw new UserError("That sign-in wasn't created properly. Try again.");
  if (!isRole(a.role)) throw new UserError("Choose a role.");
  const email = cleanEmail(a.email);
  const expires = cleanDate(a.expiresOn);
  if (expires && a.role === "owner") throw new UserError("An owner can't have an end date.");
  const fin = a.role === "owner" ? true : !!a.canViewFinancials;
  const rows = await tx<Member[]>`
    insert into profiles (user_id, email, display_name, role, can_view_financials, active, expires_on)
    values (${a.userId}, ${email}, ${(a.name ?? "").trim() || email.split("@")[0]}, ${a.role}, ${fin}, true, ${expires})
    returning user_id, email, display_name, role, can_view_financials, active, to_char(expires_on, 'YYYY-MM-DD') as expires_on, created_at`;
  return rows[0];
}

export type MemberPatch = { role?: string; canViewFinancials?: boolean; active?: boolean; expiresOn?: string | null; name?: string };

/**
 * Change someone's role, financial access, on/off switch, end date or name. The database only lets the owner do this,
 * and refuses to leave the business without an active owner.
 */
export async function updateMember(tx: Tx, userId: string, patch: MemberPatch): Promise<Member> {
  if (!isUuid(userId)) throw new UserError("That person wasn't found.");
  await mustBeOwner(tx);
  const before = (await tx`select role, can_view_financials, active, expires_on, expires_on < app.today() as expired from profiles where user_id = ${userId}`)[0];
  if (!before) throw new UserError("That person wasn't found.");
  if (patch.role !== undefined && !isRole(patch.role)) throw new UserError("Choose a role.");
  const role = (patch.role ?? before.role) as Role;
  const active = patch.active ?? before.active;
  if (before.role === "owner" && before.active && (role !== "owner" || !active)
      && !(await tx`select 1 from profiles where role = 'owner' and active and user_id <> ${userId}`).length)
    throw new UserError("This is the only owner. Make someone else an owner first.");
  let expires: string | null | undefined = patch.expiresOn === undefined ? undefined : cleanDate(patch.expiresOn);
  if (role === "owner") expires = null;
  // turning someone back on after their end date passed: clear the old date, or the nightly check would turn them off again
  if (patch.active === true && !before.active && before.expired && expires === undefined) expires = null;
  const fin = role === "owner" ? true : patch.canViewFinancials ?? before.can_view_financials;
  try {
    const rows = await tx<Member[]>`
      update profiles set role = ${role}, can_view_financials = ${fin}, active = ${active},
             expires_on = ${expires === undefined ? tx`expires_on` : expires},
             display_name = ${patch.name === undefined ? tx`display_name` : patch.name.trim()}
      where user_id = ${userId}
      returning user_id, email, display_name, role, can_view_financials, active, to_char(expires_on, 'YYYY-MM-DD') as expires_on, created_at`;
    if (!rows.length) throw new UserError("Only the owner can change who is on the team.");
    return rows[0];
  } catch (e) { rethrow(e); }
}

/**
 * Turn off temporary helpers whose end date has passed. Safe to run any number of times.
 * Meant for the daily scheduled job (through asService) and also run when the owner opens the Team page.
 * Owners are never turned off by a date.
 */
export async function deactivateExpired(tx: Tx): Promise<{ user_id: string; email: string | null }[]> {
  return tx<{ user_id: string; email: string | null }[]>`
    update profiles set active = false where active and role <> 'owner' and expires_on is not null and expires_on < app.today()
    returning user_id, email`;
}

export type AccessEvent = { id: number; at: Date; who: string | null; about: string | null; what: string };

const yesNo = (b: unknown) => (b ? "on" : "off");
function describe(action: string, before: Record<string, unknown> | null, after: Record<string, unknown> | null): string {
  if (action === "password_reset") return "Password was reset by the owner";
  if (action === "insert" && after) return `Added to the team as ${ROLE_INFO[after.role as Role]?.label ?? after.role}${after.can_view_financials ? ", with financial access" : ""}${after.expires_on ? `, until ${after.expires_on}` : ""}`;
  if (action === "delete") return "Removed from the team";
  if (action === "update" && before && after) {
    const parts: string[] = [];
    if (before.active !== after.active) parts.push(after.active ? "Access turned back on" : "Access turned off");
    if (before.role !== after.role) parts.push(`Role changed from ${ROLE_INFO[before.role as Role]?.label ?? before.role} to ${ROLE_INFO[after.role as Role]?.label ?? after.role}`);
    if (before.can_view_financials !== after.can_view_financials) parts.push(`Financial access turned ${yesNo(after.can_view_financials)}`);
    if ((before.expires_on ?? null) !== (after.expires_on ?? null)) parts.push(after.expires_on ? `End date set to ${after.expires_on}` : "End date removed");
    if ((before.signin_blocked_at ?? null) !== (after.signin_blocked_at ?? null)) parts.push(after.signin_blocked_at ? "Sign-in blocked" : "Sign-in unblocked");
    if (before.display_name !== after.display_name) parts.push(`Name changed to ${after.display_name}`);
    return parts.join(". ") || "Details updated";
  }
  return action;
}

/** Recent changes to who can get in and what they can see. Only people with financial access can read the change history. */
export async function accessLog(tx: Tx, limit = 40): Promise<AccessEvent[]> {
  const rows = await tx<{ id: number; at: Date; action: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null; who: string | null; about: string | null; user_id: string | null }[]>`
    select a.id, a.at, a.action, a.before, a.after, a.user_id,
           (select coalesce(nullif(p.display_name, ''), p.email) from profiles p where p.user_id = a.user_id) as who,
           coalesce((select coalesce(nullif(p.display_name, ''), p.email) from profiles p where p.user_id::text = a.entity_id), a.after ->> 'email', a.before ->> 'email') as about
    from audit_log a where a.entity = 'profiles' order by a.at desc, a.id desc limit ${limit}`;
  return rows.map((r) => ({ id: Number(r.id), at: r.at, who: r.who ?? (r.user_id ? "Someone no longer on the team" : "Automatic (end date passed, or site setup)"), about: r.about, what: describe(r.action, r.before, r.after) }));
}

export async function logPasswordReset(tx: Tx, userId: string) {
  await tx`select app.log_access_event('password_reset', ${userId}::uuid, '{}'::jsonb)`;
}

// ---------- studio settings ----------

export type Business = { name: string; owner_name?: string; timezone: string };

/** Time zones offered in Settings: United States first, then a short list of others. Any valid IANA name is accepted when saving. */
export const TIMEZONES: { group: string; zones: { id: string; label: string }[] }[] = [
  { group: "United States", zones: [
    { id: "America/New_York", label: "Eastern (New York)" },
    { id: "America/Chicago", label: "Central (Chicago)" },
    { id: "America/Denver", label: "Mountain (Denver)" },
    { id: "America/Phoenix", label: "Arizona (Phoenix, no daylight time)" },
    { id: "America/Los_Angeles", label: "Pacific (Los Angeles)" },
    { id: "America/Anchorage", label: "Alaska (Anchorage)" },
    { id: "Pacific/Honolulu", label: "Hawaii (Honolulu)" },
    { id: "America/Puerto_Rico", label: "Atlantic (Puerto Rico)" },
  ] },
  { group: "Elsewhere", zones: [
    { id: "America/Toronto", label: "Toronto" }, { id: "America/Vancouver", label: "Vancouver" }, { id: "America/Mexico_City", label: "Mexico City" },
    { id: "Europe/London", label: "London" }, { id: "Europe/Dublin", label: "Dublin" }, { id: "Europe/Paris", label: "Paris" }, { id: "Europe/Berlin", label: "Berlin" },
    { id: "Australia/Sydney", label: "Sydney" }, { id: "Pacific/Auckland", label: "Auckland" }, { id: "Asia/Tokyo", label: "Tokyo" }, { id: "UTC", label: "UTC" },
  ] },
];
export function isTimeZone(v: unknown): v is string {
  if (typeof v !== "string" || !v || v.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: v }); return true; } catch { return false; }
}
export type Accounting = { method: string; reviewed_with_accountant: boolean; reviewed_on?: string | null };

export async function getStudioSettings(tx: Tx): Promise<{ business: Business; accounting: Accounting }> {
  const rows = await tx<{ key: string; value: Record<string, unknown> }[]>`select key, value from settings where key in ('business', 'accounting')`;
  const get = (k: string) => rows.find((r) => r.key === k)?.value ?? {};
  const b = get("business"), a = get("accounting");
  return {
    business: { name: String(b.name ?? "Resale Studio"), owner_name: b.owner_name ? String(b.owner_name) : undefined, timezone: (await tx`select app.tz() as tz`)[0].tz as string },
    accounting: { method: String(a.method ?? "specific_identification"), reviewed_with_accountant: !!a.reviewed_with_accountant, reviewed_on: a.reviewed_on ? String(a.reviewed_on) : null },
  };
}

/** Merge into one settings row, keeping any fields other parts of the app store under the same key. */
async function mergeSetting(tx: Tx, key: string, value: Record<string, unknown>) {
  const r = await tx`insert into settings (key, value) values (${key}, ${tx.json(value as never)})
                     on conflict (key) do update set value = settings.value || excluded.value, updated_at = now() returning key`;
  if (!r.length) throw new UserError("Only the owner or a partner can change settings.");
}
export async function saveBusiness(tx: Tx, a: { name: string; ownerName?: string; timezone?: string }) {
  const name = a.name.trim();
  if (!name) throw new UserError("Enter the business name.");
  if (name.length > 80) throw new UserError("Keep the business name under 80 characters.");
  if (a.timezone !== undefined && !isTimeZone(a.timezone)) throw new UserError("Choose a time zone from the list.");
  await mergeSetting(tx, "business", { name, ...(a.ownerName !== undefined ? { owner_name: a.ownerName.trim() } : {}), ...(a.timezone !== undefined ? { timezone: a.timezone } : {}) });
}
/**
 * The one place the business time zone is set (settings.business.timezone). SQL reads it through app.tz() and the app
 * reads the same value on every request (src/lib/auth.ts -> src/lib/time.ts), so "today" agrees everywhere.
 * Only the owner changes it, because it moves day boundaries in reports.
 */
export async function saveTimeZone(tx: Tx, timezone: string) {
  await mustBeOwner(tx);
  if (!isTimeZone(timezone)) throw new UserError("Choose a time zone from the list.");
  await mergeSetting(tx, "business", { timezone });
}
export async function saveAccountingReview(tx: Tx, a: { reviewed: boolean; reviewedOn?: string | null }) {
  const on = a.reviewed ? cleanDate(a.reviewedOn) ?? todayISO() : null;
  await mergeSetting(tx, "accounting", { method: "specific_identification", reviewed_with_accountant: a.reviewed, reviewed_on: on });
}

// ---------- system check ----------

export type Check = { key: string; label: string; state: "ok" | "off" | "problem"; detail: string };

/** Write a tiny file to private storage, read it back, and remove it. Proves uploads and downloads really work. */
export async function storageRoundTrip(io: { put: (p: string, data: Buffer, mime: string) => Promise<string>; get: (p: string) => Promise<Buffer> }): Promise<{ ok: boolean; detail: string }> {
  const key = `tmp/system-check/${randomUUID()}.txt`;
  const body = `resale-studio storage check ${new Date().toISOString()}`;
  try {
    await io.put(key, Buffer.from(body), "text/plain");
    const back = (await io.get(key)).toString("utf8");
    await removeFile(key).catch(() => undefined);
    return back === body ? { ok: true, detail: "Saved a small test file and read it back." } : { ok: false, detail: "A test file was saved but came back different." };
  } catch (e) {
    return { ok: false, detail: `Couldn't save and read a test file: ${e instanceof Error ? e.message : "unknown error"}` };
  }
}
async function removeFile(key: string) {
  if (env.storageMode === "local") { await fs.unlink(path.join(env.localStorageDir, key)); return; }
  await serviceClient().storage.from(env.storageBucket).remove([key]);
}

/** Booleans and labels only. Secret values are never returned, shown or logged. */
export async function systemCheck(tx: Tx, a: { storage: { put: (p: string, data: Buffer, mime: string) => Promise<string>; get: (p: string) => Promise<Buffer> }; aiConfigured: boolean }): Promise<Check[]> {
  const out: Check[] = [];
  try {
    const r = (await tx`select count(*)::int as n from settings`)[0];
    out.push({ key: "db", label: "Database", state: "ok", detail: `Reachable (${r.n} settings found).` });
  } catch { out.push({ key: "db", label: "Database", state: "problem", detail: "The database didn't answer." }); }
  const st = await storageRoundTrip(a.storage);
  out.push({ key: "storage", label: "Photo and file storage", state: st.ok ? "ok" : "problem", detail: `${env.storageMode === "local" ? "Development folder on this computer" : `Private bucket "${env.storageBucket}"`}. ${st.detail}` });
  out.push(env.authMode === "supabase"
    ? { key: "auth", label: "Sign-in", state: env.supabaseUrl && env.supabasePublishableKey ? (env.legacyKeyNames.length ? "problem" : "ok") : "problem", detail: !(env.supabaseUrl && env.supabasePublishableKey) ? "Supabase sign-in is selected but NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is missing." : env.legacyKeyNames.length ? `Supabase sign-in works, but it is using Supabase's older key names (${env.legacyKeyNames.join(", ")}), which Supabase is retiring. Switch to NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY and SUPABASE_SECRET_KEY.` : "Supabase sign-in." }
    : { key: "auth", label: "Sign-in", state: "off", detail: "Development sign-in (AUTH_MODE=local). Never use this on the live site." });
  out.push({ key: "service", label: "Adding people and resetting passwords", state: env.authMode === "local" || env.supabaseSecretKey ? "ok" : "problem", detail: env.authMode === "local" ? "Handled by the development database." : env.supabaseSecretKey ? "The server key is set." : "SUPABASE_SECRET_KEY is not set, so new people can't be added and photos can't be stored." });
  out.push({ key: "ai", label: "AI help", state: a.aiConfigured ? "ok" : "off", detail: a.aiConfigured ? "Set up. Suggestions always need your approval." : "Not set up. Everything works by hand without it. To turn it on, set ANTHROPIC_API_KEY and AI_MODEL in the hosting settings." });
  out.push({ key: "whatnot", label: "Whatnot connection token", state: env.whatnotToken ? "ok" : "off", detail: env.whatnotToken ? `A token is set. Live sync is ${env.whatnotLive ? "switched on" : "switched off"}. This only says a token exists, not that Whatnot accepts it.` : "No token set (WHATNOT_API_TOKEN). Whatnot works through spreadsheet files." });
  out.push({ key: "cron", label: "Daily background job", state: env.cronSecret ? "ok" : "off", detail: env.cronSecret ? "CRON_SECRET is set." : "CRON_SECRET is not set, so scheduled reminders and end dates for temporary helpers won't run on their own." });
  const sha = process.env.VERCEL_GIT_COMMIT_SHA;
  out.push({ key: "version", label: "App version", state: "ok", detail: sha ? `Build ${sha.slice(0, 7)}${process.env.VERCEL_ENV ? ` (${process.env.VERCEL_ENV})` : ""}` : "Running outside Vercel (no build number)." });
  return out;
}

// ---------- sign-in system (privileged; server only) ----------

function serviceClient() {
  if (!env.supabaseUrl || !env.supabaseSecretKey) throw new UserError("The site isn't fully set up for this yet: SUPABASE_SECRET_KEY is missing in the hosting settings.");
  return createClient(env.supabaseUrl, env.supabaseSecretKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

/**
 * The only code that talks to the sign-in system with elevated rights. Callers must already have confirmed that the
 * signed-in person is the owner (or, for changeOwnPassword, that the current password is right).
 */
export const authAdmin = {
  /** Create a sign-in with a temporary password the owner chose. No email is sent, so no email setup is needed. */
  async createUser(email: string, password: string): Promise<string> {
    checkPassword(password);
    if (env.authMode === "local") {
      return asService(async (tx) => {
        if ((await tx`select 1 from auth.users where lower(email) = lower(${email})`).length) throw new UserError("That email already has a sign-in.");
        return (await tx`insert into auth.users (email, encrypted_password) values (${email}, crypt(${password}, gen_salt('bf'))) returning id`)[0].id as string;
      });
    }
    const { data, error } = await serviceClient().auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !data.user) {
      if (/already|registered|exists/i.test(error?.message ?? "")) throw new UserError("That email already has a sign-in. If they used to be on the team, ask them for the email they used, or remove the old sign-in in Supabase under Authentication.");
      throw new UserError(`The sign-in couldn't be created: ${error?.message ?? "unknown error"}`);
    }
    return data.user.id;
  },
  /** Undo createUser when the next step failed, so no orphan sign-in is left behind. */
  async deleteUser(userId: string): Promise<void> {
    if (env.authMode === "local") { await asService((tx) => tx`delete from auth.users where id = ${userId}`); return; }
    await serviceClient().auth.admin.deleteUser(userId);
  },
  async setPassword(userId: string, password: string): Promise<void> {
    checkPassword(password);
    if (env.authMode === "local") {
      const r = await asService((tx) => tx`update auth.users set encrypted_password = crypt(${password}, gen_salt('bf')) where id = ${userId}`);
      if (!r.count) throw new UserError("That sign-in wasn't found.");
      return;
    }
    const { error } = await serviceClient().auth.admin.updateUserById(userId, { password });
    if (error) throw new UserError(`The password couldn't be changed: ${error.message}`);
  },
  /**
   * Block or unblock a sign-in. A blocked person cannot sign in at all, and their existing session cannot be renewed.
   * A ban is used instead of deleting the user because it keeps the user id that past records and the change history
   * point at, and because turning someone back on must be possible. (Soft delete "is not reversible"; a hard delete
   * removes the id.) Supabase admin API: updateUserById(id, { ban_duration }) where "876000h" is the documented
   * "ban for 100 years" value and "none" lifts the ban
   * (https://supabase.com/docs/reference/javascript/auth-admin-updateuserbyid, read 2026-12-15, and the installed
   * @supabase/auth-js type documentation for ban_duration).
   */
  async setBlocked(userId: string, blocked: boolean): Promise<void> {
    if (env.authMode === "local") {
      await asService((tx) => tx`update auth.users set banned_until = ${blocked ? tx`now() + interval '100 years'` : null} where id = ${userId}`);
      return;
    }
    const { error } = await serviceClient().auth.admin.updateUserById(userId, { ban_duration: blocked ? BAN_FOREVER : "none" });
    if (error) throw new Error(`The sign-in couldn't be ${blocked ? "blocked" : "unblocked"}: ${error.message}`);
  },
  /** True when this email and password are right. Does not sign anyone in or touch cookies. */
  async verifyPassword(email: string, password: string): Promise<boolean> {
    if (env.authMode === "local") {
      // the same test the development sign-in uses: right password, and not blocked
      return (await asService((tx) => tx`select 1 from auth.users where lower(email) = lower(${email}) and encrypted_password = crypt(${password}, encrypted_password)
                                         and (banned_until is null or banned_until <= now())`)).length > 0;
    }
    const anon = createClient(env.supabaseUrl, env.supabasePublishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await anon.auth.signInWithPassword({ email, password });
    if (data.session) await anon.auth.signOut({ scope: "local" }).catch(() => undefined); // local: must not end the person's real session
    return !error && !!data.user;
  },
};

const BAN_FOREVER = "876000h";

/**
 * Make the sign-in system agree with the Team screen: everyone who is turned off is blocked from signing in, and
 * everyone who is on is not. Runs over the privileged connection. Safe to call any number of times and from several
 * places at once (after a Team change, from the daily job, and opportunistically after page loads): each person is
 * handled once, and a failure (sign-in service unreachable) is simply retried on the next call.
 * Data access never depends on this. The database already refuses a turned-off person; this closes the sign-in itself.
 */
export async function syncSignInBlocks(limit = 20): Promise<{ blocked: string[]; unblocked: string[]; failed: { user_id: string; error: string }[] }> {
  const todo = await asService((tx) => tx<{ user_id: string; active: boolean }[]>`
    select user_id, active from profiles
    where (not active and signin_blocked_at is null) or (active and signin_blocked_at is not null)
    order by updated_at limit ${limit}`);
  const out = { blocked: [] as string[], unblocked: [] as string[], failed: [] as { user_id: string; error: string }[] };
  for (const p of todo) {
    try {
      await authAdmin.setBlocked(p.user_id, !p.active);
      // Record what was actually done. If the person was switched again in the meantime, the row no longer matches
      // their on/off state and the next call puts it right.
      await asService((tx) => tx`update profiles set signin_blocked_at = ${p.active ? null : tx`now()`} where user_id = ${p.user_id}`);
      (p.active ? out.unblocked : out.blocked).push(p.user_id);
    } catch (e) {
      out.failed.push({ user_id: p.user_id, error: e instanceof Error ? e.message : "unknown error" });
    }
  }
  return out;
}

const gSync = globalThis as unknown as { __rsBlockSyncAt?: number };
/** The cheap version for "after a page load": at most once every ten minutes per server, and never throws. */
export async function syncSignInBlocksIfDue(minGapMs = 10 * 60 * 1000): Promise<void> {
  const now = Date.now();
  if (gSync.__rsBlockSyncAt && now - gSync.__rsBlockSyncAt < minGapMs) return;
  gSync.__rsBlockSyncAt = now;
  await syncSignInBlocks().catch((e) => console.error("sign-in block sync failed:", e instanceof Error ? e.message : e));
}

/** A person changing their own password: the current one must be right first. */
export async function changeOwnPassword(a: { userId: string; email: string | null; current: string; next: string }) {
  checkPassword(a.next);
  if (!a.email) throw new UserError("Your account has no email on file. Ask the owner to reset your password.");
  if (a.current === a.next) throw new UserError("Choose a password that's different from your current one.");
  if (!(await authAdmin.verifyPassword(a.email, a.current))) throw new UserError("Your current password isn't right.");
  await authAdmin.setPassword(a.userId, a.next);
}
