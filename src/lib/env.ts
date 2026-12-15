// Central place for environment configuration. Server only. Every variable is documented in .env.example.

// Supabase's Vercel integration keeps the database connection in POSTGRES_URL (and friends). Accept those names so
// nobody has to copy a database password by hand. Its URLs carry extra query parameters that are not Postgres
// settings; only sslmode is kept.
function cleanDbUrl(raw: string): string {
  try { const u = new URL(raw); const ssl = u.searchParams.get("sslmode"); u.search = ""; if (ssl) u.searchParams.set("sslmode", ssl); return u.toString(); } catch { return raw; }
}
if (!process.env.DATABASE_URL && process.env.POSTGRES_URL) process.env.DATABASE_URL = cleanDbUrl(process.env.POSTGRES_URL);
if (!process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_URL) process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.SUPABASE_URL;

type Env = Record<string, string | undefined>;

const warned = new Set<string>();
function warnOnce(msg: string) {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.warn(`[resale-studio] ${msg}`);
}

/**
 * Supabase's current key names first, the legacy names as a fallback (with a warning, once).
 * Current: publishable key (sb_publishable_...) and secret key (sb_secret_...). Legacy: anon and service_role JWTs,
 * which Supabase says it is deprecating in early 2027 (https://supabase.com/docs/guides/api/api-keys, read 2026-12-15).
 */
export function resolveSupabaseKeys(e: Env, warn: (msg: string) => void = warnOnce): { publishable: string; secret: string; legacy: string[] } {
  const legacy: string[] = [];
  let publishable = e.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "";
  if (!publishable && e.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    publishable = e.NEXT_PUBLIC_SUPABASE_ANON_KEY; legacy.push("NEXT_PUBLIC_SUPABASE_ANON_KEY");
    warn("NEXT_PUBLIC_SUPABASE_ANON_KEY is a legacy name. Set NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (sb_publishable_...) instead; Supabase is retiring the legacy keys.");
  }
  let secret = e.SUPABASE_SECRET_KEY ?? "";
  if (!secret && e.SUPABASE_SERVICE_ROLE_KEY) {
    secret = e.SUPABASE_SERVICE_ROLE_KEY; legacy.push("SUPABASE_SERVICE_ROLE_KEY");
    warn("SUPABASE_SERVICE_ROLE_KEY is a legacy name. Set SUPABASE_SECRET_KEY (sb_secret_...) instead; Supabase is retiring the legacy keys.");
  }
  return { publishable, secret, legacy };
}

/** The Supabase project ref(s) a set of connection values points at. Used only to keep environments apart. */
export function projectRefs(e: Env): string[] {
  const refs = new Set<string>();
  const add = (s: string | undefined | null) => { if (s) refs.add(s.toLowerCase()); };
  try {
    const u = new URL(e.DATABASE_URL ?? "");
    add(u.hostname);                                                              // the whole host, so a non-Supabase host can be named too
    const user = decodeURIComponent(u.username);
    if (user.includes(".")) add(user.slice(user.indexOf(".") + 1));               // pooler: postgres.<project-ref>
    const m = /^db\.([a-z0-9]+)\.supabase\.(co|com)$/i.exec(u.hostname);          // direct: db.<project-ref>.supabase.co
    if (m) add(m[1]);
  } catch { /* not a URL: nothing to compare */ }
  try {
    const h = new URL(e.NEXT_PUBLIC_SUPABASE_URL ?? "").hostname;
    add(h);
    const m = /^([a-z0-9]+)\.supabase\.(co|com)$/i.exec(h);                       // https://<project-ref>.supabase.co
    if (m) add(m[1]);
  } catch { /* unset */ }
  return [...refs];
}

/**
 * Production and development must never share data. PRODUCTION_PROJECT_REF (not a secret) is set to the production
 * Supabase project's ref in EVERY environment. Anything that is not the production deployment refuses to start when its
 * database or Supabase address is the production project; the production deployment refuses to start when it is not.
 * Returns the reason to refuse, or null when everything is in order.
 */
export function environmentProblem(e: Env): string | null {
  const prodRef = (e.PRODUCTION_PROJECT_REF ?? "").trim().toLowerCase();
  const isProd = e.VERCEL_ENV === "production";
  if (!prodRef) {
    return e.VERCEL ? "PRODUCTION_PROJECT_REF is not set. Set it in every Vercel environment to the production Supabase project's ref (not a secret). It stops previews and development from ever using production data." : null;
  }
  const points = projectRefs(e).includes(prodRef);
  if (!isProd && points) {
    return `Refusing to start: this is not the production deployment (VERCEL_ENV=${e.VERCEL_ENV ?? "unset"}), but DATABASE_URL or NEXT_PUBLIC_SUPABASE_URL points at the production project (${prodRef}). Preview, development and local runs must use the development project.`;
  }
  if (isProd && !points && (e.DATABASE_URL || e.NEXT_PUBLIC_SUPABASE_URL)) {
    return `Refusing to start: this is the production deployment, but DATABASE_URL and NEXT_PUBLIC_SUPABASE_URL do not point at the production project (${prodRef}). Check the Production environment variables.`;
  }
  return null;
}

