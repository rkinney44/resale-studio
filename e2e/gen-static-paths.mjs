// Writes e2e/static-paths.txt: every page of the last `next build` that has no [dynamic] part, for e2e/crawl.mjs.
// Pages a signed-in person is sent away from (sign-in, password reset, not invited) are left out.
// Dynamic pages are in e2e/dynamic-paths.txt with {seeded ids}. Usage: node e2e/gen-static-paths.mjs
import fs from "fs";
const manifest = JSON.parse(fs.readFileSync(new URL("../.next/server/app-paths-manifest.json", import.meta.url), "utf8"));
const SKIP = new Set(["/login", "/reset-password", "/not-invited", "/_not-found", "/_global-error", "/manifest.webmanifest"]);
const pages = Object.keys(manifest).filter((k) => k.endsWith("/page"))
  .map((k) => k.replace(/\/page$/, "").split("/").filter((s) => s && !/^\(.*\)$/.test(s)).join("/"))
  .map((p) => "/" + p).filter((p) => !p.includes("[") && !SKIP.has(p));
const out = [...new Set(pages)].sort();
fs.writeFileSync(new URL("./static-paths.txt", import.meta.url), out.join("\n") + "\n");
console.log(`${out.length} static pages -> e2e/static-paths.txt`);
