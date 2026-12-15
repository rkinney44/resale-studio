"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Scanner } from "@/components/scanner";
import { Field, Input } from "@/components/ui";
import { holdItemAction } from "../actions";
import { alarm, chime } from "../_components/client";

/** Say why and (optionally) until when, then scan. The reason stays filled in so several items can be held for the same thing. */
export function HoldScanner({ today }: { today: string }) {
  const router = useRouter();
  const [reason, setReason] = useState(""); const [until, setUntil] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function onScan(code: string) {
    if (reason.trim().length < 2) { setMsg({ ok: false, text: "First say why it's on hold, then scan." }); alarm(); return; }
    const r = await holdItemAction(code, { reason, until });
    if (!r.ok) { setMsg({ ok: false, text: r.error }); alarm(); return; }
    chime();
    setMsg({ ok: true, text: `${r.data.itemCode} is on hold. (${r.data.name})${r.data.listingTasks ? ` It is still listed in ${r.data.listingTasks === 1 ? "one place" : `${r.data.listingTasks} places`}: pause or remove it there now. It's on your Listings to update list.` : ""}` });
    router.refresh();
  }
  return (
    <div className="space-y-3">
      <Field label="Why is it on hold?" hint="For example: for Dana, paying Friday."><Input value={reason} onChange={(e) => { setReason(e.target.value); setMsg(null); }} maxLength={200} /></Field>
      <Field label="Hold until" hint="Optional. The hold lifts by itself after this day."><Input type="date" min={today} value={until} onChange={(e) => setUntil(e.target.value)} /></Field>
      <Scanner onScan={onScan} placeholder="Scan an item to hold it" />
      {msg && <p role={msg.ok ? "status" : "alert"} className={`rounded-2xl px-4 py-2 text-sm ${msg.ok ? "bg-sage-soft text-sage-deep" : "bg-rose-soft text-rose"}`}>{msg.text}</p>}
    </div>
  );
}
