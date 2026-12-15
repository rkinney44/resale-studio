#!/usr/bin/env node
// Runs before `next build` on Vercel only. Applies pending database migrations to the Supabase project this
// deployment is connected to, so the code and the database can never be out of step, and (once) creates the
// owner named in OWNER_EMAIL. Locally and in CI it does nothing.
//
// Connection details come from the environment variables that Supabase's Vercel integration keeps in sync
// (POSTGRES_URL_NON_POOLING), so no one has to copy a database password by hand. Nothing secret is printed.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Supabase's integration adds query parameters that are not Postgres settings; keep only sslmode. */
export function cleanDbUrl(raw) {
  try {
    const u = new URL(raw);
    const ssl = u.searchParams.get("sslmode");
    u.search = "";
    if (ssl) u.searchParams.set("sslmode", ssl);
    return u.toString();
  } catch { return raw; }
}

function run(script, args, env, { quiet = false } = {}) {
  const r = spawnSync(process.execPath, [path.join(here, script), ...args], { env: { ...process.env, ...env }, encoding: "utf8" });
  if (!quiet && r.stdout) process.stdout.write(r.stdout);
  if (!quiet && r.stderr) process.stderr.write(r.stderr);
  return r;
}

function main() {
  if (!process.env.VERCEL) return 0;
  if (process.env.DEPLOY_MIGRATE !== "1") { console.log("predeploy: DEPLOY_MIGRATE is not 1, skipping database steps"); return 0; }
  const raw = process.env.DATABASE_URL_DIRECT || process.env.POSTGRES_URL_NON_POOLING;
  if (!raw) { console.error("predeploy: no direct database connection is configured (POSTGRES_URL_NON_POOLING). Refusing to deploy code without its migrations."); return 1; }
  const DATABASE_URL = cleanDbUrl(raw);

  console.log(`predeploy: applying migrations (${process.env.VERCEL_ENV})`);
  const m = run("migrate.mjs", [], { DATABASE_URL });
  if (m.status !== 0) { console.error("predeploy: migrations failed; the build stops here so the old version keeps running."); return m.status ?? 1; }

  const email = (process.env.OWNER_EMAIL || "").trim();
  if (email) {
    // Output is discarded on purpose: build logs must never contain a sign-in link or password. The owner sets her
    // own password with "Forgot your password?" on the sign-in page.
    const p = run("provision-owner.mjs", ["--email", email, "--name", process.env.OWNER_NAME || ""], { DATABASE_URL }, { quiet: true });
    const text = `${p.stdout ?? ""}${p.stderr ?? ""}`;
    if (p.status === 0) console.log("predeploy: owner account is in place");
    else if (/already/i.test(text)) console.log("predeploy: an owner already exists, nothing to do");
    else { console.error("predeploy: could not create the owner account (details withheld from logs). The site still deploys."); }
  }
  // A second owner, added on purpose (for example a spouse who helps run the system). Same rules: no output kept.
  const extra = (process.env.SECOND_OWNER_EMAIL || "").trim();
  if (extra) {
    const p = run("provision-owner.mjs", ["--email", extra, "--name", process.env.SECOND_OWNER_NAME || "", "--add-second-owner"], { DATABASE_URL }, { quiet: true });
    console.log(p.status === 0 ? "predeploy: second owner account is in place" : "predeploy: could not create the second owner account (details withheld from logs). The site still deploys.");
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exit(main());
