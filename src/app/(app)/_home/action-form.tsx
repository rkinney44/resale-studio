"use client";
import { useActionState } from "react";
import type { Result } from "@/lib/action";

export type FormResult = Result<string | void>;
export type FormAction = (prev: FormResult | null, data: FormData) => Promise<FormResult>;

/** A form wired to a server action that shows the action's error or success message right beside the button. */
export function ActionForm({ action, children, className, okText }: { action: FormAction; children: React.ReactNode; className?: string; okText?: string }) {
  const [state, formAction, pending] = useActionState(action, null);
  const ok = state?.ok ? (typeof state.data === "string" && state.data ? state.data : okText) : null;
  return (
    <form action={formAction} className={className} aria-busy={pending}>
      {children}
      {state && !state.ok && <p role="alert" className="mt-3 rounded-2xl bg-rose-soft px-4 py-2.5 text-sm text-rose">{state.error}</p>}
      {ok && <p role="status" className="mt-3 rounded-2xl bg-sage-soft px-4 py-2.5 text-sm text-sage-deep animate-pop">{ok}</p>}
    </form>
  );
}
