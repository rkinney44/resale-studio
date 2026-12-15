// /api/backup is reachable without a sign-in cookie (src/lib/env.ts PUBLIC_PREFIXES) so the scheduled pull can use a
// backup token. That is only safe because every handler checks for the owner's session or a valid token itself.
// This file finds every handler under src/app/api/backup and calls it with: nothing, a malformed token, a well-formed
// wrong token, a signed-in helper, and finally the real token.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readdirSync, statSync } from "fs";
import path from "path";

const who = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/auth", () => ({ getCtx: async () => who.ctx, requireUser: async () => who.ctx }));
import { testDb } from "./helpers";

const ROOT = path.resolve(__dirname, "..");
const DIR = path.join(ROOT, "src/app/api/backup");
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const f = path.join(d, n); return statSync(f).isDirectory() ? walk(f) : [f]; });
const ROUTES = walk(DIR).filter((f) => f.endsWith("route.ts"));
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const ID = "00000000-0000-4000-8000-000000000000";

let t: Awaited<ReturnType<typeof testDb>>;
const handlers: { name: string; call: (headers: Record<string, string>) => Promise<Response> }[] = [];
let token = "";
let helper: string;

beforeAll(async () => {
  t = await testDb("backup_routes");
  const owner = await t.makeUser("owner");
  helper = await t.makeUser("inventory_assistant");
  const backup = await import("@/server/backup");
  token = (await t.asService((tx) => backup.createBackupToken(tx, owner))).token;
  for (const f of ROUTES) {
    const mod = (await import(f)) as Record<string, unknown>;
    const rel = path.relative(DIR, f);
    for (const m of METHODS) {
      const fn = mod[m] as ((req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined;
      if (typeof fn !== "function") continue;
      handlers.push({
        name: `${m} ${rel}`,
        call: (headers) => fn(new Request(`http://localhost/api/backup/x`, { method: m, headers }), { params: Promise.resolve({ id: ID, part: "0" }) }),
      });
    }
  }
});

describe("every /api/backup handler checks who is asking", () => {
  it("finds the handlers", () => {
    expect(ROUTES.length).toBeGreaterThanOrEqual(4);
    expect(handlers.map((h) => h.name).sort()).toEqual([
      "GET runs/[id]/files-manifest/route.ts", "GET runs/[id]/parts/[part]/route.ts", "GET runs/[id]/route.ts", "GET runs/route.ts", "POST runs/route.ts",
    ]);
  });
  it("refuses a request with neither an owner session nor a valid backup token", async () => {
    who.ctx = null;
    const bad: Record<string, string>[] = [{}, { authorization: "Bearer nope" }, { authorization: `Bearer rsb_${"x".repeat(43)}` }, { authorization: "Basic abc" }, { authorization: token }];
    for (const h of handlers) for (const headers of bad) {
      const r = await h.call(headers);
      expect(r.status, `${h.name} with ${JSON.stringify(headers)}`).toBe(401);
    }
  });
  it("refuses a signed-in helper", async () => {
    who.ctx = { userId: helper, profile: { role: "inventory_assistant" }, canFin: false, isAdmin: false };
    for (const h of handlers) expect((await h.call({})).status, h.name).toBe(403);
    who.ctx = null;
  });
  it("lets the real token in (and nothing else changes)", async () => {
    const list = handlers.find((h) => h.name === "GET runs/route.ts")!;
    const r = await list.call({ authorization: `Bearer ${token}` });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ runs: [] });
    // an unknown run with a valid token is simply not found
    const one = handlers.find((h) => h.name === "GET runs/[id]/route.ts")!;
    expect((await one.call({ authorization: `Bearer ${token}` })).status).toBe(404);
  });
});
