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

/**
 * Server-side Supabase client bound to this request's cookies, following Supabase's current Next.js guidance
 * (https://supabase.com/docs/guides/auth/server-side/creating-a-client, read 2026-12-15): publishable key,
 * getAll/setAll cookie handling, and the write is ignored inside a Server Component because src/proxy.ts refreshes
 * the session cookies on every request.
 */
export async function supabaseServer() {
  const store = await cookies();
  return createServerClient(env.supabaseUrl, env.supabasePublishableKey, {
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
  // getClaims() verifies the access token's signature (locally with the project's public signing keys, or by asking
  // the auth server when the project still signs with a shared secret). The cookie alone is never trusted.
  const supabase = await supabaseServer();
  const { data, error } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (error || !claims?.sub) return null;
  return { id: String(claims.sub), email: typeof claims.email === "string" ? claims.email : null };
});

export async function signIn(email: string, password: string): Promise<string | null> {
  if (env.authMode === "local") {
    const rows = await asService((tx) => tx`select id, email from auth.users where lower(email) = lower(${email}) and encrypted_password = crypt(${password}, encrypted_password)
                                             and (banned_until is null or banned_until <= now())`);
    if (!rows.length) return "That email and password don't match.";
    const token = await new SignJWT({ email: rows[0].email }).setProtectedHeader({ alg: "HS256" }).setSubject(rows[0].id).setExpirationTime("30d").sign(secret());
    (await cookies()).set(COOKIE, token, { httpOnly: true, sameSite: "lax", secure: false, path: "/", maxAge: 60 * 60 * 24 * 30 });
    return null;
  }
  const supabase = await supabaseServer();
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  return error ? "That email and password don't match." : null;
}

/**
 * Ask for a password reset email. Always resolves the same way whether or not the address has an account, so the
 * sign-in page never reveals who is on the team. Returns false only when reset email is not available here.
 */
export async function requestPasswordReset(email: string, origin: string): Promise<boolean> {
  if (env.authMode === "local") return false; // the development sign-in has no email
  const supabase = await supabaseServer();
  const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${origin}/reset-password` });
  if (error) console.error("password reset request failed:", error.message); // rate limit or email not set up; never shown to the visitor
  return true;
}

/**
 * Finish a password reset from an emailed link, then leave the person signed in.
 * `tokenHash` is the documented server-side form (the email template links to /reset-password?token_hash=...&type=recovery
 * and the server calls verifyOtp); `code` is the default link's form, which only works in the browser that asked.
 * Source: https://supabase.com/docs/guides/auth/passwords and /docs/guides/auth/auth-email-templates, read 2026-12-15.
 */
export async function completePasswordReset(a: { tokenHash?: string; code?: string; password: string }): Promise<string | null> {
  if (env.authMode === "local") return "Password reset by email isn't available in development mode.";
  const supabase = await supabaseServer();
  if (a.tokenHash) {
    const { error } = await supabase.auth.verifyOtp({ type: "recovery", token_hash: a.tokenHash });
    if (error) return "That reset link has expired or was already used. Ask for a new one from the sign-in page.";
  } else if (a.code) {
    const { error } = await supabase.auth.exchangeCodeForSession(a.code);
    if (error) return "That reset link has expired, was already used, or was opened in a different browser than the one that asked for it. Ask for a new one from the sign-in page.";
  } else {
    const { data } = await supabase.auth.getClaims();
    if (!data?.claims?.sub) return "That reset link isn't complete. Ask for a new one from the sign-in page.";
  }
  const { error } = await supabase.auth.updateUser({ password: a.password });
  if (error) return /same|different/i.test(error.message) ? "Choose a password that's different from your old one." : `The password couldn't be changed: ${error.message}`;
  return null;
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
    // Nobody becomes a team member by signing in. The first owner is created by scripts/provision-owner.mjs; everyone
    // else is added by an owner on the Team screen. A sign-in with no team row gets the "not invited" page.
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
