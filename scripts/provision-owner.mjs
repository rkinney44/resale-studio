#!/usr/bin/env node
// Creates the studio's owner. This is the ONLY way an owner comes into existence without another owner adding them:
// signing in never makes anyone an owner (or a team member) any more.
//
// Run by whoever deploys the site, from their own computer, once per Supabase project:
//
//   DATABASE_URL=...  NEXT_PUBLIC_SUPABASE_URL=...  SUPABASE_SECRET_KEY=...  \
//     node scripts/provision-owner.mjs --email kaitlyn@example.com --name "Kaitlyn" --site-url https://your-site.example
//
// What it does:
//   1. Refuses if an active owner already exists (unless --add-second-owner). Nothing is created in that case.
//   2. Creates the sign-in for that email through Supabase's admin API (already confirmed, random password nobody knows).
//      If a sign-in with that email already exists, it is reused and its password is left alone.
//   3. Calls app.provision_owner(...) over the privileged database connection to create the owner's team row.
//   4. Prints, ONCE, a one-time link where she chooses her own password (preferred), or a temporary password when a
//      link cannot be made (no --site-url, or --temp-password was asked for).
//
// Other modes:
//   --recovery-link     for an owner who is locked out: prints a fresh choose-a-password link, changes nothing else
//   --local             development database made by scripts/localdb.sh (no Supabase): always prints a temporary password
//
// Secrets are read from the environment only, never from arguments, and are never printed. The link and the temporary
// password are shown once and stored nowhere: pass them to the owner in person or over a channel you trust.
//
// Admin API calls used (supabase-js auth.admin): createUser({ email, password, email_confirm: true }),
// generateLink({ type: "recovery", email }) which returns properties.hashed_token, deleteUser(id) to undo a failed run.
// Sources: https://supabase.com/docs/reference/javascript/auth-admin-generatelink (read 2026-12-15) and the installed
// @supabase/auth-js type definitions (GenerateLinkProperties). The link points at this app's /reset-password page, which
// finishes with verifyOtp({ type: "recovery", token_hash }) as in https://supabase.com/docs/guides/auth/passwords.
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import postgres from "postgres";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseArgs(argv) {
  const o = { email: "", name: "", siteUrl: "", addSecondOwner: false, tempPassword: false, recoveryLink: false, local: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--email") o.email = String(argv[++i] ?? "").trim().toLowerCase();
    else if (a === "--name") o.name = String(argv[++i] ?? "").trim();
    else if (a === "--site-url") o.siteUrl = String(argv[++i] ?? "").trim().replace(/\/+$/, "");
    else if (a === "--add-second-owner") o.addSecondOwner = true;
    else if (a === "--temp-password") o.tempPassword = true;
    else if (a === "--recovery-link") o.recoveryLink = true;
    else if (a === "--local") o.local = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`Unknown option ${a}. Try --help.`);
  }
  return o;
}

/** 24 characters from an alphabet without look-alikes. Meets the app's own password rule (10 to 72 characters). */
export function tempPassword() {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(randomBytes(24), (b) => alphabet[b % alphabet.length]).join("");
}

/** Read-only checks, so a refused run creates nothing. Throws an Error with a printable message. */
export async function precheck(sql, { email, addSecondOwner }) {
  const fn = await sql`select to_regprocedure('app.provision_owner(uuid, text, text, boolean)') is not null as ok`;
  if (!fn[0].ok) throw new Error("This database does not have app.provision_owner yet. Run the migrations first: npm run migrate");
  const owners = await sql`select email from public.profiles where role = 'owner' and active`;
  const already = owners.some((o) => (o.email ?? "").toLowerCase() === email);
  if (owners.length && !addSecondOwner) {
    throw new Error(`Refused: an active owner already exists. Nothing was changed.\n` +
      (already ? "That email is already the owner. For a fresh choose-a-password link, run again with --recovery-link." : "To add another owner on purpose, run again with --add-second-owner, or have the current owner do it on the Team screen."));
  }
  return { owners: owners.length, already };
}

/** The database part: one call to the privileged function. Returns the role ("owner"). */
export async function provisionOwnerDb(sql, { userId, email, name, addSecondOwner }) {
  const r = await sql`select app.provision_owner(${userId}::uuid, ${email}::text, ${name ?? ""}::text, ${!!addSecondOwner}::boolean) as role`;
  return r[0].role;
}

async function findAuthUser(sql, email) {
  const r = await sql`select id from auth.users where lower(email) = ${email} limit 1`;
  return r[0]?.id ?? null;
}

async function supabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY must be set in the environment (the project's URL and its secret key).");
  const { createClient } = await import("@supabase/supabase-js");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin;
}

