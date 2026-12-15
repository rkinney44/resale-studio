// Central place for environment configuration. Server only.
export const env = {
  databaseUrl: process.env.DATABASE_URL ?? "",
  authMode: (process.env.AUTH_MODE ?? "supabase") as "supabase" | "local",
  authSecret: process.env.AUTH_SECRET ?? "",
  supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
  supabaseAnonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "",
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  storageMode: (process.env.STORAGE_MODE ?? (process.env.AUTH_MODE === "local" ? "local" : "supabase")) as "supabase" | "local",
  storageBucket: process.env.STORAGE_BUCKET ?? "private",
  localStorageDir: process.env.LOCAL_STORAGE_DIR ?? "/tmp/resale-storage",
  anthropicKey: process.env.ANTHROPIC_API_KEY ?? "",
  aiModel: process.env.AI_MODEL ?? "",
  whatnotToken: process.env.WHATNOT_API_TOKEN ?? "",
  whatnotLive: process.env.WHATNOT_LIVE_SYNC === "enabled",
  cronSecret: process.env.CRON_SECRET ?? "",
};

// Local sign-in exists for development and automated tests. It must never run on a deployed site.
if (env.authMode === "local" && (process.env.VERCEL || process.env.ALLOW_LOCAL_AUTH !== "yes")) {
  throw new Error("AUTH_MODE=local is for development only. Set ALLOW_LOCAL_AUTH=yes on a dev machine, never on Vercel.");
}
