import { signOut } from "@/lib/auth";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui";

export default function NotInvited() {
  async function out() { "use server"; await signOut(); redirect("/login"); }
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-6 text-center">
      <h1 className="font-display text-3xl">Almost there</h1>
      <p className="mt-2 text-charcoal-soft">Your sign-in works, but it isn&apos;t on the studio&apos;s team, or your access has been turned off. The owner can add you or turn you back on under Team.</p>
      <form action={out} className="mt-6"><Button variant="secondary">Sign out</Button></form>
    </main>
  );
}