async function recoveryLink(admin, email, siteUrl) {
  const { data, error } = await admin.generateLink({ type: "recovery", email });
  const hashed = data?.properties?.hashed_token;
  if (error || !hashed) throw new Error(`Supabase could not make a set-password link: ${error?.message ?? "no token returned"}`);
  return `${siteUrl}/reset-password?token_hash=${encodeURIComponent(hashed)}&type=recovery`;
}

export async function main(argv, out = console) {
  const o = parseArgs(argv);
  if (o.help) {
    out.log("Usage: node scripts/provision-owner.mjs --email <address> [--name <name>] [--site-url https://...] [--add-second-owner] [--temp-password] [--recovery-link] [--local]");
    return 0;
  }
  if (!EMAIL.test(o.email)) throw new Error("--email is required and must be a full email address.");
  if (o.siteUrl && !/^https?:\/\/[^\s/]+$/.test(o.siteUrl)) throw new Error("--site-url must look like https://your-site.example (no path).");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Use the same direct or session-pooler connection string as for the migrations.");
  const local = o.local || process.env.AUTH_MODE === "local";
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {}, connect_timeout: 20 });
  try {
    if (o.recoveryLink) {
      if (local) throw new Error("--recovery-link needs a Supabase project. On a local database, run scripts/dev-user.sh to set a password.");
      if (!o.siteUrl) throw new Error("--recovery-link needs --site-url so the link can point at your site.");
      const owner = await sql`select 1 from public.profiles where lower(email) = ${o.email} and role = 'owner' and active`;
      if (!owner.length) throw new Error("That email is not an active owner. Nothing was done.");
      const link = await recoveryLink(await supabaseAdmin(), o.email, o.siteUrl);
      out.log(`\nOne-time link to choose a new password (shown once, expires as set in the project's email settings):\n\n  ${link}\n`);
      return 0;
    }

    const pre = await precheck(sql, o);
    let userId = await findAuthUser(sql, o.email);
    const existed = !!userId;
    let password = null;
    const admin = local ? null : await supabaseAdmin();

    if (!userId) {
      password = tempPassword();
      if (local) {
        userId = (await sql`insert into auth.users (email, encrypted_password) values (${o.email}, crypt(${password}, gen_salt('bf'))) returning id`)[0].id;
      } else {
        const { data, error } = await admin.createUser({ email: o.email, password, email_confirm: true });
        if (error || !data?.user) throw new Error(`Supabase could not create the sign-in: ${error?.message ?? "unknown error"}`);
        userId = data.user.id;
      }
    }

    try {
      await provisionOwnerDb(sql, { userId, email: o.email, name: o.name, addSecondOwner: o.addSecondOwner });
    } catch (e) {
      // leave nothing half-made: a sign-in this run created is removed again
      if (!existed) {
        if (local) await sql`delete from auth.users where id = ${userId}`.catch(() => {});
        else await admin.deleteUser(userId).catch(() => {});
      }
      throw new Error(`The owner could not be created, and nothing was left behind: ${e.message}`);
    }

    out.log(`Owner ready: ${o.email}${pre.already ? " (was already an owner; nothing changed on the team)" : ""}${existed ? " (existing sign-in reused; its password was not changed)" : ""}`);
    let link = null;
    if (!local && o.siteUrl && !o.tempPassword) {
      try { link = await recoveryLink(admin, o.email, o.siteUrl); }
      catch (e) { out.error(`${e.message}\nFalling back to a temporary password.`); }
    }
    if (link) {
      out.log(`\nOne-time link for her to choose her own password (shown once, expires as set in the project's email settings):\n\n  ${link}\n\nSend it to her directly. If it expires, run this script again with --recovery-link.`);
    } else if (password) {
      out.log(`\nTemporary password (shown once, stored nowhere):\n\n  ${password}\n\nShe signs in with it, then changes it under Settings, Change my password.`);
    } else if (!local && existed) {
      if (o.tempPassword) {
        password = tempPassword();
        const { error } = await admin.updateUserById(userId, { password });
        if (error) throw new Error(`The owner exists, but a temporary password could not be set: ${error.message}`);
        out.log(`\nTemporary password (shown once, stored nowhere):\n\n  ${password}\n\nShe signs in with it, then changes it under Settings, Change my password.`);
      } else {
        out.log("\nNo link was made because --site-url was not given. Run again with --recovery-link --site-url https://... to get one.");
      }
    } else if (local && existed) {
      out.log("\nExisting local sign-in kept. Set its password with scripts/dev-user.sh if needed.");
    }
    return 0;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
