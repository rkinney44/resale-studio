"use client";
import { useActionState, useState } from "react";
import { Card, Field, Notice, Textarea } from "@/components/ui";
import { SubmitButton } from "@/components/form";
import { saveShotLists } from "../actions";

export function TemplateEditor({ lists }: { lists: { key: string; name: string; text: string; original: string }[] }) {
  const [state, action] = useActionState(saveShotLists, null);
  const [values, setValues] = useState(() => Object.fromEntries(lists.map((l) => [l.key, l.text])) as Record<string, string>);
  return (
    <form action={action} className="space-y-4">
      {lists.map((l) => (
        <Card key={l.key}>
          <Field label={l.name} hint="Leave it empty to go back to the standard list.">
            <Textarea name={l.key} rows={Math.max(4, values[l.key].split("\n").length + 1)} value={values[l.key]} onChange={(e) => setValues((v) => ({ ...v, [l.key]: e.target.value }))} />
          </Field>
          {values[l.key].trim() !== l.original.trim() && (
            <button type="button" onClick={() => setValues((v) => ({ ...v, [l.key]: l.original }))} className="mt-1 min-h-11 text-sm font-medium text-sage-deep underline underline-offset-4">Use the standard list</button>
          )}
        </Card>
      ))}
      <SubmitButton size="lg" className="w-full">Save photo lists</SubmitButton>
      {state?.saved && <Notice tone="sage">Saved. New photo sessions use these lists. Photos already taken aren&rsquo;t affected.</Notice>}
      {state?.error && <Notice tone="rose">{state.error}</Notice>}
    </form>
  );
}
