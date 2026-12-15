import { redirect } from "next/navigation";
import { getSessionUser, signIn } from "@/lib/auth";
import { Button, Field, Input, Notice } from "@/components/ui";

export const metadata = { title: "Sign in" };

async function login(formData: FormData) {
  "use server";
  const err = await signIn(String(formData.get("email") ?? "").trim(), String(formData.get("password") ?? ""));
  redirect(err ? `/login?error=${encodeURIComponent(err)}` : "/");
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (await getSessionUser()) redirect("/");
  const { error } = await searchParams;
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-6">
      <div className="mb-8 text-center animate-rise">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icon.svg" alt="" className="mx-auto h-16 w-16" />
        <h1 className="mt-4 font-display text-4xl">Resale Studio</h1>
        <p className="mt-1 text-charcoal-soft">Welcome back.</p>
      </div>
      <form action={login} className="space-y-4">
        {error && <Notice tone="rose">{error}</Notice>}
        <Field label="Email"><Input name="email" type="email" autoComplete="email" required autoFocus /></Field>
        <Field label="Password"><Input name="password" type="password" autoComplete="current-password" required /></Field>
        <Button type="submit" size="lg" className="w-full">Sign in</Button>
      </form>
      <p className="mt-6 text-center text-xs text-taupe-deep">Private. Accounts are created by the owner.</p>
    </main>
  );
}
