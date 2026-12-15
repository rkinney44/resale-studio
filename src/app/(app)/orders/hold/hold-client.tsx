"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Scanner } from "@/components/scanner";
import { holdItemAction } from "../actions";
import { alarm, chime } from "../_components/client";

export function HoldScanner() {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function onScan(code: string) {
    const r = await holdItemAction(code);
    if (!r.ok) { setMsg({ ok: false, text: r.error }); alarm(); return; }
    chime(); setMsg({ ok: true, text: `${r.data.itemCode} is on hold. (${r.data.name})` }); router.refresh();
  }
  return (
    <div>
      <Scanner onScan={onScan} placeholder="Scan an item to hold it" />
      {msg && <p role={msg.ok ? "status" : "alert"} className={`mt-2 rounded-2xl px-4 py-2 text-sm ${msg.ok ? "bg-sage-soft text-sage-deep" : "bg-rose-soft text-rose"}`}>{msg.text}</p>}
    </div>
  );
}
