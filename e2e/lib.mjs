// Shared bits for the e2e scripts: the seeded ids, sign-in, and {placeholder} paths.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
/** The ids e2e/seed.ts wrote to e2e/.seed.json. Run `npx tsx e2e/seed.ts` first. */
export function seedIds() {
  const f = path.join(here, ".seed.json");
  if (!fs.existsSync(f)) throw new Error("e2e/.seed.json is missing: run `npx tsx e2e/seed.ts` against the dev database first.");
  return JSON.parse(fs.readFileSync(f, "utf8"));
}
/** Replace {name} in a path with the seeded id of that name. Unknown names are an error, never left in the path. */
export function fillPath(p, ids = seedIds()) {
  return p.replace(/\{(\w+)\}/g, (_, k) => { if (ids[k] === undefined) throw new Error(`no seeded id called ${k} (in ${p})`); return String(ids[k]); });
}
export const BASE = process.env.E2E_BASE ?? "http://localhost:3111";
export async function signIn(page, base = BASE, email = process.env.E2E_EMAIL ?? "owner@example.test", password = process.env.E2E_PASSWORD ?? "devpass") {
  await page.goto(base + "/login");
  await page.fill("input[name=email]", email);
  await page.fill("input[name=password]", password);
  await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30000 }), page.click("button[type=submit]")]);
}
