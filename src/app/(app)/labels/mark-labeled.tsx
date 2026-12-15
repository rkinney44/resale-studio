"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Card, Notice } from "@/components/ui";
import { markLabeled } from "./actions";

/** For items that were labeled before the app kept track: clear them from "not printed yet" without pretending a print happened. */
export function MarkLabeled({ params, count }: { params: Record<string, string>; count: number }) {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, start] = useTransition();
  const go = () => {
    if (!window.confirm(`Mark ${count.toLocaleString()} ${count === 1 ? "item" : "items"} as already labeled? Use this only if every one of them has a label on it now.`)) return;
    setMsg(null);
    start(async () => {
      const r = await markLabeled(params);
      if (!r.ok) { setMsg({ ok: false, text: r.error }); return; }
      setMsg({ ok: true, text: `${r.data.toLocaleString()} marked as already labeled.` });
      router.refresh();
    });
  };
  return (
    <Card className="space-y-2 bg-ivory-deep">
      <h2 className="font-display text-lg">Already have labels on these?</h2>
      <p className="text-sm text-charcoal-soft">Items labeled before the app started keeping track show here until you say so. This takes them off the list without recording a print.</p>
      <Button type="button" variant="secondary" onClick={go} disabled={busy}>{busy ? "Saving…" : "They already have labels"}</Button>
      {msg && <Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice>}
    </Card>
  );
}
