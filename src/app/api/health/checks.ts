// The checks behind /api/health/deep. Kept apart from the route so tests can run them directly.
import { createHash, randomUUID, timingSafeEqual } from "crypto";
import type { Tx } from "@/lib/db";
import { asService } from "@/lib/db";
import { deleteFile, getFile, putFile } from "@/lib/storage";
import { undeliveredUrgent } from "@/server/deliver";
import { errorCount24h, getHeartbeats } from "@/server/errors";
import manifest from "./migrations.generated.json";

export type HealthCheck = { name: string; state: "ok" | "warn" | "fail"; detail: string };
export type HealthReport = { ok: boolean; at: string; release: string | null; checks: HealthCheck[] };
type Manifest = { migrations: { filename: string; checksum: string }[] };

/** Compare without leaking how much of the secret matched. */
export function sameSecret(got: string, want: string): boolean {
  const a = createHash("sha256").update(got).digest(), b = createHash("sha256").update(want).digest();
  return timingSafeEqual(a, b);
}

/** The database's migration record against the files this build was made from. */
export async function migrationCheck(tx: Tx, built: Manifest = manifest as Manifest): Promise<HealthCheck> {
  if (!(await tx`select to_regclass('public.schema_migrations') is not null as ok`)[0].ok)
    return { name: "migrations", state: "fail", detail: "This database has no migration record. Run scripts/migrate.mjs (or --baseline if the files were applied by hand)." };
  const rows = await tx<{ filename: string; checksum: string }[]>`select filename, checksum from public.schema_migrations`;
  const applied = new Map(rows.map((r) => [r.filename, r.checksum]));
  const pending = built.migrations.filter((m) => !applied.has(m.filename)).map((m) => m.filename);
  const changed = built.migrations.filter((m) => applied.has(m.filename) && applied.get(m.filename) !== m.checksum).map((m) => m.filename);
  const ahead = rows.filter((r) => !built.migrations.some((m) => m.filename === r.filename)).map((r) => r.filename);
  if (pending.length) return { name: "migrations", state: "fail", detail: `Database is behind this build. Not applied: ${pending.join(", ")}` };
  if (changed.length) return { name: "migrations", state: "fail", detail: `Applied with different contents than this build has: ${changed.join(", ")}` };
  if (ahead.length) return { name: "migrations", state: "warn", detail: `Database has migrations this build does not know (an older build is running?): ${ahead.join(", ")}` };
  return { name: "migrations", state: "ok", detail: `${built.migrations.length} of ${built.migrations.length} applied.` };
}

export async function storageCheck(): Promise<HealthCheck> {
  const key = `tmp/health/${randomUUID()}.txt`, body = `health ${Date.now()}`;
  try {
    await putFile(key, Buffer.from(body), "text/plain");
    const back = (await getFile(key)).toString("utf8");
    await deleteFile(key);
    let gone = false;
    try { await getFile(key); } catch { gone = true; }
    if (back !== body) return { name: "storage", state: "fail", detail: "A test file came back different." };
    return gone ? { name: "storage", state: "ok", detail: "Wrote, read and deleted a test file." } : { name: "storage", state: "fail", detail: "A test file could not be deleted." };
  } catch (e) {
    return { name: "storage", state: "fail", detail: `Write, read or delete failed: ${e instanceof Error ? e.message.slice(0, 160) : "unknown error"}` };
  }
}

/** The daily job reports in by calling recordHeartbeat(tx, "daily"). Stale after 26 hours (a daily job may start anywhere in its hour). */
export function cronCheck(beats: Record<string, string>, now = new Date()): HealthCheck {
  const at = beats.daily ? new Date(beats.daily) : null;
  if (!at || Number.isNaN(at.getTime())) return { name: "daily_job", state: "warn", detail: "The daily job has not reported a successful run yet." };
  const hours = (now.getTime() - at.getTime()) / 3600000;
  return hours <= 26 ? { name: "daily_job", state: "ok", detail: `Last successful run ${at.toISOString()}.` } : { name: "daily_job", state: "fail", detail: `Last successful run was ${Math.floor(hours)} hours ago (${at.toISOString()}).` };
}

export async function deepHealth(now = new Date()): Promise<HealthReport> {
  const checks: HealthCheck[] = [];
  let dbUp = false;
  try {
    await asService((tx) => tx`select 1`); dbUp = true;
    checks.push({ name: "database", state: "ok", detail: "Answering." });
  } catch { checks.push({ name: "database", state: "fail", detail: "The database did not answer." }); }
  if (dbUp) {
    const safe = async (name: string, fn: () => Promise<HealthCheck>) => { try { checks.push(await fn()); } catch (e) { checks.push({ name, state: "fail", detail: `Check failed: ${e instanceof Error ? e.message.slice(0, 160) : "unknown error"}` }); } };
    await safe("migrations", () => asService((tx) => migrationCheck(tx)));
    await safe("daily_job", async () => cronCheck(await asService((tx) => getHeartbeats(tx)), now));
    await safe("urgent_alerts", async () => {
      const n = await asService((tx) => undeliveredUrgent(tx));
      return n ? { name: "urgent_alerts", state: "fail", detail: `${n} urgent alert(s) queued for email or push have not gone out.` } : { name: "urgent_alerts", state: "ok", detail: "No urgent alerts are stuck." };
    });
    await safe("errors_24h", async () => {
      const n = await asService((tx) => errorCount24h(tx));
      return { name: "errors_24h", state: n >= 25 ? "warn" : "ok", detail: `${n} error event(s) recorded in the last 24 hours.` };
    });
  }
  checks.push(await storageCheck());
  return { ok: !checks.some((c) => c.state === "fail"), at: now.toISOString(), release: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null, checks };
}
