#!/usr/bin/env node
// Sets a Supabase project's sign-in settings the way this app needs them, through Supabase's Management API, so
// nobody has to click through the dashboard (and nothing is forgotten):
//   - public sign-ups OFF (disable_signup: true). The app has no sign-up page; people are added by the owner.
//   - Site URL and allowed redirect address for password reset links.
//   - the "Reset password" email links to this app's /reset-password page with the token hash (works on any device,
//     and is not used up by email scanners because the page asks for a button press).
//
//   SUPABASE_ACCESS_TOKEN=...  node scripts/configure-auth.mjs --project-ref <ref> --site-url https://your-site.example [--dry-run] [--skip-template]
//
// SUPABASE_ACCESS_TOKEN is an account access token from the Supabase dashboard (Account, Access Tokens). It is read
// from the environment only and never printed. --dry-run prints the settings it would send and sends nothing.
//
// Endpoint and field names: PATCH /v1/projects/{ref}/config/auth with disable_signup, site_url, uri_allow_list,
// mailer_subjects_recovery, mailer_templates_recovery_content
// (https://supabase.com/docs/reference/api/v1-update-auth-service-config, read 2026-12-15). Template variables
// {{ .SiteURL }} and {{ .TokenHash }}: https://supabase.com/docs/guides/auth/auth-email-templates (read 2026-12-15).
// That page also says projects on the Free plan created on or after 2026-06-03 cannot edit email templates while using
// Supabase's built-in email service (the API answers "entitlement_required"); in that case this script still applies
// the other settings and tells you, and the default reset email keeps working in the browser that asked for it.
//
// BUILT, NOT YET RUN: no Supabase project existed when this was written. The Management API's base address
// (https://api.supabase.com) and bearer-token header are Supabase's long-standing convention but were not shown on the
// page cited above; if the first call fails, check that page and the dashboard setting by hand
// (Authentication, Sign In / Providers, "Allow new users to sign up").
import { pathToFileURL } from "node:url";

export function buildConfig({ siteUrl, skipTemplate }) {
  const body = { disable_signup: true, site_url: siteUrl, uri_allow_list: `${siteUrl}/reset-password` };
  if (!skipTemplate) {
    body.mailer_subjects_recovery = "Choose a new Resale Studio password";
    body.mailer_templates_recovery_content =
      `<h2>Choose a new password</h2>\n<p>Someone asked to reset the password for this Resale Studio sign-in. If that was you, use the button below. If not, ignore this email and nothing changes.</p>\n` +
      `<p><a href="{{ .SiteURL }}/reset-password?token_hash={{ .TokenHash }}&type=recovery">Choose a new password</a></p>`;
  }
  return body;
}

function parseArgs(argv) {
  const o = { ref: "", siteUrl: "", dryRun: false, skipTemplate: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--project-ref") o.ref = String(argv[++i] ?? "").trim();
    else if (a === "--site-url") o.siteUrl = String(argv[++i] ?? "").trim().replace(/\/+$/, "");
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--skip-template") o.skipTemplate = true;
    else throw new Error(`Unknown option ${a}`);
  }
  if (!/^[a-z0-9]{10,40}$/.test(o.ref)) throw new Error("--project-ref is required (the short id in the project's URL).");
  if (!/^https:\/\/[^\s/]+$/.test(o.siteUrl)) throw new Error("--site-url is required and must look like https://your-site.example (no path).");
  return o;
}

async function patch(ref, token, body) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/config/auth`, {
    method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, text: (await res.text()).slice(0, 400) };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const body = buildConfig(o);
  if (o.dryRun) { console.log(`Would PATCH project ${o.ref} auth settings with:\n${JSON.stringify(body, null, 2)}\nDry run: nothing was sent.`); return; }
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!token) throw new Error("SUPABASE_ACCESS_TOKEN is not set.");
  let r = await patch(o.ref, token, body);
  if (!r.ok && !o.skipTemplate && /entitlement|template/i.test(r.text)) {
    console.log(`The email template could not be changed on this plan (${r.status}). Applying the other settings without it.`);
    r = await patch(o.ref, token, buildConfig({ ...o, skipTemplate: true }));
    if (r.ok) console.log("Note: the reset email keeps Supabase's default link. It works when opened in the same browser that asked for it.");
  }
  if (!r.ok) throw new Error(`Supabase answered ${r.status}: ${r.text}\nNothing may have been changed. Set it by hand: dashboard, Authentication, Sign In / Providers, turn off "Allow new users to sign up".`);
  console.log(`Done for project ${o.ref}: public sign-ups are off, site URL and reset redirect are set.`);
  console.log(`Confirm in the dashboard (Authentication, Sign In / Providers): "Allow new users to sign up" shows off.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
