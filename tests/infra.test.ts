// Production infrastructure: owner provisioning, no sign-up path, the public route list, environment separation,
// migration tracking, error log, health checks, notification delivery (email and push) and the time zone setting.
// Everything here runs against a real local Postgres. Outside services (Supabase, Resend, push services, Sentry) are
// NOT contacted: where a request would go out, a stand-in fetch records it so its exact shape can be checked.
import { execFileSync, spawnSync } from "child_process";
import { createDecipheriv, createECDH, createHmac } from "crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { testDb, testDbName, denied } from "./helpers";

const ROOT = path.resolve(__dirname, "..");
let t: Awaited<ReturnType<typeof testDb>>;
let team: typeof import("@/server/team");
let errors: typeof import("@/server/errors");
let deliver: typeof import("@/server/deliver");
let notify: typeof import("@/server/notify");
let envMod: typeof import("@/lib/env");
let checks: typeof import("@/app/api/health/checks");
let owner: string, partner: string, helper: string;
let dbUrl: string;

const b64u = (b: Buffer) => b.toString("base64url");
const node = (args: string[], env: Record<string, string> = {}) => spawnSync("node", args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

beforeAll(async () => {
  process.env.CRON_SECRET = "test-cron-secret-0123456789"; // read once, when the app's settings module first loads
  t = await testDb("infra");
  dbUrl = process.env.DATABASE_URL!;
  team = await import("@/server/team"); errors = await import("@/server/errors"); deliver = await import("@/server/deliver");
  notify = await import("@/server/notify"); envMod = await import("@/lib/env"); checks = await import("@/app/api/health/checks");
});

// ---------------------------------------------------------------------------------------------------------------
describe("owner provisioning (the first person to sign in is no longer the owner)", () => {
  let stranger: string;
  it("a signed-in stranger cannot become owner on an empty database", async () => {
    expect((await t.asService((tx) => tx`select count(*)::int as n from profiles`))[0].n).toBe(0);
    stranger = (await t.asService((tx) => tx`insert into auth.users(email) values ('stranger@example.test') returning id`))[0].id;
    // the old self-bootstrap is a no-op now: it reports "no role" and creates nothing
    const r = await t.asUser(stranger, (tx) => tx`select app.bootstrap_owner('stranger@example.test', 'stranger') as role`);
    expect(r[0].role).toBeNull();
    expect((await t.asService((tx) => tx`select count(*)::int as n from profiles`))[0].n).toBe(0);
    // the explicit provisioning function is not executable by a signed-in session, or by an anonymous one
    await expect(t.asUser(stranger, (tx) => tx`select app.provision_owner(${stranger}::uuid, 'stranger@example.test', 'x')`)).rejects.toThrow(/permission denied/);
    await expect(t.asUser(stranger, (tx) => tx`select app.provision_owner(${stranger}::uuid, 'stranger@example.test', 'x', true)`)).rejects.toThrow(/permission denied/);
    const priv = (await t.asService((tx) => tx`
      select has_function_privilege('authenticated', 'app.provision_owner(uuid, text, text)', 'execute') as a3,
             has_function_privilege('authenticated', 'app.provision_owner(uuid, text, text, boolean)', 'execute') as a4,
             has_function_privilege('anon', 'app.provision_owner(uuid, text, text)', 'execute') as n3,
             has_function_privilege('anon', 'app.provision_owner(uuid, text, text, boolean)', 'execute') as n4`))[0];
    expect(priv).toEqual({ a3: false, a4: false, n3: false, n4: false });
    // and they cannot write the team table directly either
    expect(await denied(t.asUser(stranger, (tx) => tx`insert into profiles(user_id, email, role, can_view_financials) values (${stranger}, 'stranger@example.test', 'owner', true) returning user_id`))).toBe(true);
    expect(await denied(t.asUser(stranger, (tx) => tx`select * from items`))).toBe(true);
    expect((await t.asService((tx) => tx`select count(*)::int as n from profiles`))[0].n).toBe(0);
  });

  it("even if a later blanket grant hands the function back, a signed-in session is still refused", async () => {
    // several migrations end with exactly this statement; scripts/migrate.mjs re-revokes afterwards, and the function itself refuses
    await t.asService((tx) => tx`grant execute on all functions in schema app to authenticated`);
    try {
      await expect(t.asUser(stranger, (tx) => tx`select app.provision_owner(${stranger}::uuid, 'stranger@example.test', 'x')`)).rejects.toThrow(/not available to signed-in sessions/);
      expect((await t.asService((tx) => tx`select count(*)::int as n from profiles`))[0].n).toBe(0);
    } finally {
      await t.asService((tx) => tx.unsafe(readFileSync(path.join(ROOT, "supabase/post-migrate.sql"), "utf8")));
    }
    expect((await t.asService((tx) => tx`select has_function_privilege('authenticated', 'app.provision_owner(uuid, text, text)', 'execute') as ok`))[0].ok).toBe(false);
  });

  it("the provisioning script creates the sign-in and the owner, prints a one-time password, and a second run refuses", async () => {
    const first = node(["scripts/provision-owner.mjs", "--local", "--email", "Kaitlyn@Example.test", "--name", "Kaitlyn"]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/Owner ready: kaitlyn@example\.test/);
    const password = /Temporary password[^\n]*\n\n\s+(\S+)/.exec(first.stdout)?.[1];
    expect(password?.length).toBe(24);
    const rows = await t.asService((tx) => tx`select user_id, email, display_name, role, can_view_financials, active from profiles`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: "kaitlyn@example.test", display_name: "Kaitlyn", role: "owner", can_view_financials: true, active: true });
    owner = rows[0].user_id;
    expect(await team.authAdmin.verifyPassword("kaitlyn@example.test", password!)).toBe(true);
    expect((await t.asUser(owner, (tx) => tx`select app.is_owner() as ok`))[0].ok).toBe(true);

    // second run: refuses, changes nothing, creates no stray sign-in
    const again = node(["scripts/provision-owner.mjs", "--local", "--email", "someone-else@example.test"]);
    expect(again.status).toBe(1);
    expect(again.stderr).toMatch(/Refused: an active owner already exists/);
    const same = node(["scripts/provision-owner.mjs", "--local", "--email", "kaitlyn@example.test"]);
    expect(same.status).toBe(1);
    expect((await t.asService((tx) => tx`select count(*)::int as n from profiles`))[0].n).toBe(1);
    expect((await t.asService((tx) => tx`select count(*)::int as n from auth.users where email = 'someone-else@example.test'`))[0].n).toBe(0);
    // the database function refuses on its own too, for a privileged caller that skips the script's check
    await expect(t.asService((tx) => tx`select app.provision_owner(${stranger}::uuid, 'stranger@example.test', 'x')`)).rejects.toThrow(/active owner already exists/);

    // adding a second owner is possible, but only when asked for explicitly
    const second = node(["scripts/provision-owner.mjs", "--local", "--email", "rob@example.test", "--add-second-owner"]);
    expect(second.status, second.stderr).toBe(0);
    expect((await t.asService((tx) => tx`select count(*)::int as n from profiles where role = 'owner' and active`))[0].n).toBe(2);
    // tidy up for the rest of the file: one owner, a partner and a helper
    await t.asService((tx) => tx`delete from profiles where email = 'rob@example.test'`);
    partner = await t.makeUser("partner", { fin: true }); helper = await t.makeUser("inventory_assistant");
  });

  it("refuses bad input without touching anything, and never needs a secret on the command line", () => {
    expect(node(["scripts/provision-owner.mjs", "--local", "--email", "not-an-email"]).status).toBe(1);
    const noDb = node(["scripts/provision-owner.mjs", "--local", "--email", "a@example.test"], { DATABASE_URL: "" });
    expect(noDb.status).toBe(1); expect(noDb.stderr).toMatch(/DATABASE_URL is not set/);
    const src = readFileSync(path.join(ROOT, "scripts/provision-owner.mjs"), "utf8");
    expect(src).not.toMatch(/--(secret|key|password|database-url)\b(?!-)/); // secrets come from the environment only
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("no sign-up path, and nothing public beyond the listed addresses", () => {
  const SRC = path.join(ROOT, "src");
  const files = () => walk(SRC).filter((f) => /\.(ts|tsx)$/.test(f));
  const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");

  it("only the team admin functions and the provisioning script can create a sign-in", () => {
    const CREATES = /auth\.admin\.createUser|\.admin\.createUser\(|\.auth\.signUp\(|signInAnonymously|signInWithOtp|inviteUserByEmail|generateLink\(|insert\s+into\s+auth\.users/i;
    const app = files().filter((f) => CREATES.test(readFileSync(f, "utf8"))).map(rel);
    expect(app).toEqual(["src/server/team.ts"]);
    const scripts = walk(path.join(ROOT, "scripts")).filter((f) => CREATES.test(readFileSync(f, "utf8"))).map(rel).sort();
    // provision-owner.mjs is the deployer's tool; dev-user.sh only ever talks to a local development database
    expect(scripts).toEqual(["scripts/dev-user.sh", "scripts/provision-owner.mjs"]);
    // and no page or route is a sign-up or registration screen
    expect(files().map(rel).filter((f) => /[\\/](page\.tsx|route\.ts)$/.test(f) && /sign-?up|register|registration|join/i.test(f))).toEqual([]);
    // team.ts only reaches createUser through authAdmin, and the action that calls it checks for the owner first
    const actions = readFileSync(path.join(SRC, "app/(app)/team/actions.ts"), "utf8");
    expect(actions.indexOf('Only the owner can add people')).toBeGreaterThan(-1);
    expect(actions.indexOf('Only the owner can add people')).toBeLessThan(actions.indexOf("authAdmin.createUser"));
  });

  /** src/app/(app)/inventory/[code]/page.tsx -> /inventory/x ; route groups in (parentheses) are not part of the address */
  const toUrl = (f: string) => "/" + path.relative(path.join(SRC, "app"), path.dirname(f)).split(path.sep).filter((s) => s && !/^\(.*\)$/.test(s)).map((s) => (s.startsWith("[") ? "x" : s)).join("/");

  it("the public address list is exactly: sign-in, password reset, health, deep health (secret), scheduled jobs (secret) and backups (owner or token)", () => {
    const routes = files().filter((f) => /[\\/](page\.tsx|route\.ts)$/.test(f)).map((f) => ({ file: rel(f), url: toUrl(f).replace(/\/$/, "") || "/" }));
    expect(routes.length).toBeGreaterThan(80);
    const open = routes.filter((r) => envMod.isPublicPath(r.url)).map((r) => r.url).sort();
    expect(open).toEqual(["/api/backup/runs", "/api/backup/runs/x", "/api/backup/runs/x/files-manifest", "/api/backup/runs/x/parts/x",
      "/api/cron/daily", "/api/cron/weekly", "/api/health", "/api/health/deep", "/login", "/reset-password"]);
    // near misses stay private
    for (const p of ["/", "/loginx", "/login/extra", "/api/health/client-error", "/api/healthz", "/api/cron", "/api/files/photos/x.jpg", "/api/upload", "/not-invited", "/reset-password/x", "/settings", "/api/push/subscribe", "/api/backup", "/api/backupx/runs"])
      expect(envMod.isPublicPath(p), p).toBe(false);
    expect(envMod.isPublicPath("/login/")).toBe(true);

    // every API route that is not public checks who is asking, itself or through the helper file it imports
    const GUARD = /\b(getCtx|requireUser|requireFin|requireAdmin)\b/;
    for (const r of routes.filter((x) => x.file.endsWith("route.ts") && !envMod.isPublicPath(x.url))) {
      const src = readFileSync(path.join(ROOT, r.file), "utf8");
      const helpers = [...src.matchAll(/from\s+"(\.\.?\/[^"]*_lib)"/g)].map((m) => readFileSync(path.join(ROOT, path.dirname(r.file), m[1] + ".ts"), "utf8")).join("\n");
      expect(GUARD.test(src) || GUARD.test(helpers), `${r.file} has no sign-in check`).toBe(true);
    }
    // the public handlers: scheduled jobs and deep health compare a secret; plain health returns no detail
    for (const f of ["src/app/api/cron/daily/route.ts", "src/app/api/cron/weekly/route.ts"]) expect(readFileSync(path.join(ROOT, f), "utf8")).toMatch(/handleCron\(req, "(daily|weekly)", env\.cronSecret/);
    expect(readFileSync(path.join(ROOT, "src/app/api/health/deep/route.ts"), "utf8")).toMatch(/sameSecret\(/);
    // every page inside the app frame sits under the layout that requires a team member
    expect(readFileSync(path.join(SRC, "app/(app)/layout.tsx"), "utf8")).toMatch(/await requireUser\(\)/);
    const outside = routes.filter((r) => r.file.endsWith("page.tsx") && !r.file.startsWith("src/app/(app)/")).map((r) => r.url).sort();
    expect(outside).toEqual(["/login", "/not-invited", "/reset-password"]);
  });

  it("the request gate sends signed-out visitors away from everything else, and tells search engines nothing", async () => {
    const { NextRequest } = await import("next/server");
    const { proxy } = await import("@/proxy");
    const go = (p: string, cookie?: string) => proxy(new NextRequest(`https://studio.example${p}`, cookie ? { headers: { cookie } } : undefined));
    for (const p of ["/", "/inventory", "/money", "/settings", "/team", "/not-invited"]) {
      const res = await go(p);
      expect(res.status, p).toBe(307);
      expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
    }
    for (const p of ["/api/files/documents/2026/x.pdf", "/api/data/export/complete", "/api/health/client-error", "/api/push/subscribe", "/api/upload"]) expect((await go(p)).status, p).toBe(401);
    for (const p of ["/login", "/reset-password", "/api/health", "/api/health/deep", "/api/cron/daily"]) expect((await go(p)).status, p).toBe(200); // passed through to the handler
    expect((await go("/inventory", "rs_session=anything")).status).toBe(200); // a session cookie gets past the gate; the page then verifies it
    const cfg = readFileSync(path.join(ROOT, "next.config.ts"), "utf8");
    expect(cfg).toMatch(/X-Robots-Tag", value: "noindex, nofollow, noarchive"/);
    expect(readFileSync(path.join(SRC, "app/layout.tsx"), "utf8")).toMatch(/robots: \{ index: false, follow: false \}/);
  });

  it("deep health needs the secret; plain health answers ok and nothing else", async () => {
    const health = await import("@/app/api/health/route");
    const res = await health.GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const deep = await import("@/app/api/health/deep/route");
    expect((await deep.GET(new Request("https://studio.example/api/health/deep"))).status).toBe(401);
    expect((await deep.GET(new Request("https://studio.example/api/health/deep", { headers: { authorization: "Bearer wrong" } }))).status).toBe(401);
    const ok = await deep.GET(new Request("https://studio.example/api/health/deep", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    const body = await ok.json();
    expect(body.checks.map((c: { name: string }) => c.name)).toEqual(["database", "migrations", "daily_job", "urgent_alerts", "errors_24h", "storage"]);
    expect(body.checks.find((c: { name: string }) => c.name === "database").state).toBe("ok");
    expect(body.checks.find((c: { name: string }) => c.name === "storage")).toMatchObject({ state: "ok", detail: "Wrote, read and deleted a test file." });
    expect(JSON.stringify(body)).not.toContain(process.env.CRON_SECRET!);
    expect(JSON.stringify(body)).not.toContain(dbUrl);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("environment settings", () => {
  it("uses Supabase's current key names and still accepts the legacy ones, with a warning", () => {
    const warnings: string[] = [];
    const now = envMod.resolveSupabaseKeys({ NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_x", SUPABASE_SECRET_KEY: "sb_secret_y", NEXT_PUBLIC_SUPABASE_ANON_KEY: "old-a", SUPABASE_SERVICE_ROLE_KEY: "old-s" }, (m) => warnings.push(m));
    expect(now).toEqual({ publishable: "sb_publishable_x", secret: "sb_secret_y", legacy: [] });
    expect(warnings).toEqual([]);
    const old = envMod.resolveSupabaseKeys({ NEXT_PUBLIC_SUPABASE_ANON_KEY: "old-a", SUPABASE_SERVICE_ROLE_KEY: "old-s" }, (m) => warnings.push(m));
    expect(old).toEqual({ publishable: "old-a", secret: "old-s", legacy: ["NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"] });
    expect(warnings).toHaveLength(2);
    expect(warnings.join(" ")).toMatch(/NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY/); expect(warnings.join(" ")).toMatch(/SUPABASE_SECRET_KEY/);
    expect(warnings.join(" ")).not.toMatch(/old-a|old-s/); // a warning never contains a key
    expect(envMod.resolveSupabaseKeys({}, (m) => warnings.push(m))).toEqual({ publishable: "", secret: "", legacy: [] });
    // nothing in the app reads the legacy names directly any more
    const direct = walk(path.join(ROOT, "src")).filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith(path.join("lib", "env.ts")) && /SUPABASE_ANON_KEY|SUPABASE_SERVICE_ROLE_KEY/.test(readFileSync(f, "utf8")));
    expect(direct.map((f) => path.relative(ROOT, f).split(path.sep).join("/"))).toEqual([]);
  });

  it("production and development never share data: a non-production run refuses the production project", () => {
    const prod = { PRODUCTION_PROJECT_REF: "prodrefabcdefghijklm", DATABASE_URL: "postgresql://postgres.prodrefabcdefghijklm:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres", NEXT_PUBLIC_SUPABASE_URL: "https://prodrefabcdefghijklm.supabase.co" };
    const dev = { PRODUCTION_PROJECT_REF: "prodrefabcdefghijklm", DATABASE_URL: "postgresql://postgres.devrefzyxwvutsrqponm:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres", NEXT_PUBLIC_SUPABASE_URL: "https://devrefzyxwvutsrqponm.supabase.co" };
    expect(envMod.environmentProblem({ ...prod, VERCEL: "1", VERCEL_ENV: "production" })).toBeNull();
    expect(envMod.environmentProblem({ ...dev, VERCEL: "1", VERCEL_ENV: "preview" })).toBeNull();
    expect(envMod.environmentProblem({ ...dev, VERCEL: "1", VERCEL_ENV: "development" })).toBeNull();
    expect(envMod.environmentProblem({ ...dev })).toBeNull(); // a developer's computer on the development project
    for (const VERCEL_ENV of ["preview", "development", undefined]) expect(envMod.environmentProblem({ ...prod, VERCEL_ENV }), String(VERCEL_ENV)).toMatch(/Refusing to start: this is not the production deployment/);
    // each way of pointing at production is caught on its own: pooler user name, direct host, or the Supabase address
    expect(envMod.environmentProblem({ ...dev, VERCEL_ENV: "preview", DATABASE_URL: "postgresql://postgres:pw@db.prodrefabcdefghijklm.supabase.co:5432/postgres" })).toMatch(/Refusing to start/);
    expect(envMod.environmentProblem({ ...dev, VERCEL_ENV: "preview", NEXT_PUBLIC_SUPABASE_URL: prod.NEXT_PUBLIC_SUPABASE_URL })).toMatch(/Refusing to start/);
    expect(envMod.environmentProblem({ ...dev, VERCEL_ENV: "preview", DATABASE_URL: prod.DATABASE_URL })).toMatch(/Refusing to start/);
    // the production deployment pointed at development is refused too
    expect(envMod.environmentProblem({ ...dev, VERCEL: "1", VERCEL_ENV: "production" })).toMatch(/do not point at the production project/);
    // on Vercel the guard cannot be skipped by leaving the variable out
    expect(envMod.environmentProblem({ VERCEL: "1", VERCEL_ENV: "preview", DATABASE_URL: dev.DATABASE_URL })).toMatch(/PRODUCTION_PROJECT_REF is not set/);
    expect(envMod.environmentProblem({ DATABASE_URL: "postgres://postgres@127.0.0.1:54329/resale_dev" })).toBeNull();
    // the message never includes the connection string or its password
    expect(envMod.environmentProblem({ ...prod, VERCEL_ENV: "preview" })).not.toMatch(/pw@|pooler/);
  });

  it(".env.example names every variable the app reads, with no values", () => {
    const example = readFileSync(path.join(ROOT, ".env.example"), "utf8");
    const used = new Set<string>();
    for (const f of [...walk(path.join(ROOT, "src")).filter((x) => /\.(ts|tsx)$/.test(x)), ...walk(path.join(ROOT, "scripts")).filter((x) => /\.mjs$/.test(x))])
      for (const m of readFileSync(f, "utf8").matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) used.add(m[1]);
    const ignore = new Set(["NODE_ENV", "NEXT_RUNTIME", "VERCEL", "VERCEL_ENV", "VERCEL_GIT_COMMIT_SHA", "VERCEL_PROJECT_PRODUCTION_URL", "SUPABASE_URL"]);
    const missing = [...used].filter((v) => !ignore.has(v) && !new RegExp(`^#?\\s*${v}=`, "m").test(example)).sort();
    expect(missing).toEqual([]);
    for (const line of example.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l))) {
      const [k, v] = [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)];
      if (!["AUTH_MODE", "STORAGE_BUCKET"].includes(k)) expect(v, k).toBe("");
    }
    expect(example).toMatch(/^NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$/m); expect(example).toMatch(/^SUPABASE_SECRET_KEY=$/m); expect(example).toMatch(/^PRODUCTION_PROJECT_REF=$/m);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("migration tracking (scripts/migrate.mjs)", () => {
  let admin: ReturnType<typeof postgres>;
  const made: string[] = [];
  const urlFor = (db: string) => { const u = new URL(dbUrl); u.pathname = `/${db}`; return u.toString(); };
  async function scratch(name: string) {
    const db = testDbName(`infra_${name}`);
    await admin.unsafe(`drop database if exists ${db}`); await admin.unsafe(`create database ${db}`);
    made.push(db);
    const sql = postgres(urlFor(db), { max: 1, prepare: false, onnotice: () => {} });
    await sql.unsafe(readFileSync(path.join(ROOT, "scripts/sql/local-auth-stub.sql"), "utf8"));
    return { db, sql, url: urlFor(db) };
  }
  function dir(files: Record<string, string>) {
    const d = mkdtempSync(path.join(os.tmpdir(), "rs-mig-"));
    for (const [k, v] of Object.entries(files)) writeFileSync(path.join(d, k), v);
    return d;
  }
  const FILES = { "0001_a.sql": "create table a (id int primary key);\ninsert into a values (1);", "0002_b.sql": "create table b (id int primary key, a_id int references a(id));\ninsert into b values (1, 1);" };
  let mig: typeof import("../scripts/migrate.mjs");
  const none = { postFile: null, storageFile: null };

  beforeAll(async () => { admin = postgres(urlFor("postgres"), { max: 1, prepare: false, onnotice: () => {} }); mig = await import("../scripts/migrate.mjs"); });
  afterAll(async () => { for (const db of made) await admin.unsafe(`drop database if exists ${db} with (force)`); await admin.end(); });

  it("the test databases themselves are built by it: every file is recorded once, and the record is not readable through the API roles", async () => {
    const onDisk = readdirSync(path.join(ROOT, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort();
    const rows = await t.asService((tx) => tx`select filename, checksum from schema_migrations order by filename`);
    expect(rows.map((r) => r.filename)).toEqual(onDisk);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.checksum))).toBe(true);
    await expect(t.asUser(owner, (tx) => tx`select * from schema_migrations`)).rejects.toThrow(/permission denied/);
    expect((await t.asService((tx) => tx`select tablename from pg_tables where schemaname = 'public' and not rowsecurity`)).map((r) => r.tablename)).toEqual([]);
    expect((await t.asService((tx) => tx`select table_name from information_schema.role_table_grants where grantee = 'anon' and table_schema = 'public'`)).length).toBe(0);
  });

  it("applies in file name order, records each file, and running again is a no-op", async () => {
    const { sql } = await scratch("apply");
    const d = dir(FILES);
    const first = await mig.migrate(sql, { dir: d, ...none });
    expect(first.ran).toEqual(["0001_a.sql", "0002_b.sql"]);
    expect((await sql`select filename, checksum from schema_migrations order by filename`).map((r) => [r.filename, r.checksum])).toEqual([["0001_a.sql", mig.checksum(FILES["0001_a.sql"])], ["0002_b.sql", mig.checksum(FILES["0002_b.sql"])]]);
    expect((await sql`select count(*)::int as n from b`)[0].n).toBe(1);
    const second = await mig.migrate(sql, { dir: d, ...none });
    expect(second.ran).toEqual([]);
    expect((await sql`select count(*)::int as n from a`)[0].n).toBe(1); // the insert did not run twice
    // a new file is picked up on the next run, and only that file runs
    writeFileSync(path.join(d, "0003_c.sql"), "alter table a add column note text;");
    expect((await mig.migrate(sql, { dir: d, ...none })).ran).toEqual(["0003_c.sql"]);
    // a line-ending change alone is not a "changed file"
    writeFileSync(path.join(d, "0001_a.sql"), FILES["0001_a.sql"].replace(/\n/g, "\r\n"));
    expect((await mig.migrate(sql, { dir: d, ...none })).ran).toEqual([]);
    await sql.end();
  });

  it("refuses to proceed when an applied file was edited, names it, and applies nothing", async () => {
    const { sql, url } = await scratch("changed");
    const d = dir(FILES);
    await mig.migrate(sql, { dir: d, ...none });
    writeFileSync(path.join(d, "0001_a.sql"), FILES["0001_a.sql"] + "\n-- edited after it ran");
    writeFileSync(path.join(d, "0003_c.sql"), "create table c (id int);");
    await expect(mig.migrate(sql, { dir: d, ...none })).rejects.toThrow(/already ran has been edited[\s\S]*0001_a\.sql[\s\S]*Nothing was changed/);
    expect((await sql`select to_regclass('public.c') is null as absent`)[0].absent).toBe(true);
    expect((await sql`select count(*)::int as n from schema_migrations`)[0].n).toBe(2);
    await expect(mig.migrate(sql, { dir: d, status: true, ...none })).rejects.toThrow(/0001_a\.sql/); // --status reports it too
    // the command line exits non-zero, prints the file name, and never prints the connection string
    const cli = node(["scripts/migrate.mjs", "--dir", d], { DATABASE_URL: url });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toMatch(/0001_a\.sql/);
    expect(cli.stdout + cli.stderr).not.toContain(url);
    await sql.end();
  });

  it("a failing file is rolled back whole and not recorded; earlier files stay; --status and --dry-run change nothing", async () => {
    const { sql, url } = await scratch("fail");
    const d = dir({ ...FILES, "0003_bad.sql": "create table c (id int);\ninsert into c values ('not a number');", "0004_d.sql": "create table d (id int);" });
    const dry = await mig.migrate(sql, { dir: d, dryRun: true, ...none });
    expect(dry.pending).toEqual(["0001_a.sql", "0002_b.sql", "0003_bad.sql", "0004_d.sql"]);
    expect((await sql`select to_regclass('public.schema_migrations') is null as absent, to_regclass('public.a') is null as a_absent`)[0]).toEqual({ absent: true, a_absent: true });
    await expect(mig.migrate(sql, { dir: d, ...none })).rejects.toThrow(/0003_bad\.sql failed and was rolled back/);
    expect((await sql`select filename from schema_migrations order by 1`).map((r) => r.filename)).toEqual(["0001_a.sql", "0002_b.sql"]);
    expect((await sql`select to_regclass('public.c') is null as c, to_regclass('public.d') is null as d`)[0]).toEqual({ c: true, d: true });
    const status = node(["scripts/migrate.mjs", "--status", "--dir", d], { DATABASE_URL: url });
    expect(status.status).toBe(0);
    expect(status.stdout).toMatch(/2 applied, 2 pending/); expect(status.stdout).toMatch(/pending: 0003_bad\.sql/);
    // fixed in place (it never applied, so editing it is allowed), the run completes
    writeFileSync(path.join(d, "0003_bad.sql"), "create table c (id int);");
    expect((await mig.migrate(sql, { dir: d, ...none })).ran).toEqual(["0003_bad.sql", "0004_d.sql"]);
    await sql.end();
  });

  it("--baseline marks files applied by hand without running them, and later files then apply normally", async () => {
    const { sql, url } = await scratch("baseline");
    // the state of a database that was set up by pasting files into an SQL editor: objects exist, no record
    await sql.unsafe(FILES["0001_a.sql"]); await sql.unsafe(FILES["0002_b.sql"]);
    const d = dir(FILES);
    // without a baseline the first file would fail (the table exists) and nothing would be recorded
    await expect(mig.migrate(sql, { dir: d, ...none })).rejects.toThrow(/0001_a\.sql failed/);
    const cli = node(["scripts/migrate.mjs", "--baseline", "--dir", d], { DATABASE_URL: url });
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toMatch(/2 file\(s\) marked as applied without running/);
    expect((await sql`select count(*)::int as n from a`)[0].n).toBe(1); // nothing ran a second time
    expect((await mig.migrate(sql, { dir: d, ...none })).ran).toEqual([]);
    writeFileSync(path.join(d, "0003_c.sql"), "create table c (id int);");
    expect((await mig.migrate(sql, { dir: d, ...none })).ran).toEqual(["0003_c.sql"]);
    // --baseline-through marks only up to the named file
    const two = await scratch("baseline2");
    await two.sql.unsafe(FILES["0001_a.sql"]);
    const r = await mig.migrate(two.sql, { dir: d, baselineThrough: "0001_a.sql", ...none });
    expect(r.marked).toEqual(["0001_a.sql"]);
    expect((await mig.migrate(two.sql, { dir: d, ...none })).ran).toEqual(["0002_b.sql", "0003_c.sql"]);
    await sql.end(); await two.sql.end();
  });

  it("after any run it re-asserts permissions, and re-runs the repeatable policy file when something new was applied", async () => {
    const { sql } = await scratch("post");
    const d = dir({
      "0001_a.sql": "create schema app; create function app.provision_owner(uuid, text, text) returns text language sql as 'select ''x''::text'; create table a (id int); grant execute on all functions in schema app to authenticated; grant select on a to anon;",
      "0900_rls_performance.sql": "create table if not exists runs (n int); insert into runs values (1);",
    });
    await mig.migrate(sql, { dir: d, storageFile: null });
    expect((await sql`select has_function_privilege('authenticated', 'app.provision_owner(uuid, text, text)', 'execute') as fn, has_table_privilege('anon', 'a', 'select') as tbl`)[0]).toEqual({ fn: false, tbl: false });
    expect((await sql`select count(*)::int as n from runs`)[0].n).toBe(1);
    writeFileSync(path.join(d, "0220_new.sql"), "create table n (id int);");
    const r = await mig.migrate(sql, { dir: d, storageFile: null });
    expect(r.ran).toEqual(["0220_new.sql"]); expect(r.repeated).toEqual(["0900_rls_performance.sql"]);
    expect((await sql`select count(*)::int as n from runs`)[0].n).toBe(2);
    expect((await mig.migrate(sql, { dir: d, storageFile: null })).repeated).toEqual([]); // nothing new: not repeated
    // storage.sql runs only where a "storage" schema exists (a Supabase project)
    const st = path.join(dir({}), "storage-test.sql"); writeFileSync(st, "insert into storage.buckets (id) values ('private') on conflict do nothing;");
    expect((await mig.migrate(sql, { dir: d, storageFile: st })).extras).not.toContain("storage-test.sql");
    await sql.unsafe("create schema storage; create table storage.buckets (id text primary key);");
    expect((await mig.migrate(sql, { dir: d, storageFile: st })).extras).toContain("storage-test.sql");
    expect((await sql`select id from storage.buckets`).map((x) => x.id)).toEqual(["private"]);
    await sql.end();
  });

  it("localdb.sh also works against an already-running server (the way CI uses it)", () => {
    // the server the tests already run on, reached through the standard PGHOST/PGPORT variables instead of being started
    const u = new URL(dbUrl); const ext = testDbName("infra_ext");
    const out = execFileSync(path.join(ROOT, "scripts/localdb.sh"), [ext], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PGHOST: u.hostname, PGPORT: u.port, PGUSER: decodeURIComponent(u.username) || "postgres", ...(u.password ? { PGPASSWORD: decodeURIComponent(u.password) } : {}) } });
    made.push(ext);
    expect(out.trim().split("\n").pop()).toBe(`postgres://${decodeURIComponent(u.username)}${u.password ? `:${decodeURIComponent(u.password)}` : ""}@${u.hostname}:${u.port}/${ext}`);
  });

  it("the build-time manifest lists the same files and checksums the migration runner uses", async () => {
    const gen = await import("../scripts/gen-migration-manifest.mjs");
    const m = gen.buildManifest();
    expect(m.migrations.map((x: { filename: string }) => x.filename)).toEqual(readdirSync(path.join(ROOT, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort());
    expect((await t.asService((tx) => checks.migrationCheck(tx, m))).state).toBe("ok");
    expect(JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts.prebuild).toContain("node scripts/gen-migration-manifest.mjs");
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("health checks", () => {
  it("says when the database is behind, different from, or ahead of the build", async () => {
    const rows = await t.asService((tx) => tx`select filename, checksum from schema_migrations order by filename`);
    const built = { migrations: rows.map((r) => ({ filename: r.filename as string, checksum: r.checksum as string })) };
    expect(await t.asService((tx) => checks.migrationCheck(tx, built))).toMatchObject({ state: "ok" });
    const behind = await t.asService((tx) => checks.migrationCheck(tx, { migrations: [...built.migrations, { filename: "9999_future.sql", checksum: "x" }] }));
    expect(behind).toMatchObject({ state: "fail" }); expect(behind.detail).toMatch(/9999_future\.sql/);
    const changed = await t.asService((tx) => checks.migrationCheck(tx, { migrations: built.migrations.map((m, i) => (i === 0 ? { ...m, checksum: "different" } : m)) }));
    expect(changed).toMatchObject({ state: "fail" }); expect(changed.detail).toMatch(/different contents/);
    expect(await t.asService((tx) => checks.migrationCheck(tx, { migrations: built.migrations.slice(1) }))).toMatchObject({ state: "warn" });
  });
  it("tracks the daily job's heartbeat", async () => {
    expect(checks.cronCheck({})).toMatchObject({ state: "warn" });
    await t.asService((tx) => errors.recordHeartbeat(tx, "daily"));
    await t.asService((tx) => errors.recordHeartbeat(tx, "weekly"));
    const beats = await t.asService((tx) => errors.getHeartbeats(tx));
    expect(Object.keys(beats).sort()).toEqual(["daily", "weekly"]);
    expect(checks.cronCheck(beats)).toMatchObject({ state: "ok" });
    expect(checks.cronCheck(beats, new Date(Date.now() + 27 * 3600000))).toMatchObject({ state: "fail" });
    await expect(t.asService((tx) => errors.recordHeartbeat(tx, "Bad Name"))).rejects.toThrow();
    expect(checks.sameSecret("Bearer abc", "Bearer abc")).toBe(true); expect(checks.sameSecret("Bearer abd", "Bearer abc")).toBe(false); expect(checks.sameSecret("", "Bearer abc")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("error log", () => {
  const reset = () => { (globalThis as unknown as { __rsErrWindow?: unknown }).__rsErrWindow = undefined; };
  const none = { sentryDsn: "", alertEmail: "", resendKey: "", emailFrom: "" };

  it("stores an error once per hour with a count, trimmed and with secrets blanked", async () => {
    reset();
    const stack = "Error: boom\n" + Array.from({ length: 60 }, (_, i) => `    at fn${i} (/var/task/file.js:${i}:1)`).join("\n");
    const a = await errors.recordError({ source: "server", message: "connect failed postgresql://postgres.abc:SuperSecret1@host:6543/postgres with key sb_secret_abcdefghijklmnop", digest: "d-1234", stack, route: "/inventory/[code]?q=private+search", method: "get" }, none);
    expect(a).toMatchObject({ stored: true, count: 1, isNew: true });
    const b = await errors.recordError({ source: "server", message: "connect failed again", digest: "d-1234", route: "/inventory/[code]" }, none);
    expect(b).toMatchObject({ stored: true, count: 2, isNew: false });
    const row = (await t.asService((tx) => tx`select * from error_log where digest = 'd-1234'`))[0];
    expect(row.message).toBe("connect failed postgresql://[hidden]@host:6543/postgres with key sb_secret_[hidden]");
    expect(row.route).toBe("/inventory/[code]"); expect(row.method).toBe("GET"); expect(row.count).toBe(2);
    expect(row.stack.split("\n").length).toBe(25);
    expect(JSON.stringify(row)).not.toMatch(/SuperSecret1|abcdefghijklmnop|private\+search/);
    // framework control flow (redirects, not-found) is not an error
    expect(await errors.recordError({ source: "server", message: "NEXT_REDIRECT", digest: "NEXT_REDIRECT;replace;/login;307;" }, none)).toMatchObject({ stored: false });
    expect(errors.redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz and password=hunter2222 token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk12345")).not.toMatch(/hunter2222|abcdefghijklmnopqrstuvwxyz|eyJhbGci/);
    // an error with no digest gets a stable one, so repeats still collapse
    const x = await errors.recordError({ source: "client", message: "Cannot read properties of undefined", route: "/orders", userId: helper }, none);
    const y = await errors.recordError({ source: "client", message: "Cannot read properties of undefined", route: "/orders?tab=2", userId: helper }, none);
    expect(y).toMatchObject({ id: x.id, count: 2 });
  });

  it("is rate limited: a flood of different errors stops at the hourly cap, repeats still count, and it never throws", async () => {
    reset();
    await t.asService((tx) => tx`delete from error_log`);
    const results = [];
    for (let i = 0; i < errors.MAX_DISTINCT_PER_HOUR + 8; i++) { if (i % 50 === 0) reset(); results.push(await errors.recordError({ source: "server", message: `flood ${i}`, digest: `flood-${i}` }, none)); }
    expect(results.filter((r) => r.stored).length).toBe(errors.MAX_DISTINCT_PER_HOUR);
    expect(results[results.length - 1]).toMatchObject({ stored: false, reason: "too many different errors this hour" });
    expect((await t.asService((tx) => tx`select count(*)::int as n from error_log`))[0].n).toBe(errors.MAX_DISTINCT_PER_HOUR);
    expect(await errors.recordError({ source: "server", message: "flood 0", digest: "flood-0" }, none)).toMatchObject({ stored: true, count: 2 }); // a known one still counts
    // the per-server limit: beyond 60 writes a minute, nothing more touches the database
    reset();
    let dropped = 0;
    for (let i = 0; i < 70; i++) if ((await errors.recordError({ source: "server", message: "flood 1", digest: "flood-1" }, none)).reason === "rate limited on this server") dropped++;
    expect(dropped).toBe(10);
    // a broken database connection is swallowed, not thrown
    reset();
    expect(await errors.recordError({ source: "server", message: "x", digest: "dddd" }, { ...none, run: async () => { throw new Error("db down"); } })).toMatchObject({ stored: false, reason: "the error log itself failed" });
    await t.asService((tx) => tx`delete from error_log`);
    reset();
  });

  it("only the owner can read or clear it; nobody can write it from a browser session", async () => {
    await errors.recordError({ source: "server", message: "storage upload failed: bucket not found", digest: "own-1", route: "/photo/[code]" }, none);
    await errors.recordError({ source: "client", message: "x is not a function", digest: "own-2", route: "/orders/123", userId: helper }, none);
    const list = await t.asUser(owner, (tx) => errors.listProblems(tx));
    expect(list.map((p) => p.digest).sort()).toEqual(["own-1", "own-2"]);
    const photo = list.find((p) => p.digest === "own-1")!;
    expect(photo.title).toBe("Something failed in Photos"); expect(photo.advice).toMatch(/system check/); expect(photo.times).toBe(1);
    expect(list.find((p) => p.digest === "own-2")!.title).toBe("A screen in Orders stopped working");
    expect(await t.asUser(owner, (tx) => errors.errorCount24h(tx))).toBe(2);
    for (const who of [partner, helper]) {
      expect(await t.asUser(who, (tx) => errors.listProblems(tx)), who).toEqual([]);
      expect(await denied(t.asUser(who, (tx) => tx`delete from error_log returning id`))).toBe(true);
    }
    for (const who of [owner, partner, helper]) {
      expect(await denied(t.asUser(who, (tx) => tx`insert into error_log (message, digest) values ('forged', 'forged') returning id`))).toBe(true);
      expect(await denied(t.asUser(who, (tx) => tx`update error_log set message = 'edited' returning id`))).toBe(true);
    }
    expect(await t.asUser(owner, (tx) => errors.clearProblems(tx))).toBe(2);
  });

  it("optionally forwards a new error to Sentry in the documented envelope form, and emails the maintainer at most once per distinct error per hour", async () => {
    reset();
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init: init! }); return new Response(JSON.stringify({ id: "x" }), { status: 200 }); }) as typeof fetch;
    const opts = { sentryDsn: "https://abc123publickey@o123.ingest.example.io/4500001", alertEmail: "rob@example.test", resendKey: "re_test_key_000000000000", emailFrom: "Studio <alerts@example.test>", fetch: fake, release: "abcdef1234567", environment: "production" };
    const first = await errors.recordError({ source: "server", message: "sale could not be saved", digest: "fw-1", route: "/sales/new", method: "POST", stack: "Error: sale could not be saved\n    at save (x.js:1:1)" }, opts);
    expect(first).toMatchObject({ stored: true, isNew: true, forwarded: true, alerted: true });
    const sentry = calls.find((c) => c.url.includes("/envelope/"))!;
    expect(sentry.url).toBe("https://o123.ingest.example.io/api/4500001/envelope/");
    expect((sentry.init.headers as Record<string, string>)["Content-Type"]).toBe("application/x-sentry-envelope");
    const lines = String(sentry.init.body).split("\n");
    const head = JSON.parse(lines[0]), item = JSON.parse(lines[1]), event = JSON.parse(lines[2]);
    expect(head.dsn).toBe(opts.sentryDsn); expect(head.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(item).toMatchObject({ type: "event", length: Buffer.byteLength(lines[2]) });
    expect(event).toMatchObject({ event_id: head.event_id, platform: "node", level: "error", message: "sale could not be saved", release: "abcdef1234567", environment: "production", transaction: "/sales/new" });
    const mail = calls.find((c) => c.url === "https://api.resend.com/emails")!;
    expect((mail.init.headers as Record<string, string>).Authorization).toBe("Bearer re_test_key_000000000000");
    expect(JSON.parse(String(mail.init.body))).toMatchObject({ from: "Studio <alerts@example.test>", to: ["rob@example.test"] });
    // the same error again in the same hour: counted, but nothing more is sent anywhere
    const n = calls.length;
    expect(await errors.recordError({ source: "server", message: "sale could not be saved", digest: "fw-1" }, opts)).toMatchObject({ stored: true, isNew: false, count: 2 });
    expect(calls.length).toBe(n);
    // many different new errors: alert emails stop at the hourly cap
    for (let i = 0; i < errors.MAX_ALERTS_PER_HOUR + 3; i++) await errors.recordError({ source: "server", message: `distinct ${i}`, digest: `cap-${i}` }, opts);
    expect(calls.filter((c) => c.url === "https://api.resend.com/emails").length).toBe(errors.MAX_ALERTS_PER_HOUR);
    expect((await t.asService((tx) => tx`select count(*)::int as n from error_log where alerted_at is not null`))[0].n).toBe(errors.MAX_ALERTS_PER_HOUR);
    // an outside service that is down does not stop the error from being stored
    const down = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
    expect(await errors.recordError({ source: "server", message: "while sentry is down", digest: "fw-down" }, { ...opts, alertEmail: "", fetch: down })).toMatchObject({ stored: true, forwarded: false });
    expect(errors.sentryEndpoint("not a dsn")).toBeNull();
    await t.asService((tx) => tx`delete from error_log`);
  });

  it("the client error address needs a signed-in team member and refuses large bodies", () => {
    const src = readFileSync(path.join(ROOT, "src/app/api/health/client-error/route.ts"), "utf8");
    expect(src.indexOf("getCtx()")).toBeLessThan(src.indexOf("req.text()"));           // who is asking is settled before the body is read
    expect(src).toMatch(/status: 401/); expect(src).toMatch(/status: 413/); expect(src).toMatch(/MAX_BYTES = 8 \* 1024/);
    expect(envMod.isPublicPath("/api/health/client-error")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("notification delivery", () => {
  const CFG = { resendKey: "re_test_key_000000000000", emailFrom: "Resale Studio <alerts@example.test>", appUrl: "https://studio.example", vapidPublicKey: "", vapidPrivateKey: "", vapidSubject: "" };
  type Call = { url: string; init: RequestInit };
  const recorder = (status: number | (() => number) = 200) => {
    const calls: Call[] = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init: init! }); const s = typeof status === "function" ? status() : status; return new Response(s < 300 ? JSON.stringify({ id: "email-id-1" }) : "nope", { status: s }); }) as typeof fetch;
    return { calls, f };
  };
  const notice = (kind: string, title: string, extra: { urgent?: boolean; ago?: string } = {}) => t.asService(async (tx) =>
    (await tx`insert into notifications (kind, title, body, link, dedupe_key, urgent, created_at) values (${kind}, ${title}, 'Take those listings down so nothing sells twice.', '/work', ${`test:${Math.random()}`}, ${!!extra.urgent}, now() - ${extra.ago ?? "0 seconds"}::interval) returning id`)[0].id as string);

  it("RFC 8291: the push encryption reproduces the standard's own worked example byte for byte", () => {
    // values copied from RFC 8291 section 5 and appendix A (https://www.rfc-editor.org/rfc/rfc8291.txt)
    const plaintext = Buffer.from("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24", "base64url");
    expect(plaintext.toString()).toBe("When I grow up, I want to be a watermelon");
    const uaPublic = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const out = deliver.encryptPush(plaintext, uaPublic, "BTBZMqHH6r4Tts7J_aSIgg", { salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"), privateKey: Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url") });
    expect(b64u(out)).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
    expect(out.length).toBe(86 + 42 + 16); // the RFC's 86-octet header, the padded plaintext, and the 16-octet tag
    expect(() => deliver.encryptPush(plaintext, "AAAA", "BTBZMqHH6r4Tts7J_aSIgg")).toThrow(/bad subscription keys/);
  });

  /** What a phone does with a pushed message (RFC 8291 from the receiving side), so a random-key message can be checked too. */
  function decryptPush(body: Buffer, ua: ReturnType<typeof createECDH>, auth: Buffer): string {
    const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
    const hmac = (k: Buffer, d: Buffer) => createHmac("sha256", k).update(d).digest();
    const ikm = hmac(hmac(auth, ua.computeSecret(asPublic)), Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic, Buffer.from([1])]));
    const prk = hmac(salt, ikm);
    const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
    const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
    const d = createDecipheriv("aes-128-gcm", cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    expect(plain[plain.length - 1]).toBe(2);
    return plain.subarray(0, plain.length - 1).toString("utf8");
  }
  const vapid = () => { const e = createECDH("prime256v1"); e.generateKeys(); return { vapidPublicKey: b64u(e.getPublicKey()), vapidPrivateKey: b64u(Buffer.concat([Buffer.alloc(32 - e.getPrivateKey().length), e.getPrivateKey()])), vapidSubject: "mailto:rob@example.test" }; };

  it("RFC 8292: the VAPID header carries an ES256 token signed by the site's key for that push service only", async () => {
    const v = vapid();
    const header = await deliver.vapidAuthorization("https://web.push.apple.com/QGxxxxxxxx", v, new Date("2026-12-15T12:00:00Z"));
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(header)!;
    expect(m[2]).toBe(v.vapidPublicKey);
    const pub = Buffer.from(v.vapidPublicKey, "base64url");
    const key = await importJWK({ kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, "ES256");
    const { payload, protectedHeader } = await jwtVerify(m[1], key, { currentDate: new Date("2026-12-15T12:00:01Z") });
    expect(protectedHeader).toMatchObject({ alg: "ES256", typ: "JWT" });
    expect(payload).toMatchObject({ aud: "https://web.push.apple.com", sub: "mailto:rob@example.test" });
    expect(payload.exp! - Math.floor(new Date("2026-12-15T12:00:00Z").getTime() / 1000)).toBeLessThanOrEqual(24 * 3600); // the standard's limit
    const other = vapid(); const otherPub = Buffer.from(other.vapidPublicKey, "base64url");
    await expect(jwtVerify(m[1], await importJWK({ kty: "EC", crv: "P-256", x: b64u(otherPub.subarray(1, 33)), y: b64u(otherPub.subarray(33)) }, "ES256"), { currentDate: new Date("2026-12-15T12:00:01Z") })).rejects.toThrow();
    await expect(deliver.vapidAuthorization("https://web.push.apple.com/x", { ...v, vapidSubject: "rob" })).rejects.toThrow(/mailto/);
    expect(decodeProtectedHeader(m[1]).alg).toBe("ES256"); expect(decodeJwt(m[1]).aud).toBe("https://web.push.apple.com");
    // the key generator script prints keys in exactly this form
    const gen = node(["scripts/gen-vapid.mjs"]).stdout;
    const pk = /VAPID_PUBLIC_KEY=(\S+)/.exec(gen)![1], sk = /VAPID_PRIVATE_KEY=(\S+)/.exec(gen)![1];
    expect(Buffer.from(pk, "base64url").length).toBe(65); expect(Buffer.from(sk, "base64url").length).toBe(32);
    await expect(deliver.vapidAuthorization("https://fcm.googleapis.com/fcm/send/x", { vapidPublicKey: pk, vapidPrivateKey: sk, vapidSubject: "mailto:a@example.test" })).resolves.toMatch(/^vapid t=/);
  });

  it("with nothing connected, nothing is queued or sent, and the screens can say so", async () => {
    expect(deliver.emailConnected({ resendKey: "", emailFrom: "" })).toBe(false); expect(deliver.pushConnected({})).toBe(false);
    await notice("sold_elsewhere", "1 sold item still listed somewhere else");
    const { calls, f } = recorder();
    expect(await deliver.deliverPending(t.asService, { fetch: f, config: { ...CFG, resendKey: "", emailFrom: "" } })).toEqual({ queued: 0, sent: 0, retrying: 0, failed: 0, channels: [] });
    expect(await deliver.deliverIfDue()).toBeNull();
    expect(calls).toEqual([]);
    expect((await t.asService((tx) => tx`select count(*)::int as n from notification_deliveries`))[0].n).toBe(0);
    await expect(t.asUser(owner, (tx) => deliver.sendTest(tx, owner, "email", { fetch: f, config: { ...CFG, resendKey: "" } }))).rejects.toThrow(/Email isn't connected yet/);
    await expect(t.asUser(owner, (tx) => deliver.sendTest(tx, owner, "push", { fetch: f, config: CFG }))).rejects.toThrow(/Phone alerts aren't connected yet/);
    // connected but no address saved yet: still nothing
    expect((await deliver.deliverPending(t.asService, { fetch: f, config: CFG })).channels).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("defaults: the urgent double-selling warning is on for email, everything else is off; only owner and partner change it", async () => {
    const d = await t.asUser(owner, (tx) => deliver.getDeliveryPrefs(tx));
    expect(d.email.to).toBe(""); expect(d.email.since).toBeNull();
    expect(Object.entries(d.email.kinds).filter(([, on]) => on).map(([k]) => k)).toEqual(["sold_elsewhere"]);
    expect(Object.values(d.push.kinds).some(Boolean)).toBe(false);
    await expect(t.asUser(helper, (tx) => deliver.saveDeliveryPrefs(tx, { emailTo: "helper@example.test" }))).rejects.toThrow();
    await expect(t.asUser(owner, (tx) => deliver.saveDeliveryPrefs(tx, { emailTo: "not an address" }))).rejects.toThrow(/full email address/);
    const saved = await t.asUser(owner, (tx) => deliver.saveDeliveryPrefs(tx, { emailTo: " Kaitlyn@Example.test " }));
    expect(saved.email.to).toBe("kaitlyn@example.test"); expect(saved.email.since).not.toBeNull();
    expect(saved.email.kinds.sold_elsewhere).toBe(true); expect(saved.email.kinds.daily_summary).toBe(false);
    // stored under settings key "notifications" as email/push sub-objects, next to the in-app switches, which are untouched
    const raw = (await t.asService((tx) => tx`select value from settings where key = 'notifications'`))[0].value;
    expect(raw.email).toMatchObject({ to: "kaitlyn@example.test", sold_elsewhere: true, aged: false }); expect(raw.push).toMatchObject({ sold_elsewhere: false });
    expect(raw.shipping_deadlines).toBe(true);
    // saving the in-app switches (which rewrites that whole settings value) does not lose the delivery choices
    await t.asUser(owner, (tx) => notify.savePrefs(tx, { aged: false }));
    const after = await t.asUser(owner, (tx) => deliver.getDeliveryPrefs(tx));
    expect(after.email).toEqual(saved.email);
    expect((await t.asUser(owner, (tx) => notify.getPrefs(tx))).aged).toBe(false);
  });

  it("emails only the kinds that are switched on, only notices newer than the switch, in Resend's request shape, and never twice", async () => {
    const old = await notice("sold_elsewhere", "from before email was switched on", { ago: "2 hours" });
    const urgent = await notice("sold_elsewhere", "2 sold items still listed somewhere else");
    const summary = await notice("daily_summary", "Your day at a glance");
    const { calls, f } = recorder();
    const r = await deliver.deliverPending(t.asService, { fetch: f, config: CFG });
    expect(r).toMatchObject({ sent: 1, retrying: 0, failed: 0, channels: ["email"] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.resend.com/emails"); expect(calls[0].init.method).toBe("POST");
    const h = calls[0].init.headers as Record<string, string>;
    expect(h.Authorization).toBe("Bearer re_test_key_000000000000"); expect(h["Content-Type"]).toBe("application/json"); expect(h["Idempotency-Key"]).toBe(`rs-notice-${urgent}-email`);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ from: "Resale Studio <alerts@example.test>", to: ["kaitlyn@example.test"], subject: "Act now: 2 sold items still listed somewhere else" });
    expect(body.text).toContain("Open it: https://studio.example/work"); expect(body.html).toContain('href="https://studio.example/work"');
    const rows = await t.asService((tx) => tx`select notification_id, channel, status, attempts, sent_at is not null as has_sent, last_error from notification_deliveries`);
    expect(rows).toEqual([expect.objectContaining({ notification_id: urgent, channel: "email", status: "sent", attempts: 1, has_sent: true, last_error: null })]);
    expect(rows.some((x) => x.notification_id === old || x.notification_id === summary)).toBe(false);
    // again, and three at once: nothing new goes out
    await deliver.deliverPending(t.asService, { fetch: f, config: CFG });
    await Promise.all([1, 2, 3].map(() => deliver.deliverPending(t.asService, { fetch: f, config: CFG })));
    expect(calls).toHaveLength(1);
    // the database itself refuses a second delivery row for the same notice and channel
    await expect(t.asService((tx) => tx`insert into notification_deliveries (notification_id, channel) values (${urgent}, 'email')`)).rejects.toThrow(/duplicate key/);
    // switching another kind on sends the NEXT one of that kind, not the one that already existed
    await t.asUser(owner, (tx) => deliver.saveDeliveryPrefs(tx, { email: { daily_summary: true } }));
    await deliver.deliverPending(t.asService, { fetch: f, config: CFG });
    expect(calls).toHaveLength(2); // the existing summary was created after the address was saved, so it now qualifies
    expect(JSON.parse(String(calls[1].init.body)).subject).toBe("Your day at a glance");
  });

  it("is safe to call concurrently: many callers, each notice sent exactly once", async () => {
    const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => notice("sold_elsewhere", `concurrent ${i}`)));
    const { calls, f } = recorder();
    const slow = (async (url: string | URL | Request, init?: RequestInit) => { await new Promise((r) => setTimeout(r, 15)); return f(url, init); }) as typeof fetch;
    const results = await Promise.all(Array.from({ length: 8 }, () => deliver.deliverPending(t.asService, { fetch: slow, config: CFG, limit: 4 })));
    await deliver.deliverPending(t.asService, { fetch: slow, config: CFG });
    await deliver.deliverPending(t.asService, { fetch: slow, config: CFG });
    const keys = calls.map((c) => (c.init.headers as Record<string, string>)["Idempotency-Key"]);
    expect(keys.sort()).toEqual(ids.map((id) => `rs-notice-${id}-email`).sort());
    expect(results.reduce((s, r) => s + r.sent, 0)).toBeLessThanOrEqual(6);
    expect((await t.asService((tx) => tx`select count(*)::int as n from notification_deliveries where notification_id in ${tx(ids)} and status = 'sent' and attempts = 1`))[0].n).toBe(6);
  });

  it("retries a temporary failure with a growing wait, gives up after the limit, and does not retry a refusal", async () => {
    const id = await notice("sold_elsewhere", "retry me");
    const row = () => t.asService(async (tx) => (await tx`select status, attempts, last_error, extract(epoch from (next_attempt_at - now()))::int as wait from notification_deliveries where notification_id = ${id}`)[0]);
    const down = recorder(503);
    expect(await deliver.deliverPending(t.asService, { fetch: down.f, config: CFG })).toMatchObject({ sent: 0, retrying: 1, failed: 0 });
    let r = await row();
    expect(r).toMatchObject({ status: "pending", attempts: 1 }); expect(r.last_error).toMatch(/answered 503/);
    expect(r.wait).toBeGreaterThan(30); expect(r.wait).toBeLessThanOrEqual(60);        // first wait: 1 minute
    await deliver.deliverPending(t.asService, { fetch: down.f, config: CFG });             // not due yet: not tried
    expect(down.calls).toHaveLength(1);
    await t.asService((tx) => tx`update notification_deliveries set next_attempt_at = now() where notification_id = ${id}`);
    await deliver.deliverPending(t.asService, { fetch: down.f, config: CFG });
    r = await row();
    expect(r).toMatchObject({ status: "pending", attempts: 2 }); expect(r.wait).toBeGreaterThan(4 * 60); // second wait: 5 minutes
    // the service comes back: the retry succeeds, with the same idempotency key as every earlier try
    await t.asService((tx) => tx`update notification_deliveries set next_attempt_at = now() where notification_id = ${id}`);
    const up = recorder();
    expect(await deliver.deliverPending(t.asService, { fetch: up.f, config: CFG })).toMatchObject({ sent: 1 });
    expect(await row()).toMatchObject({ status: "sent", attempts: 3, last_error: null });
    expect(new Set([...down.calls, ...up.calls].map((c) => (c.init.headers as Record<string, string>)["Idempotency-Key"])).size).toBe(1);

    // gives up after MAX_ATTEMPTS
    const id2 = await notice("sold_elsewhere", "never arrives");
    for (let i = 0; i < deliver.MAX_ATTEMPTS + 2; i++) {
      await t.asService((tx) => tx`update notification_deliveries set next_attempt_at = now() where notification_id = ${id2}`);
      await deliver.deliverPending(t.asService, { fetch: down.f, config: CFG });
    }
    expect((await t.asService((tx) => tx`select status, attempts from notification_deliveries where notification_id = ${id2}`))[0]).toMatchObject({ status: "failed", attempts: deliver.MAX_ATTEMPTS });
    // a refusal (wrong key, sender not verified) is not retried: it would never work
    const id3 = await notice("sold_elsewhere", "refused");
    const refused = recorder(403);
    expect(await deliver.deliverPending(t.asService, { fetch: refused.f, config: CFG })).toMatchObject({ failed: 1, retrying: 0 });
    expect((await t.asService((tx) => tx`select status, attempts from notification_deliveries where notification_id = ${id3}`))[0]).toMatchObject({ status: "failed", attempts: 1 });
    // a claim left behind by a crashed server is picked up again for email after ten minutes
    const id4 = await notice("sold_elsewhere", "interrupted");
    await t.asService((tx) => tx`insert into notification_deliveries (notification_id, channel, status, attempts, claimed_at) values (${id4}, 'email', 'sending', 1, now() - interval '11 minutes')`);
    expect(await deliver.deliverPending(t.asService, { fetch: up.f, config: CFG })).toMatchObject({ sent: 1 });
    // failed urgent alerts are what the deep health check reports
    expect(await t.asService((tx) => deliver.undeliveredUrgent(tx))).toBe(2);
    await t.asService((tx) => tx`delete from notifications where id in ${tx([id2, id3])}`); // their delivery rows go with them
    expect(await t.asService((tx) => deliver.undeliveredUrgent(tx))).toBe(0);
  });

  it("works when handed an open transaction (the scheduled job's way), and 'send me a test' reports what the service said", async () => {
    const id = await notice("sold_elsewhere", "inside a transaction");
    const { calls, f } = recorder();
    const r = await t.asService((tx) => deliver.deliverPending(tx, { fetch: f, config: CFG }));
    expect(r.sent).toBe(1);
    expect((await t.asService((tx) => tx`select status from notification_deliveries where notification_id = ${id}`))[0].status).toBe("sent");
    expect(await t.asUser(owner, (tx) => deliver.sendTest(tx, owner, "email", { fetch: f, config: CFG }))).toMatch(/Sent to kaitlyn@example\.test/);
    expect(JSON.parse(String(calls[calls.length - 1].init.body)).subject).toBe("Test from Resale Studio");
    await expect(t.asUser(owner, (tx) => deliver.sendTest(tx, owner, "email", { fetch: recorder(422).f, config: CFG }))).rejects.toThrow(/wasn't accepted.*422/);
    const lines = await t.asUser(owner, (tx) => deliver.recentDeliveries(tx, 5));
    expect(lines[0]).toMatchObject({ channel: "email", status: "sent", title: "inside a transaction" });
    expect(await t.asUser(helper, (tx) => deliver.recentDeliveries(tx, 5))).toEqual([]); // helpers do not see the delivery log
  });

  it("push: devices are saved per person, messages are encrypted for that device, and a device that is gone is forgotten", async () => {
    const v = vapid(), cfg = { ...CFG, resendKey: "", emailFrom: "", ...v };
    const device = () => { const e = createECDH("prime256v1"); e.generateKeys(); const auth = Buffer.from(Array.from({ length: 16 }, (_, i) => i * 7 + 3)); return { e, auth, sub: { endpoint: `https://web.push.apple.com/${Math.random().toString(36).slice(2)}`, keys: { p256dh: b64u(e.getPublicKey()), auth: b64u(auth) } } }; };
    const phone = device(), tablet = device();
    // only real push services are accepted as an address, and the keys must be well formed
    for (const endpoint of ["http://web.push.apple.com/x", "https://evil.example/x", "https://localhost/x", "https://user@web.push.apple.com/x", "https://push.apple.com.evil.example/x"])
      await expect(t.asUser(owner, (tx) => deliver.savePushSubscription(tx, owner, { ...phone.sub, endpoint }))).rejects.toThrow(/wasn't recognized/);
    await expect(t.asUser(owner, (tx) => deliver.savePushSubscription(tx, owner, { endpoint: phone.sub.endpoint, keys: { p256dh: "AAAA", auth: "AAAA" } }))).rejects.toThrow(/incomplete/);
    await t.asUser(owner, (tx) => deliver.savePushSubscription(tx, owner, phone.sub, "iPhone"));
    await t.asUser(owner, (tx) => deliver.savePushSubscription(tx, owner, phone.sub, "iPhone")); // saving again is fine
    await t.asUser(partner, (tx) => deliver.savePushSubscription(tx, partner, tablet.sub, "iPad"));
    expect((await t.asUser(owner, (tx) => deliver.listPushSubscriptions(tx, owner))).map((d) => d.label)).toEqual(["iPhone"]);
    // each person sees and manages only their own devices, whatever they ask for
    expect((await t.asUser(partner, (tx) => tx`select user_id from push_subscriptions`)).map((x) => x.user_id)).toEqual([partner]);
    expect(await t.asUser(partner, (tx) => deliver.removePushSubscription(tx, owner, phone.sub.endpoint))).toBe(0);
    await expect(t.asUser(helper, (tx) => deliver.savePushSubscription(tx, owner, device().sub))).rejects.toThrow();

    await t.asUser(owner, (tx) => deliver.saveDeliveryPrefs(tx, { push: { sold_elsewhere: true } }));
    const id = await notice("sold_elsewhere", "Sold on Whatnot, still on eBay");
    const calls: Call[] = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init: init! }); return new Response(null, { status: String(url) === tablet.sub.endpoint ? 410 : 201 }); }) as typeof fetch;
    const r = await deliver.deliverPending(t.asService, { fetch: f, config: cfg });
    expect(r).toMatchObject({ sent: 1, channels: ["push"] });
    expect(calls.map((c) => c.url).sort()).toEqual([phone.sub.endpoint, tablet.sub.endpoint].sort());
    const toPhone = calls.find((c) => c.url === phone.sub.endpoint)!, h = toPhone.init.headers as Record<string, string>;
    expect(h["Content-Encoding"]).toBe("aes128gcm"); expect(h.TTL).toBe(String(6 * 3600)); expect(h.Urgency).toBe("high"); expect(h.Authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
    expect(h.Topic.length).toBeLessThanOrEqual(32);
    // what the phone would decrypt and show
    const shown = JSON.parse(decryptPush(Buffer.from(toPhone.init.body as Uint8Array), phone.e, phone.auth));
    expect(shown).toEqual({ title: "Sold on Whatnot, still on eBay", body: "Take those listings down so nothing sells twice.", url: "/work", tag: `n-${id}` });
    // the tablet's push service said "gone": that device is forgotten; the phone's is marked as working
    expect((await t.asService((tx) => tx`select label, last_ok_at is not null as ok from push_subscriptions order by label`))).toEqual([expect.objectContaining({ label: "iPhone", ok: true })]);
    expect((await t.asService((tx) => tx`select status from notification_deliveries where notification_id = ${id} and channel = 'push'`))[0].status).toBe("sent");
    await deliver.deliverPending(t.asService, { fetch: f, config: cfg });
    expect(calls).toHaveLength(2); // never a second time
    // a push that was interrupted mid-send is not sent again (it may have arrived)
    const id2 = await notice("sold_elsewhere", "interrupted push");
    await t.asService((tx) => tx`insert into notification_deliveries (notification_id, channel, status, attempts, claimed_at) values (${id2}, 'push', 'sending', 1, now() - interval '11 minutes')`);
    await deliver.deliverPending(t.asService, { fetch: f, config: cfg });
    expect((await t.asService((tx) => tx`select status, last_error from notification_deliveries where notification_id = ${id2}`))[0]).toMatchObject({ status: "failed", last_error: expect.stringMatching(/Not retried/) });
    expect(calls).toHaveLength(2);
    expect(await t.asUser(owner, (tx) => deliver.sendTest(tx, owner, "push", { fetch: f, config: cfg }))).toMatch(/Sent to 1 of your device/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe("time zone setting", () => {
  it("the owner sets it in one place and SQL 'today' follows; partners, helpers and bad names are refused", async () => {
    expect((await t.asUser(owner, (tx) => team.getStudioSettings(tx))).business.timezone).toBe("America/Chicago");
    await t.asUser(owner, (tx) => team.saveTimeZone(tx, "Pacific/Honolulu"));
    const s = await t.asUser(helper, (tx) => team.getStudioSettings(tx));
    expect(s.business.timezone).toBe("Pacific/Honolulu");
    expect(s.business.name).toBe("Resale Studio"); // other business fields are kept
    const r = (await t.asUser(owner, (tx) => tx`select app.tz() as tz, app.today() as today, (now() at time zone 'Pacific/Honolulu')::date as expect`))[0];
    expect(r.tz).toBe("Pacific/Honolulu"); expect(String(r.today)).toBe(String(r.expect));
    await expect(t.asUser(partner, (tx) => team.saveTimeZone(tx, "America/New_York"))).rejects.toThrow(/Only the owner/);
    await expect(t.asUser(helper, (tx) => team.saveTimeZone(tx, "America/New_York"))).rejects.toThrow();
    for (const bad of ["Mars/Olympus", "", "America/Chicago'; drop table items; --"]) await expect(t.asUser(owner, (tx) => team.saveTimeZone(tx, bad))).rejects.toThrow(/Choose a time zone/);
    expect((await t.asUser(owner, (tx) => tx`select app.tz() as tz`))[0].tz).toBe("Pacific/Honolulu");
    // every zone offered on screen is one the database and the runtime both accept
    for (const z of team.TIMEZONES.flatMap((g) => g.zones)) {
      expect(team.isTimeZone(z.id), z.id).toBe(true);
      expect((await t.asService((tx) => tx`select now() at time zone ${z.id} is not null as ok`))[0].ok).toBe(true);
    }
    expect(team.TIMEZONES[0].group).toBe("United States");
    // the app's own date formatting follows the same setting once a request has read it
    const time = await import("@/lib/time");
    time.setTz("Pacific/Honolulu");
    expect(time.fmtDateTime(new Date("2026-12-16T03:30:00Z"))).toBe("Dec 15, 5:30 PM");
    time.setTz("America/Chicago");
    expect(time.fmtDateTime(new Date("2026-12-16T03:30:00Z"))).toBe("Dec 15, 9:30 PM");
    await t.asUser(owner, (tx) => team.saveTimeZone(tx, "America/Chicago"));
    // screens this module owns no longer format dates with the server's own clock
    for (const f of walk(path.join(ROOT, "src/app/(app)/team")).concat(walk(path.join(ROOT, "src/app/(app)/settings")), [path.join(ROOT, "src/server/team.ts")]))
      expect(readFileSync(f, "utf8"), f).not.toMatch(/toLocaleDateString|toLocaleString|toLocaleTimeString|toISOString\(\)\.slice\(0, ?10\)|current_date/);
  });
});
