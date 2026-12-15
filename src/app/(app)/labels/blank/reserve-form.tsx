"use client";
import { useActionState, useState } from "react";
import { Field, Input, Notice } from "@/components/ui";
import { SubmitButton } from "@/components/form";
import { cn } from "@/lib/cn";
import { reserveRoll } from "../actions";

const QUICK = [100, 250, 500, 800];

/** Choose how many numbers to set aside as one roll. `next="welcome"` returns to the first-run screen afterwards. */
export function ReserveForm({ next, initial = "500" }: { next?: "welcome"; initial?: string }) {
  const [state, action] = useActionState(reserveRoll, null);
  const [count, setCount] = useState(initial);
  const n = Number(count) || 0;
  return (
    <form action={action} className="space-y-4">
      {next && <input type="hidden" name="next" value={next} />}
      <div>
        <div className="mb-1.5 text-sm font-medium text-charcoal-soft">How many labels on this roll?</div>
        <div className="grid grid-cols-4 gap-2">
          {QUICK.map((q) => (
            <button key={q} type="button" onClick={() => setCount(String(q))} aria-pressed={count === String(q)}
              className={cn("h-12 rounded-2xl border text-base font-medium transition active:scale-[0.98]", count === String(q) ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{q}</button>
          ))}
        </div>
      </div>
      <Field label="Or type a number" hint="Up to 5,000. A Brother DK-1209 roll holds 800 labels.">
        <Input name="count" inputMode="numeric" pattern="[0-9]*" value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, "").slice(0, 4))} required />
      </Field>
      <Field label="A note for this roll (optional)"><Input name="note" maxLength={60} placeholder="Garage, first weekend" /></Field>
      <SubmitButton size="lg" className="w-full" pendingText="Setting numbers aside…">Set aside {n ? n.toLocaleString() : "these"} numbers</SubmitButton>
      {n > 500 && <p className="text-sm text-charcoal-soft">The PDF will come in {Math.ceil(n / 500)} parts of up to 500 labels. The numbers are set aside once, however many parts you print.</p>}
      {state?.error && <Notice tone="rose">{state.error}</Notice>}
    </form>
  );
}
