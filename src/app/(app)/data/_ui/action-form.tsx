"use client";
import { useActionState, useEffect, useRef } from "react";
import { Button, Notice } from "@/components/ui";
import type { Result } from "@/lib/action";

type Action = (formData: FormData) => Promise<Result<string | void>>;

/**
 * A form wired to a server action that returns { ok, data } or { ok: false, error }.
 * The message appears right next to the button that was pressed. `confirm` asks first.
 */
export function ActionForm({ action, children, submit, pending = "Saving…", variant = "primary", size = "md", confirm, resetOnDone, className }: {
  action: Action; children?: React.ReactNode; submit: string; pending?: string;
  variant?: "primary" | "secondary" | "ghost" | "danger" | "blush"; size?: "sm" | "md" | "lg"; confirm?: string; resetOnDone?: boolean; className?: string;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const [state, formAction, isPending] = useActionState(async (_prev: Result<string | void> | null, fd: FormData) => action(fd), null);
  useEffect(() => { if (state?.ok && resetOnDone) ref.current?.reset(); }, [state, resetOnDone]);
  return (
    <form ref={ref} action={formAction} className={className}>
      {children}
      {state && !state.ok && <div className="mt-3"><Notice tone="rose">{state.error}</Notice></div>}
      {state?.ok && typeof state.data === "string" && state.data && <div className="mt-3"><Notice tone="sage">{state.data}</Notice></div>}
      <div className={children ? "mt-3" : undefined}>
        <Button type="submit" variant={variant} size={size} disabled={isPending} onClick={(e) => { if (confirm && !window.confirm(confirm)) e.preventDefault(); }}>
          {isPending ? pending : submit}
        </Button>
      </div>
    </form>
  );
}
