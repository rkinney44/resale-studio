import Link from "next/link";
import { redirect } from "next/navigation";
import { completePasswordReset } from "@/lib/auth";
import { Button, Field, Input, Notice } from "@/components/ui";

export const metadata = { title: "Choose a new password" };

// Reached from the link in a password reset email (or the one-time link scripts/provision-owner.mjs prints).
// The link is only used up when the form is submitted, not when the page is opened, so an email scanner that
// "previews" links cannot burn it. Flow per Supabase's server-side guidance: verifyOtp with the token hash, then
// updateUser with the new password (https://supabase.com/docs/guides/auth/passwords, read 2026-12-15).

const TOKEN = /^[A-Za-z0-9_-]{16,200}$/;

async function choose(formData: FormData) {
  "use server";
  const tokenHash = String(formData.get("token_hash") ?? ""), code = String(formData.get("code") ?? "");
  const back = (msg: string) => `/reset-password?${tokenHash ? `token_hash=${encodeURIComponent(tokenHash)}&type=recovery&` : code ? `code=${encodeURIComponent(code)}&` : ""}error=${encodeURIComponent(msg)}`;
  const password = String(formData.get("password") ?? ""), again = String(formData.get("again") ?? "");
  // checked before the link is used, so a typo does not cost her the link
  if (password.length < 10) redirect(back("Use a password with at least 10 characters."));
  if (password.length > 72) redirect(back("Use a password of 72 characters or fewer."));
  if (password !== again) redirect(back("The two passwords don't match."));
  const err = await completePasswordReset({ tokenHash: TOKEN.test(tokenHash) ? tokenHash : undefined, code: TOKEN.test(code) ? code : undefined, password });
  redirect(err ? `/reset-password?error=${encodeURIComponent(err)}&used=1` : "/");
}

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ token_hash?: string; type?: string; code?: string; error?: string; error_description?: string; used?: string }> }) {
  const q = await searchParams;
  const tokenHash = q.token_hash && TOKEN.test(q.token_hash) && (!q.type || q.type === "recovery") ? q.token_hash : "";
  const code = !tokenHash && q.code && TOKEN.test(q.code) ? q.code : "";
  const usable = !q.used && (tokenHash || code);
  const problem = (q.error_description || q.error || "").slice(0, 240);
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-6">
      <div className="mb-8 text-center animate-rise">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icon.svg" alt="" className="mx-auto h-16 w-16" />
        <h1 className="mt-4 font-display text-3xl">Choose a new password</h1>
      </div>
      {problem && <div className="mb-4"><Notice tone="rose">{problem}</Notice></div>}
      {usable ? (
        <form action={choose} className="space-y-4">
          <input type="hidden" name="token_hash" value={tokenHash} />
          <input type="hidden" name="code" value={code} />
          <Field label="New password" hint="At least 10 characters. A few random words work well."><Input name="password" type="password" autoComplete="new-password" minLength={10} maxLength={72} required autoFocus /></Field>
          <Field label="New password again"><Input name="again" type="password" autoComplete="new-password" minLength={10} maxLength={72} required /></Field>
          <Button type="submit" size="lg" className="w-full">Save and sign in</Button>
        </form>
      ) : (
        <div className="space-y-4 text-center">
          {!problem && <Notice tone="amber">This page opens from the link in a password reset email. That link is missing or incomplete.</Notice>}
          <p><Link href="/login?forgot=1" className="inline-block min-h-11 py-2 underline">Send me a new reset link</Link></p>
        </div>
      )}
      <p className="mt-6 text-center"><Link href="/login" className="inline-block min-h-11 py-2 text-sm underline">Back to sign in</Link></p>
    </main>
  );
}
