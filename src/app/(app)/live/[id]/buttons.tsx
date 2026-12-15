"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input, Notice, Textarea } from "@/components/ui";
import { endShowAction, markReconciledAction, recordPendingAction, setReadyAction, updateShowAction } from "../actions";

type R = { ok: true; data: unknown } | { ok: false; error: string };
/** One button that runs a server action, shows what happened next to itself, and refreshes the page. */
export function ActionButton({ action, children, confirm, variant = "primary", size = "md", done }: {
  action: () => Promise<R | undefined>; children: React.ReactNode; confirm?: string; variant?: "primary" | "secondary" | "ghost" | "danger" | "blush"; size?: "md" | "lg" | "sm"; done?: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <span className="inline-flex flex-col gap-2">
      <Button type="button" variant={variant} size={size} disabled={pending} onClick={() => { if (confirm && !window.confirm(confirm)) return; start(async () => { setMsg(null); const r = await action(); if (r && !r.ok) setMsg({ ok: false, text: r.error }); else if (done) setMsg({ ok: true, text: done }); router.refresh(); }); }}>
        {pending ? "Working…" : children}
      </Button>
      {msg && <Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice>}
    </span>
  );
}
export const ReadyButton = ({ id, ready }: { id: string; ready: boolean }) => <ActionButton variant="secondary" action={() => setReadyAction(id, !ready)}>{ready ? "Not ready yet" : "Mark show ready"}</ActionButton>;
export const EndButton = ({ id }: { id: string }) => <ActionButton variant="secondary" confirm="End this show? Anything that didn't sell goes back to available inventory." action={() => endShowAction(id)}>End the show</ActionButton>;
export const ReconciledButton = ({ id }: { id: string }) => <ActionButton size="lg" action={() => markReconciledAction(id)}>Mark this show finished</ActionButton>;
export function RecordPendingButton({ id, count }: { id: string; count: number }) {
  const [problems, setProblems] = useState<string[]>([]);
  return (
    <div className="space-y-2">
      <ActionButton action={async () => { const r = await recordPendingAction(id); if (r.ok) setProblems(r.data.problems); return r; }}>Record {count} {count === 1 ? "sale" : "sales"}</ActionButton>
      {problems.length > 0 && <Notice tone="amber" title="Some couldn't be recorded"><ul className="list-disc pl-5">{problems.map((p, i) => <li key={i}>{p}</li>)}</ul></Notice>}
    </div>
  );
}

export function EditShow({ id, title, when, notes }: { id: string; title: string; when: string | null; notes: string | null }) {
  const router = useRouter();
  const local = (iso: string | null) => { if (!iso) return ""; const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
  const [t, setT] = useState(title), [w, setW] = useState(local(when)), [n, setN] = useState(notes ?? "");
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <details className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
      <summary className="cursor-pointer font-medium">Name, date and notes</summary>
      <form className="mt-3 space-y-3" onSubmit={(e) => { e.preventDefault(); start(async () => { const r = await updateShowAction(id, { title: t, when: w ? new Date(w).toISOString() : null, notes: n }); setMsg(r.ok ? { ok: true, text: "Saved." } : { ok: false, text: r.error }); router.refresh(); }); }}>
        <Field label="Show name"><Input value={t} onChange={(e) => setT(e.target.value)} required maxLength={120} /></Field>
        <Field label="Date and time"><Input type="datetime-local" value={w} onChange={(e) => setW(e.target.value)} /></Field>
        <Field label="Notes for yourself"><Textarea value={n} onChange={(e) => setN(e.target.value)} placeholder="Theme, giveaways, reminders" /></Field>
        {msg && <Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice>}
        <Button type="submit" variant="secondary" disabled={pending}>{pending ? "Saving…" : "Save"}</Button>
      </form>
    </details>
  );
}
