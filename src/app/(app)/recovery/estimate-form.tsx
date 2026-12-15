"use client";
import { useActionState } from "react";
import { Field, Input, Notice } from "@/components/ui";
import { SubmitButton } from "@/components/form";
import { saveEstimate } from "./actions";

export function EstimateForm({ current }: { current: number | null }) {
  const [state, action] = useActionState(saveEstimate, null);
  return (
    <form action={action} className="space-y-3">
      <Field label="About how many pieces do you own in total?" hint="Your own rough guess. Leave it empty and the app simply won't show a number left. It never makes one up.">
        <Input name="total" inputMode="numeric" pattern="[0-9,]*" defaultValue={current ?? ""} placeholder="3000" className="w-40" />
      </Field>
      <SubmitButton variant="secondary" pendingText="Saving…">{current ? "Change my estimate" : "Save my estimate"}</SubmitButton>
      {state?.error && <Notice tone="rose">{state.error}</Notice>}
      {state?.saved && <Notice tone="sage">Saved.</Notice>}
    </form>
  );
}
