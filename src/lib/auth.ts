import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { SignJWT, jwtVerify } from "jose";
import { createServerClient } from "@supabase/ssr";
import { env } from "./env";
import { asService, asUser, type Tx } from "./db";
import { setTz } from "./time";

export type Role = "owner" | "partner" | "inventory_assistant" | "photographer" | "fulfillment_assistant" | "accountant";
export type Profile = { user_id: string; email: string | null; display_name: string; role: Role; can_view_financials: boolean; active: boolean };
export type Ctx = {
  userId: string;
  profile: Profile;
  /** true for owner, or anyone the owner cleared to see money */
  canFin: boolean;
  isAdmin: boolean;
  /** run queries as this user, under row level security */
  db: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
};

const COOKIE = "rs_session";
const secret = () => new TextEncoder().encode(env.authSecret || "dev-only-secret-change-me");

export async function supabaseServer() {
  const store = await cookies();
  return createServerClient(env.supabaseUrl, env.supabaseAnonKey, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => { try { list.forEach(({ name, value, options }) => store.set(name, value, options)); } catch { /* called from a Server Component: the proxy refreshes cookies */ } },
    },
  });
}

/** Who is signed in, verified. null when nobody is. */
export const getSessionUser = cache(async (): Promise<{ id: string; email: string | null } | null> => {
  if (env.authMode === "local") {
    const token = (await cookies()).get(COOKIE)?.value;
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, secret());
      return { id: String(payload.sub), email: (payload.email as string) ?? null };
    } catch { return null; }
  }
  const supabase = await supabaseServer();
  const { data } = await supabase.auth.getUser(); // verified against the auth server, not just read from the cookie
  return data.user ? { id: data.user.id, email: data.user.email ?? null } : null;
});

export async function signIn(email: string, password: string): Promise<string | null> {
  if (env.authMode === "local") {
    const rows = await asService((tx) => tx`select id, email from auth.users where lower(email) = lower(${email}) and encrypted_password = crypt(${password}, encrypted_password)`);
    if (!rows.length) return "That email and password don't match.";
    const token = await new SignJWT({ email: rows[0].email }).setProtectedHeader({ alg: "HS256" }).setSubject(rows[0].id).setExpirationTime("30d").sign(secret());
    (await cookies()).set(COOKIE, token, { httpOnly: true, sameSite: "lax", secure: false, path: "/", maxAge: 60 * 60 * 24 * 30 });
    return null;
  }
  const supabase = await supabaseServer();
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  return error ? "That email and password don't match." : null;
}

export async function signOut() {
  if (env.authMode === "local") { (await cookies()).delete(COOKIE); return; }
  const supabase = await supabaseServer();
  await supabase.auth.signOut();
}

/** The signed-in user's context, or null if not signed in or not on the team. */
export const getCtx = cache(async (): Promise<Ctx | null> => {
  const user = await getSessionUser();
  if (!user) return null;
  const db = <T,>(fn: (tx: Tx) => Promise<T>) => asUser(user.id, fn);
  const profile = await db(async (tx) => {
    await tx`select app.bootstrap_owner(${user.email}, ${user.email?.split("@")[0] ?? ""})`;
    const rows = await tx<Profile[]>`select user_id, email, display_name, role, can_view_financials, active from profiles where user_id = ${user.id}`;
    setTz((await tx`select app.tz() as tz`)[0]?.tz); // every date on this request follows the owner's time zone setting
    return rows[0] ?? null;
  });
  if (!profile || !profile.active) return null;
  const canFin = profile.role === "owner" || profile.can_view_financials;
  return { userId: user.id, profile, canFin, isAdmin: profile.role === "owner" || profile.role === "partner", db };
});

/** Use at the top of every page and server action. Redirects to sign-in when needed. */
export async function requireUser(): Promise<Ctx> {
  const ctx = await getCtx();
  if (!ctx) redirect((await getSessionUser()) ? "/not-invited" : "/login");
  return ctx;
}
export async function requireFin(): Promise<Ctx> {
  const ctx = await requireUser();
  if (!ctx.canFin) redirect("/?denied=financials");
  return ctx;
}
export async function requireAdmin(): Promise<Ctx> {
  const ctx = await requireUser();
  if (!ctx.isAdmin) redirect("/?denied=admin");
  return ctx;
}
export function can(ctx: Ctx, area: "inventory" | "photo" | "fulfill" | "finance" | "admin"): boolean {
  const r = ctx.profile.role;
  if (area === "admin") return ctx.isAdmin;
  if (area === "finance") return ctx.isAdmin && ctx.canFin;
  if (area === "inventory") return r === "owner" || r === "partner" || r === "inventory_assistant";
  if (area === "photo") return r !== "accountant" && r !== "fulfillment_assistant";
  return r === "owner" || r === "partner" || r === "fulfillment_assistant";
}
