"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input } from "@/components/ui";
import { createDraftAction } from "../actions";

export type PlaceOption = { id: string | null; name: string; blocked: string | null; note: string | null };

export function ChoosePlace({ target, places, maxQty }: {
  target: { itemId?: string; productId?: string; variantId?: string | null }; places: PlaceOption[]; maxQty?: number;
}) {
  const router = useRouter();
  const [qty, setQty] = useState(String(maxQty ?? 1));
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null | undefined>(undefined);
  const [pending, start] = useTransition();
  const pick = (id: string | null) => {
    setError(null); setPendingId(id);
    start(async () => {
      const r = await createDraftAction({ ...target, channelId: id, quantity: maxQty ? Number(qty) : undefined });
      if (!r.ok) { setError(r.error); return; }
      router.push(`/listings/${r.data.id}${r.data.warn ? `?note=${encodeURIComponent(r.data.warn)}` : ""}`);
    });
  };
  return (
    <div className="space-y-3">
      {maxQty !== undefined && <Field label="How many to list together" hint={`${maxQty} in stock and not listed.`}><Input type="number" inputMode="numeric" min={1} max={maxQty} value={qty} onChange={(e) => setQty(e.target.value)} /></Field>}
      <ul className="space-y-2">
        {places.map((p) => (
          <li key={p.id ?? "none"} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{p.name}</div>
                {p.blocked && <p className="mt-0.5 text-sm text-rose"><span className="font-semibold">Not available: </span>{p.blocked}</p>}
                {!p.blocked && p.note && <p className="mt-0.5 text-sm text-[#8a6420]">{p.note}</p>}
              </div>
              <Button type="button" variant={p.blocked ? "secondary" : "primary"} disabled={!!p.blocked || pending} onClick={() => pick(p.id)}>
                {pending && pendingId === p.id ? "Starting…" : "Start draft"}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="rounded-2xl bg-rose-soft px-4 py-3 text-sm text-rose">{error}</p>}
    </div>
  );
}
