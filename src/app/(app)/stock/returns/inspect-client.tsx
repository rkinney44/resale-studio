"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Field, Select, Textarea } from "@/components/ui";
import { inspectItemAction } from "../actions";

const CONDITIONS: [string, string][] = [["new_with_tags", "New with tags"], ["new_without_tags", "New without tags"], ["like_new", "Like new"], ["good", "Good"], ["fair", "Fair"], ["poor", "Poor"], ["for_parts", "For parts"]];

/** Look the item over, then choose: back in stock (as it was, or with a new condition), damaged, or written off on the item's page. */
export function Inspect({ itemId, itemCode, status, condition, defects, canFin }: { itemId: string; itemCode: string; status: "returned" | "damaged"; condition: string | null; defects: string | null; canFin: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [cond, setCond] = useState(condition ?? ""); const [flaws, setFlaws] = useState(defects ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const go = (outcome: "restock" | "damaged", detailed: boolean) => start(async () => {
    setError(null);
    const r = await inspectItemAction(itemId, { outcome, condition: detailed ? cond : "", defects: detailed ? flaws : defects ?? "" });
    if (!r.ok) { setError(r.error); if (outcome === "damaged") setOpen(true); return; }
    router.refresh();
  });
  return (
    <div className="mt-3 space-y-2">
      {!open ? (
        <div className="grid gap-2 sm:grid-cols-2">
          <Button type="button" disabled={pending} onClick={() => go("restock", false)}>{pending ? "Saving…" : status === "damaged" ? "It's fine now. Back in stock" : "Looks fine. Back in stock"}</Button>
          <Button type="button" variant="secondary" disabled={pending} onClick={() => setOpen(true)}>{status === "damaged" ? "Change condition or flaws" : "Something's different"}</Button>
        </div>
      ) : (
        <div className="space-y-3 rounded-2xl bg-ivory-deep p-3">
          <Field label="Condition now"><Select value={cond} onChange={(e) => setCond(e.target.value)}><option value="">Not set</option>{CONDITIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
          <Field label="Flaws" hint="What a buyer should know, or what's wrong with it."><Textarea value={flaws} onChange={(e) => setFlaws(e.target.value)} rows={3} maxLength={1000} /></Field>
          <div className="grid gap-2 sm:grid-cols-2">
            <Button type="button" disabled={pending} onClick={() => go("restock", true)}>{pending ? "Saving…" : "Back in stock like this"}</Button>
            {status === "returned" && <Button type="button" variant="danger" disabled={pending} onClick={() => go("damaged", true)}>Mark damaged</Button>}
          </div>
          <button type="button" className="min-h-11 text-sm underline" onClick={() => { setOpen(false); setError(null); }}>Never mind</button>
        </div>
      )}
      {error && <p role="alert" className="rounded-2xl bg-rose-soft px-4 py-2 text-sm text-rose">{error}</p>}
      <p className="text-sm text-charcoal-soft">
        Not worth selling at all? <Link href={`/inventory/${itemCode}`} className="underline">Open {itemCode}</Link> to write it off{canFin ? "" : " (the owner does this)"}. Writing off is done on the item&apos;s own page because it records the loss.
      </p>
    </div>
  );
}
