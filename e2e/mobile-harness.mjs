// Shared helpers for e2e/mobile-scan.mjs and e2e/mobile-queue.mjs.
// These tests don't need the Next.js app running: they bundle the app's real client code (scanner, waiting-work queue,
// upload client, PendingWork chip) with esbuild into a plain page and serve it from a tiny local server. Only the three
// server actions the client calls are replaced by stand-ins that talk to that server (see mobile-harness-stubs.ts).
import { build } from "esbuild";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { promises as fs } from "fs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Bundle one entry file from e2e/ into a single browser script. */
export async function bundle(entry, { production = true } = {}) {
  const stubs = path.join(ROOT, "e2e/mobile-harness-stubs.ts");
  const result = await build({
    entryPoints: [path.join(ROOT, "e2e", entry)], bundle: true, write: false, format: "iife", platform: "browser", target: "es2022",
    jsx: "automatic", sourcemap: "inline", logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify(production ? "production" : "development"), "process.env.NEXT_PUBLIC_SW_DEV": '""' },
    plugins: [{
      name: "app-paths",
      setup(b) {
        // the three server-action modules the client code calls: stand-ins that use fetch against the harness server
        b.onResolve({ filter: /^@\/app\/\(app\)\/(photo|purchases)\/actions$|^@\/lib\/upload-actions$/ }, () => ({ path: stubs }));
        b.onResolve({ filter: /^\.\/actions$/ }, (a) => (a.importer.includes(`${path.sep}lib${path.sep}offline${path.sep}`) ? { path: stubs } : null));
        b.onResolve({ filter: /^@\// }, async (a) => {
          const base = path.join(ROOT, "src", a.path.slice(2));
          for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) { try { if ((await fs.stat(base + ext)).isFile()) return { path: base + ext }; } catch { /* next */ } }
          return null;
        });
        b.onResolve({ filter: /^next\/(link|navigation)$/ }, () => ({ path: stubs })); // not used by the code under test, but imported by neighbours
      },
    }],
  });
  return result.outputFiles[0].text;
}

export const page = (title, script) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui;margin:16px} video{max-width:100%} .h-0{height:0;overflow:hidden} .fixed{position:fixed} .inset-0{inset:0} .sr-only{position:absolute;left:-9999px}</style></head>
<body><div id="root"></div><script>${script.replace(/<\/script/g, "<\\/script")}</script></body></html>`;

/** A local server. `routes(req, res, url, body)` returns true when it handled the request. */
export async function serve(routes) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const url = new URL(req.url, "http://127.0.0.1");
        if (!(await routes(req, res, url, Buffer.concat(chunks)))) { res.writeHead(404); res.end("not found"); }
      } catch (e) { if (!res.headersSent) res.writeHead(500); res.end(String(e)); }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

/** Collects PASS / FAIL lines and sets the exit code. */
export function reporter(name) {
  let failed = 0, passed = 0;
  const check = (label, ok, detail = "") => { if (ok) { passed++; console.log(`PASS  ${label}${detail ? `  (${detail})` : ""}`); } else { failed++; console.log(`FAIL  ${label}${detail ? `  (${detail})` : ""}`); } return ok; };
  const done = () => { console.log(`\n${name}: ${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0; };
  return { check, done };
}

/** Pull the parts out of a multipart/form-data body (enough for these tests: text fields and one level of files). */
export function parseMultipart(contentType, body) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || "");
  if (!m) return { fields: {}, files: {} };
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  const fields = {}, files = {};
  let at = body.indexOf(boundary);
  while (at !== -1) {
    const next = body.indexOf(boundary, at + boundary.length);
    if (next === -1) break;
    const part = body.subarray(at + boundary.length + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    if (split !== -1) {
      const head = part.subarray(0, split).toString("utf8"), data = part.subarray(split + 4);
      const name = /name="([^"]*)"/.exec(head)?.[1] ?? "", filename = /filename="([^"]*)"/.exec(head)?.[1];
      if (filename !== undefined) files[name] = { filename, type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] ?? "", data };
      else fields[name] = data.toString("utf8");
    }
    at = next;
  }
  return { fields, files };
}
