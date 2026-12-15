// Practice server: serves the app's real /api/backup route handlers over HTTP without starting the whole app.
// For practice restores on a developer machine and for the tests. Token sign-in only (there is no browser session here).
//
//   DATABASE_URL=postgres://postgres@127.0.0.1:54329/<db> STORAGE_MODE=local LOCAL_STORAGE_DIR=<dir> \
//     npx tsx tools/backup/local-serve.ts --port 4010 [--new-token]
//
// --new-token creates a backup token in that database and prints it once (the same thing the owner does on the
// Import & Export page). This is NOT how production is served: there, the same handlers run inside the deployed app.
import http from "http";
import { Readable } from "stream";

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

export async function backupServer(): Promise<http.Server> {
  const runs = await import("../../src/app/api/backup/runs/route");
  const one = await import("../../src/app/api/backup/runs/[id]/route");
  const part = await import("../../src/app/api/backup/runs/[id]/parts/[part]/route");
  const manifest = await import("../../src/app/api/backup/runs/[id]/files-manifest/route");
  const routes: { method: string; re: RegExp; keys: string[]; fn: Handler }[] = [
    { method: "GET", re: /^\/api\/backup\/runs$/, keys: [], fn: runs.GET as Handler },
    { method: "POST", re: /^\/api\/backup\/runs$/, keys: [], fn: runs.POST as Handler },
    { method: "GET", re: /^\/api\/backup\/runs\/([^/]+)$/, keys: ["id"], fn: one.GET as Handler },
    { method: "GET", re: /^\/api\/backup\/runs\/([^/]+)\/parts\/([^/]+)$/, keys: ["id", "part"], fn: part.GET as Handler },
    { method: "GET", re: /^\/api\/backup\/runs\/([^/]+)\/files-manifest$/, keys: ["id"], fn: manifest.GET as Handler },
  ];
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!req.headers.authorization) { res.writeHead(401).end("This practice server only accepts the backup token."); return; }
      for (const r of routes) {
        const m = req.method === r.method ? url.pathname.match(r.re) : null;
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const out = await r.fn(new Request(url, { method: req.method, headers: { authorization: String(req.headers.authorization) } }), { params: Promise.resolve(params) });
        res.writeHead(out.status, Object.fromEntries(out.headers.entries()));
        if (out.body) Readable.fromWeb(out.body as never).on("error", () => res.destroy()).pipe(res); else res.end();
        return;
      }
      res.writeHead(404).end("Not found");
    } catch (e) { console.error(e); if (!res.headersSent) res.writeHead(500); res.end("error"); }
  });
}

if (process.argv[1]?.endsWith("local-serve.ts")) {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1] || 4010);
  (async () => {
    process.env.AUTH_MODE ??= "local"; process.env.ALLOW_LOCAL_AUTH ??= "yes";
    if (process.argv.includes("--new-token")) {
      const { asService } = await import("../../src/lib/db");
      const { createBackupToken } = await import("../../src/server/backup");
      console.log(`BACKUP TOKEN (shown once): ${(await asService((tx) => createBackupToken(tx, null))).token}`);
    }
    (await backupServer()).listen(port, "127.0.0.1", () => console.log(`practice backup server on http://127.0.0.1:${port}`));
  })();
}
