"use client";
import { useActionState, useState } from "react";
import { Field, Input, Notice } from "@/components/ui";
import { SubmitButton } from "@/components/form";
import { cn } from "@/lib/cn";
import { reserveRoll } from "../actions";

const QUICK = [25, 50, 100, 250];

export function ReserveForm() {
  const [state, action] = useActionState(reserveRoll, null);
  const [count, setCount] = useState("50");
  return (
    <form action={action} className="space-y-4">
      <div>
        <div className="mb-1.5 text-sm font-medium text-charcoal-soft">How many labels?</div>
        <div className="grid grid-cols-4 gap-2">
          {QUICK.map((n) => (
            <button key={n} type="button" onClick={() => setCount(String(n))} aria-pressed={count === String(n)}
              className={cn("h-12 rounded-2xl border text-base font-medium transition active:scale-[0.98]", count === String(n) ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{n}</button>
          ))}
        </div>
      </div>
      <Field label="Or type a number" hint="Up to 1,000 at a time.">
        <Input name="count" inputMode="numeric" pattern="[0-9]*" value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))} required />
      </Field>
      <SubmitButton size="lg" className="w-full" pendingText="Setting numbers aside…">Set aside {count || "these"} numbers</SubmitButton>
      {state?.error && <Notice tone="rose">{state.error}</Notice>}
    </form>
  );
}
