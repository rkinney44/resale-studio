// Test harness: every test file gets its own fresh local Postgres database with the real migrations applied,
// and runs queries as real users under row level security.
import { execFileSync } from "child_process";
import { rmSync } from "fs";
import path from "path";
import type { Tx } from "@/lib/db";

export type Role = "owner" | "partner" | "inventory_assistant" | "photographer" | "fulfillment_assistant" | "accountant";

/**
 * Two runs of the suite at the same time (two people, two agents, CI beside a laptop) must not share databases, so
 * every name carries a suffix that is unique to this process: RS_TEST_DB_SUFFIX when set, otherwise the process id.
 */
export const DB_SUFFIX = `_${(process.env.RS_TEST_DB_SUFFIX ?? String(process.pid)).replace(/[^a-zA-Z0-9]/g, "") || process.pid}`;
/** The real database name for a short test name: rs_test_<name>_<suffix>. */
export const testDbName = (name: string) => `rs_test_${name}${DB_SUFFIX}`;
/** The local storage folder testDb(name) points the app at. */
export const testStorageDir = (name: string) => `/tmp/resale-storage-test-${name}${DB_SUFFIX}`;

const root = path.resolve(__dirname, "..");
const reg = globalThis as unknown as { __rsTestDbs?: Set<string>; __rsTestDirs?: Set<string>; __sql?: { end: (o?: { timeout?: number }) => Promise<void> } };
/** Create (or recreate) a migrated database by its full name and remember it so it is dropped when the file ends. Returns its connection string. */
export function createDb(db: string): string {
  (reg.__rsTestDbs ??= new Set()).add(db);
  return execFileSync(path.join(root, "scripts/localdb.sh"), [db], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").pop()!;
}
/** Remember a database made some other way, so it is dropped with the rest. */
export function dropLater(db: string): void { (reg.__rsTestDbs ??= new Set()).add(db); }
/** Called once per test file by tests/setup.ts after the last test: closes the app's connections and drops what this file made. */
export async function dropTestDbs(): Promise<void> {
  const dbs = [...(reg.__rsTestDbs ?? [])];
  reg.__rsTestDbs?.clear();
  try { await reg.__sql?.end({ timeout: 5 }); } catch { /* already closed */ }
  reg.__sql = undefined;
  if (dbs.length && process.env.RS_KEEP_TEST_DBS !== "1") {
    try { execFileSync(path.join(root, "scripts/localdb.sh"), ["--drop", ...dbs], { stdio: "ignore" }); } catch { /* a leftover database is harmless; the next run uses another name */ }
  }
  for (const d of reg.__rsTestDirs ?? []) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  reg.__rsTestDirs?.clear();
}

export async function testDb(name: string) {
  process.env.DATABASE_URL = createDb(testDbName(name));
  process.env.AUTH_MODE = "local"; process.env.ALLOW_LOCAL_AUTH = "yes"; process.env.STORAGE_MODE = "local";
  process.env.LOCAL_STORAGE_DIR = testStorageDir(name);
  (reg.__rsTestDirs ??= new Set()).add(testStorageDir(name));
  const { asUser, asService } = await import("@/lib/db");

  /** Create a team member by inserting directly (in the app the owner is provisioned explicitly, see scripts/provision-owner.mjs). */
  async function makeUser(role: Role, opts: { fin?: boolean; active?: boolean } = {}): Promise<string> {
    return asService(async (tx) => {
      const email = `${role}-${Math.random().toString(36).slice(2, 8)}@example.test`;
      const id = (await tx`insert into auth.users(email) values (${email}) returning id`)[0].id as string;
      await tx`insert into profiles(user_id, email, display_name, role, can_view_financials, active)
               values (${id}, ${email}, ${role}, ${role}, ${opts.fin ?? (role === "owner" || role === "accountant")}, ${opts.active ?? true})`;
      return id;
    });
  }
  const as = <T,>(userId: string, fn: (tx: Tx) => Promise<T>) => asUser(userId, fn);
  return { asUser: as, asService, makeUser };
}

/** True if the promise rejects or resolves to zero rows: either way the user got nothing. */
export async function denied(p: Promise<unknown>): Promise<boolean> {
  try { const r = await p; return Array.isArray(r) ? r.length === 0 : (r as { count?: number })?.count === 0; } catch { return true; }
}
