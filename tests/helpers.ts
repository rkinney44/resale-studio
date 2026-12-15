// Test harness: every test file gets its own fresh local Postgres database with the real migrations applied,
// and runs queries as real users under row level security.
import { execFileSync } from "child_process";
import path from "path";
import type { Tx } from "@/lib/db";

export type Role = "owner" | "partner" | "inventory_assistant" | "photographer" | "fulfillment_assistant" | "accountant";

export async function testDb(name: string) {
  const root = path.resolve(__dirname, "..");
  const out = execFileSync(path.join(root, "scripts/localdb.sh"), [`rs_test_${name}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  process.env.DATABASE_URL = out.trim().split("\n").pop()!;
  process.env.AUTH_MODE = "local"; process.env.ALLOW_LOCAL_AUTH = "yes"; process.env.STORAGE_MODE = "local";
  process.env.LOCAL_STORAGE_DIR = `/tmp/resale-storage-test-${name}`;
  const { asUser, asService } = await import("@/lib/db");

  /** Create a team member. The first one created through the app becomes owner; here we insert directly. */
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
