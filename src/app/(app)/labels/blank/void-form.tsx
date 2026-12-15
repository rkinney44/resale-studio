"use client";
import { useActionState } from "react";
import { Field, Input, Notice, Select } from "@/components/ui";
import { SubmitButton } from "@/components/form";
import { throwAwayLabel } from "../actions";

/** Throw away one unused preprinted label. Its number is retired: it can't be scanned onto an item and is never given out again. */
export function VoidForm() {
  const [state, action] = useActionState(throwAwayLabel, null);
  return (
    <form action={action} className="space-y-3">
      <p className="text-charcoal-soft">If an unused label tore, smudged or went missing, throw its number away so nobody can use it by mistake. Numbers are never reused, so nothing else changes.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Number on the label"><Input name="code" placeholder="ITM-000123" autoCapitalize="characters" autoCorrect="off" required /></Field>
        <Field label="What happened?">
          <Select name="reason" defaultValue="damaged"><option value="damaged">It got damaged</option><option value="lost">It got lost</option><option value="misprinted">It printed badly</option></Select>
        </Field>
      </div>
      <SubmitButton variant="secondary" pendingText="Saving…">Throw this label away</SubmitButton>
      {state?.error && <Notice tone="rose">{state.error}</Notice>}
      {state?.done && <Notice tone="sage">{state.done} is retired. If it is still on the roll, peel it off and bin it.</Notice>}
      <p className="text-sm text-charcoal-soft">A label that is already on an item is different: use Reprint a label to print the same number again.</p>
    </form>
  );
}