/**
 * Every address a signed-out visitor can reach. Everything else is behind sign-in (src/proxy.ts) and checked again by
 * each page and by the database. Keep this list short: tests/infra.test.ts fails when a route becomes public by accident.
 *   /login            sign-in form, and asking for a password reset email
 *   /reset-password   choosing a new password from an emailed link
 *   /api/health       liveness: {"ok":true} or 503, nothing else
 *   /api/health/deep  detailed checks; needs "Authorization: Bearer $CRON_SECRET"
 *   /api/cron/*       scheduled jobs; need the same secret
 *   /api/backup/*     full backups; need the owner's session or "Authorization: Bearer <backup token>"
 */
export const PUBLIC_EXACT = ["/login", "/reset-password", "/api/health", "/api/health/deep"] as const;
// /api/backup/: every handler checks for the owner's session or a valid backup token itself (tests/backup-routes.test.ts),
// so the scheduled backup pull can reach it without a sign-in cookie.
export const PUBLIC_PREFIXES = ["/api/cron/", "/api/backup/"] as const;
export function isPublicPath(pathname: string): boolean {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return (PUBLIC_EXACT as readonly string[]).includes(p) || PUBLIC_PREFIXES.some((x) => p.startsWith(x));
}

const keys = resolveSupabaseKeys(process.env);

export const env = {
  databaseUrl: process.env.DATABASE_URL ?? "",
  authMode: (process.env.AUTH_MODE ?? "supabase") as "supabase" | "local",
  authSecret: process.env.AUTH_SECRET ?? "",
  supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
  /** Browser-safe key. Current name NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY; legacy NEXT_PUBLIC_SUPABASE_ANON_KEY still accepted. */
  supabasePublishableKey: keys.publishable,
  /** Server-only key that bypasses row level security. Current name SUPABASE_SECRET_KEY; legacy SUPABASE_SERVICE_ROLE_KEY still accepted. */
  supabaseSecretKey: keys.secret,
  /** @deprecated use supabasePublishableKey. Kept so shared code that still reads the old property keeps working. */
  supabaseAnonKey: keys.publishable,
  /** @deprecated use supabaseSecretKey. */
  supabaseServiceKey: keys.secret,
  legacyKeyNames: keys.legacy,
  storageMode: (process.env.STORAGE_MODE ?? (process.env.AUTH_MODE === "local" ? "local" : "supabase")) as "supabase" | "local",
  storageBucket: process.env.STORAGE_BUCKET ?? "private",
  localStorageDir: process.env.LOCAL_STORAGE_DIR ?? "/tmp/resale-storage",
  anthropicKey: process.env.ANTHROPIC_API_KEY ?? "",
  aiModel: process.env.AI_MODEL ?? "",
  whatnotToken: process.env.WHATNOT_API_TOKEN ?? "",
  whatnotLive: process.env.WHATNOT_LIVE_SYNC === "enabled",
  cronSecret: process.env.CRON_SECRET ?? "",
  productionProjectRef: process.env.PRODUCTION_PROJECT_REF ?? "",
  /** The site's own address, for links inside emails. On Vercel the production domain is known without setting anything. */
  appUrl: (process.env.APP_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "")).replace(/\/+$/, ""),
  // notification delivery (all optional; the app says "isn't connected yet" until set)
  resendKey: process.env.RESEND_API_KEY ?? "",
  emailFrom: process.env.EMAIL_FROM ?? "",
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY ?? "",
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY ?? "",
  vapidSubject: process.env.VAPID_SUBJECT ?? "",
  // error monitoring (all optional)
  sentryDsn: process.env.SENTRY_DSN ?? "",
  alertEmail: process.env.ALERT_EMAIL ?? "",
  release: process.env.VERCEL_GIT_COMMIT_SHA ?? "",
};

// Local sign-in exists for development and automated tests. It must never run on a deployed site.
if (env.authMode === "local" && (process.env.VERCEL || process.env.ALLOW_LOCAL_AUTH !== "yes")) {
  throw new Error("AUTH_MODE=local is for development only. Set ALLOW_LOCAL_AUTH=yes on a dev machine, never on Vercel.");
}

// Environments never share data.
const problem = environmentProblem(process.env);
if (problem) throw new Error(problem);
