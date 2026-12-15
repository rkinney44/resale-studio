"use client";
import { useState, useTransition } from "react";
import { Button, Field, Input, Notice } from "@/components/ui";
import { createShowAction } from "./actions";

export function NewShowForm({ channelName }: { channelName: string }) {
  const [title, setTitle] = useState("");
  const [when, setWhen] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <form className="space-y-4" onSubmit={(e) => {
      e.preventDefault(); setError(null);
      // the browser gives local time; send it as an exact moment so the server's time zone doesn't matter
      const iso = when ? new Date(when).toISOString() : null;
      start(async () => { const r = await createShowAction({ title, when: iso }); if (r && !r.ok) setError(r.error); });
    }}>
      <Field label="Show name"><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Friday night closet clear-out" required maxLength={120} /></Field>
      <Field label="Date and time" hint="Optional. You can set it later."><Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /></Field>
      <p className="text-sm text-charcoal-soft">Where: {channelName}</p>
      {error && <Notice tone="rose">{error}</Notice>}
      <Button type="submit" size="lg" className="w-full sm:w-auto" disabled={pending || !title.trim()}>{pending ? "Creating…" : "Create show"}</Button>
    </form>
  );
}
