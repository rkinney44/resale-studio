"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Notice } from "@/components/ui";
import { rollbackAction } from "../../actions";

export function RollbackButton({ batchId, kind }: { batchId: string; kind: string }) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [blockers, setBlockers] = useState<{ what: string; why: string }[] | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const warn = kind === "inventory" ? "Undo this import? Its items will be marked removed and their numbers retired for good."
    : kind === "purchases" ? "Undo this import? The purchases it added will be removed."
    : "Undo this import? Its sales will be canceled and the items put back.";
  function go() {
    if (!window.confirm(warn)) return;
    setError(null); setBlockers(null);
    start(async () => {
      const res = await rollbackAction(batchId);
      if (!res.ok) { setError(res.error); return; }
      if (res.data.done) { setSummary(res.data.summary); router.refresh(); } else setBlockers(res.data.blockers);
    });
  }
  if (summary) return <Notice tone="sage" title="Import undone">{summary} You can import the file again whenever you like.</Notice>;
  return (
    <div className="space-y-3">
      {error && <Notice tone="rose">{error}</Notice>}
      {blockers && (
        <Notice tone="amber" title="This import can't be undone yet. Nothing was changed.">
          <p>Work has been done on top of it since:</p>
          <ul className="mt-1 list-disc pl-5">{blockers.slice(0, 20).map((b) => <li key={b.what}><span className="font-medium">{b.what}</span>: {b.why}</li>)}</ul>
          {blockers.length > 20 && <p className="mt-1">And {blockers.length - 20} more.</p>}
          <p className="mt-2">Sort those out one by one (or leave the import in place and fix the individual items instead).</p>
        </Notice>
      )}
      <Button variant="danger" onClick={go} disabled={busy}>{busy ? "Undoing…" : "Roll back this import"}</Button>
    </div>
  );
}
