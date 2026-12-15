import postgres from "postgres";
import { env } from "./env";

type Sql = ReturnType<typeof postgres>;
export type Tx = postgres.TransactionSql;

const g = globalThis as unknown as { __sql?: Sql };

function client(): Sql {
  if (!g.__sql) {
    if (!env.databaseUrl) throw new Error("DATABASE_URL is not set");
    g.__sql = postgres(env.databaseUrl, {
      max: Number(process.env.DB_POOL_MAX ?? 5),
      prepare: false, // required for Supabase's transaction pooler
      idle_timeout: 20,
      types: { bigint: { to: 20, from: [20], serialize: (x: number | bigint) => String(x), parse: (x: string) => Number(x) } },
    });
  }
  return g.__sql;
}

/**
 * Run database work as a signed-in user. Row level security applies exactly as it
 * would through Supabase's API: role "authenticated" with the user's id in the JWT claims.
 */
export async function asUser<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return client().begin(async (tx) => {
    const claims = JSON.stringify({ sub: userId, role: "authenticated" });
    await tx`select set_config('request.jwt.claims', ${claims}, true), set_config('app.user_id', ${userId}, true)`;
    await tx`set local role authenticated`;
    return fn(tx);
  }) as Promise<T>;
}

/** Privileged access. Only for sign-in plumbing, invitations and scheduled jobs. Never for request data. */
export async function asService<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return client().begin(async (tx) => fn(tx)) as Promise<T>;
}
