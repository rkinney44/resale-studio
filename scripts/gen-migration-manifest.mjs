#!/usr/bin/env node
// Writes the list of migration files and their checksums into the app (run automatically before every build:
// "prebuild" in package.json). The deep health check compares this list with the database's schema_migrations table,
// so a deployment whose database is behind (or ahead of, or different from) its code says so.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readMigrations } from "./migrate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MANIFEST_PATH = path.join(ROOT, "src", "app", "api", "health", "migrations.generated.json");

export function buildManifest(dir = path.join(ROOT, "supabase", "migrations")) {
  return { migrations: readMigrations(dir).map(({ filename, checksum }) => ({ filename, checksum })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const m = buildManifest();
  writeFileSync(MANIFEST_PATH, JSON.stringify(m, null, 2) + "\n");
  console.log(`migration manifest: ${m.migrations.length} files -> ${path.relative(ROOT, MANIFEST_PATH)}`);
}
