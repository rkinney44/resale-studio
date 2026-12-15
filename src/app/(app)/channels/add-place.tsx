"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input } from "@/components/ui";
import { createChannelAction } from "./actions";

export function AddPlace() {
  const router = useRouter();
  const [name, setName] = useState(""); const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setError(null); start(async () => {
      const r = await createChannelAction(name);
      if (!r.ok) setError(r.error); else router.push(`/channels/${r.data.key}`);
    }); }}>
      <Field label="Name of the place" className="min-w-0 flex-1"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Saturday market" required maxLength={60} /></Field>
      <Button type="submit" variant="secondary" disabled={pending}>{pending ? "Adding…" : "Add"}</Button>
      {error && <p role="alert" className="w-full text-sm text-rose">{error}</p>}
    </form>
  );
}
