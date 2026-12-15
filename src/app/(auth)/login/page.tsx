import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser, requestPasswordReset, signIn } from "@/lib/auth";
import { env } from "@/lib/env";
import { landingForEmail } from "@/lib/landing";
import { Button, Field, Input, Notice } from "@/components/ui";

export const metadata = { title: "Sign in" };

async function login(formData: FormData) {
  "use server";
  const email = String(formData.get("email") ?? "").trim();
  const err = await signIn(email, String(formData.get("password") ?? ""));
  if (err) redirect(`/login?error=${encodeURIComponent(err)}`);
  // each helper starts on the screen for their job (landingFor in src/lib/nav.ts); the owner starts on Home
  redirect(await landingForEmail(email));
}

/** Ask for a reset email. The answer is the same whether or not the address has an account. */
async function forgot(formData: FormData) {
  "use server";
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) redirect("/login?forgot=1&error=" + encodeURIComponent("Enter the email you sign in with."));
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const origin = host ? `${h.get("x-forwarded-proto") ?? "https"}://${host}` : env.appUrl;
  const available = await requestPasswordReset(email, origin);
  redirect(available ? "/login?sent=1" : "/login?forgot=1&error=" + encodeURIComponent("Reset by email isn't available here. Ask the owner to set a new password for you from the Team page."));
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string; forgot?: string; sent?: string; reset?: string }> }) {
  if (await getSessionUser()) redirect("/");
  const { error, forgot: forgotMode, sent, reset } = await searchParams;
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-6">
      <div className="mb-8 text-center animate-rise">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icon.svg" alt="" className="mx-auto h-16 w-16" />
        <h1 className="mt-4 font-display text-4xl">Resale Studio</h1>
        <p className="mt-1 text-charcoal-soft">{forgotMode ? "Reset your password." : "Welcome back."}</p>
      </div>
      {forgotMode ? (
        <form action={forgot} className="space-y-4">
          {error && <Notice tone="rose">{error}</Notice>}
          <p className="text-charcoal-soft">Enter the email you sign in with. If it has an account, a link to choose a new password is sent to it.</p>
          <Field label="Email"><Input name="email" type="email" autoComplete="email" required autoFocus /></Field>
          <Button type="submit" size="lg" className="w-full">Email me a reset link</Button>
          <p className="text-center"><Link href="/login" className="inline-block min-h-11 py-2 underline">Back to sign in</Link></p>
        </form>
      ) : (
        <form action={login} className="space-y-4">
          {error && <Notice tone="rose">{error}</Notice>}
          {sent && <Notice tone="sage">If that email has an account, a reset link is on its way. It can take a few minutes; check the spam folder too.</Notice>}
          {reset && <Notice tone="sage">Your password is changed. Sign in with the new one.</Notice>}
          <Field label="Email"><Input name="email" type="email" autoComplete="email" required autoFocus /></Field>
          <Field label="Password"><Input name="password" type="password" autoComplete="current-password" required /></Field>
          <Button type="submit" size="lg" className="w-full">Sign in</Button>
          <p className="text-center"><Link href="/login?forgot=1" className="inline-block min-h-11 py-2 underline">Forgot your password?</Link></p>
        </form>
      )}
      <p className="mt-6 text-center text-xs text-taupe-deep">Private. Accounts are created by the owner. There is no sign-up.</p>
    </main>
  );
}
