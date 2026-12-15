"use client";
import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Scanner } from "@/components/scanner";
import { Button, Field, Input, Progress, Select } from "@/components/ui";
import { markPackedAction, markShippedAction, scanPackAction, setShippingCostAction } from "../actions";
import { alarm, chime } from "../_components/client";
import { bannerFor, ScanBanner, type Banner } from "../_components/scan-banner";

/** Packing: every physical item must be scanned before "Packed" unlocks. A wrong item is refused loudly. */
export function PackStep({ orderId, lines }: { orderId: string; lines: { itemCode: string; name: string; scanned: boolean }[] }) {
  const router = useRouter();
  const [scanned, setScanned] = useState<Set<string>>(() => new Set(lines.filter((l) => l.scanned).map((l) => l.itemCode)));
  const [banner, setBanner] = useState<Banner>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const done = lines.filter((l) => scanned.has(l.itemCode)).length, all = lines.length > 0 && done === lines.length;

  async function onScan(code: string) {
    setBusy(true); setError(null);
    const r = await scanPackAction(orderId, code);
    setBusy(false);
    if (!r.ok) { setBanner({ tone: "warn", title: r.error }); alarm(); return; }
    const out = r.data;
    setBanner(bannerFor(out, (o) => o.orderComplete ? `All ${o.total} scanned. Ready to mark packed.` : `Got ${o.itemCode}. ${o.done} of ${o.total} scanned.`));
    if (out.result === "ok") { chime(); setScanned((s) => new Set(s).add(out.itemCode)); router.refresh(); }
    else if (out.result === "wrong") alarm();
  }

  return (
    <div className="space-y-3">
      <Scanner onScan={onScan} paused={busy || all} placeholder="Scan each item into the box" />
      <ScanBanner banner={banner} expectedLabel="Still needed for this order" />
      <Progress value={done} max={lines.length} label="Scanned" />
      <p className="text-center font-display text-xl" aria-live="polite">{done} of {lines.length} scanned</p>
      <Button size="lg" className="w-full" disabled={!all || pending}
        onClick={() => start(async () => { const r = await markPackedAction(orderId); if (!r.ok) setError(r.error); else router.refresh(); })}>
        {pending ? "Saving…" : "Packed"}
      </Button>
      {!all && <p className="text-center text-sm text-charcoal-soft">Packed unlocks once every item has been scanned.</p>}
      {error && <p role="alert" className="rounded-2xl bg-rose-soft px-4 py-2 text-sm text-rose">{error}</p>}
    </div>
  );
}

const CARRIERS = ["USPS", "UPS", "FedEx", "DHL", "Other"];

export function ShipStep({ orderId, canCost }: { orderId: string; canCost: boolean }) {
  const router = useRouter();
  const [carrier, setCarrier] = useState(""); const [tracking, setTracking] = useState(""); const [cost, setCost] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); setError(null); start(async () => {
      const r = await markShippedAction(orderId, { carrier, tracking, shippingCost: canCost ? cost : "" });
      if (!r.ok) setError(r.error); else router.refresh();
    }); }}>
      <Field label="Carrier">
        <Select value={carrier} onChange={(e) => setCarrier(e.target.value)}>
          <option value="">Choose (optional)</option>{CARRIERS.map((c) => <option key={c}>{c}</option>)}
        </Select>
      </Field>
      <Field label="Tracking number" hint="Optional. Scan it off the label or type it."><Input value={tracking} onChange={(e) => setTracking(e.target.value)} autoCapitalize="characters" autoCorrect="off" /></Field>
      {canCost && <Field label="What shipping cost you" hint="Optional. Leave blank if you don't know yet; you can add it later."><Input value={cost} onChange={(e) => setCost(e.target.value)} inputMode="decimal" placeholder="e.g. 5.25" /></Field>}
      <Button type="submit" size="lg" className="w-full" disabled={pending}>{pending ? "Saving…" : "Mark shipped"}</Button>
      {error && <p role="alert" className="rounded-2xl bg-rose-soft px-4 py-2 text-sm text-rose">{error}</p>}
    </form>
  );
}

export function ShippingCostForm({ orderId }: { orderId: string }) {
  const router = useRouter();
  const [cost, setCost] = useState(""); const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => {
      const r = await setShippingCostAction(orderId, cost);
      if (!r.ok) setMsg({ ok: false, text: r.error }); else { setMsg({ ok: true, text: "Saved. It's split evenly across the items in this order." }); setCost(""); router.refresh(); }
    }); }}>
      <Field label="What shipping cost you" className="min-w-0 flex-1"><Input value={cost} onChange={(e) => setCost(e.target.value)} inputMode="decimal" placeholder="e.g. 5.25" required /></Field>
      <Button type="submit" variant="secondary" disabled={pending}>{pending ? "Saving…" : "Save cost"}</Button>
      {msg && <p role={msg.ok ? "status" : "alert"} className={`w-full text-sm ${msg.ok ? "text-sage-deep" : "text-rose"}`}>{msg.text}</p>}
    </form>
  );
}

/** Upload a label that was made on the marketplace. PDF or image, sent to a signed-in-only route. */
export function LabelUpload({ orderId, hasLabel }: { orderId: string; hasLabel: boolean }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  async function upload(file: File) {
    setBusy(true); setMsg(null);
    try {
      const body = new FormData(); body.append("file", file);
      const res = await fetch(`/api/orders/${orderId}/label`, { method: "POST", body });
      const text = await res.text();
      if (!res.ok) setMsg({ ok: false, text: text || "The label couldn't be saved." });
      else { setMsg({ ok: true, text: "Label attached." }); router.refresh(); }
    } catch { setMsg({ ok: false, text: "The upload didn't go through. Check your connection and try again." }); }
    setBusy(false);
    if (input.current) input.current.value = "";
  }
  return (
    <div>
      <input ref={input} type="file" accept="application/pdf,image/png,image/jpeg" className="sr-only" id={`label-${orderId}`} onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); }} />
      <label htmlFor={`label-${orderId}`} className="inline-flex h-12 cursor-pointer items-center justify-center rounded-full border border-taupe-soft bg-paper px-5 font-medium hover:bg-ivory-deep focus-within:outline focus-within:outline-2 focus-within:outline-sage-deep">
        {busy ? "Uploading…" : hasLabel ? "Replace label file" : "Add label file"}
      </label>
      {msg && <p role={msg.ok ? "status" : "alert"} className={`mt-2 text-sm ${msg.ok ? "text-sage-deep" : "text-rose"}`}>{msg.text}</p>}
    </div>
  );
}
