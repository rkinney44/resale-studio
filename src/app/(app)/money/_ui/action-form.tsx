"use client";
import { createContext, useContext, useRef, useState, useTransition } from "react";
import { Button, Notice } from "@/components/ui";
import type { Result } from "@/lib/action";

export type FormResult = Result<{ message?: string } | void | unknown>;
const Pending = createContext(false);

/**
 * A form that calls a server action and shows the outcome right next to the button.
 * What she typed stays in place when something needs fixing; nothing is lost on an error.
 */
export function ActionForm<T extends FormResult>({ action, children, className, resetOnSuccess = false, onResult }: {
  action: (fd: FormData) => Promise<T>;
  children: React.ReactNode | ((state: T | null, pending: boolean) => React.ReactNode);
  className?: string; resetOnSuccess?: boolean; onResult?: (r: T) => void;
}) {
  const [state, setState] = useState<T | null>(null);
  const [pending, start] = useTransition();
  const ref = useRef<HTMLFormElement>(null);
  return (
    <form ref={ref} className={className} onSubmit={(e) => {
      e.preventDefault();
      if (pending) return;
      const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
      const fd = new FormData(e.currentTarget);
      if (submitter?.name) fd.set(submitter.name, submitter.value);
      start(async () => {
        try {
          const r = await action(fd);
          if (r === undefined) return; // the action sent her to another page
          setState(r); onResult?.(r);
          if (r.ok && resetOnSuccess) ref.current?.reset();
        } catch (err) {
          const digest = (err as { digest?: string })?.digest;
          if (typeof digest === "string" && digest.startsWith("NEXT_")) throw err;
          setState({ ok: false, error: "Something went wrong and nothing was saved. Please try again." } as T);
        }
      });
    }}>
      <Pending.Provider value={pending}>
        {typeof children === "function" ? children(state, pending) : children}
        {state && !state.ok && <div className="mt-3" role="alert"><Notice tone="rose">{state.error}</Notice></div>}
        {state?.ok && typeof (state.data as { message?: string } | undefined)?.message === "string" && (
          <div className="mt-3 animate-pop"><Notice tone="sage">{(state.data as { message: string }).message}</Notice></div>
        )}
      </Pending.Provider>
    </form>
  );
}

export function Submit({ children, pendingText = "Saving…", confirm, ...props }: React.ComponentProps<typeof Button> & { pendingText?: string; confirm?: string }) {
  const pending = useContext(Pending);
  return (
    <Button type="submit" disabled={pending || props.disabled} {...props}
      onClick={(e) => { if (confirm && !window.confirm(confirm)) e.preventDefault(); props.onClick?.(e); }}>
      {pending ? pendingText : children}
    </Button>
  );
}
