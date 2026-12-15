// Shared by restore.mjs and verify.mjs: argument reading, loading the TypeScript library, and describing the target.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const [k, v] = a.slice(2).split("=", 2);
    if (v !== undefined) out[k] = v;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out[k] = argv[++i];
    else out[k] = true;
  }
  return out;
}

/** The restore and verify logic is TypeScript shared with the app (src/server/backup.ts). tsx, already a dev dependency, loads it. */
export async function loadLib() {
  if (!existsSync(path.join(root, "node_modules", "tsx"))) throw new Error("Run `npm ci` in the project folder first: this tool needs the project's packages (postgres, tsx).");
  process.env.TSX_TSCONFIG_PATH ??= path.join(root, "tsconfig.json");
  const { tsImport } = await import("tsx/esm/api");
  const restore = await tsImport("./restore.ts", import.meta.url);
  const backup = await tsImport("../../../src/server/backup.ts", import.meta.url);
  return { ...backup, ...restore };
}

/** Work out the target from flags and environment: a database, file storage (a folder or a Supabase bucket) and how sign-ins are made. */
export function describeTarget(a, lib) {
  const databaseUrl = String(a["database-url"] ?? process.env.DATABASE_URL ?? "");
  if (!databaseUrl) throw new Error("Give the target database: --database-url <connection string> (or set DATABASE_URL).");
  const supabaseUrl = String(a["supabase-url"] ?? process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
  const secretKey = String(a["supabase-secret-key"] ?? process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "");
  const storageDir = a["storage-dir"] ? String(a["storage-dir"]) : "";
  if (!!storageDir === !!supabaseUrl) throw new Error("Give the target's file storage: either --storage-dir <folder> (local) or --supabase-url <https://ref.supabase.co> with --supabase-secret-key (or SUPABASE_SECRET_KEY).");
  let ref, store, auth;
  if (storageDir) {
    ref = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
    store = lib.localStore(storageDir); auth = { mode: "local" };
  } else {
    if (!secretKey) throw new Error("A Supabase target needs its secret key: --supabase-secret-key or SUPABASE_SECRET_KEY.");
    ref = new URL(supabaseUrl).hostname.split(".")[0];
    store = lib.supabaseStore(supabaseUrl, secretKey, String(a.bucket ?? process.env.STORAGE_BUCKET ?? "private"));
    auth = { mode: "supabase", url: supabaseUrl, secretKey };
  }
  return { databaseUrl, ref, store, auth, local: !!storageDir };
}

export const safeUrl = (u) => { try { const x = new URL(u); return `${x.protocol}//${x.username ? x.username + "@" : ""}${x.host}${x.pathname}`; } catch { return "(database)"; } };
