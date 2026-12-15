"use client";
import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Scanner, scanFeedback } from "@/components/scanner";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { prepareUploads } from "@/lib/upload-client";
import {
  addOrderItemAction, lookupItemAction, markShippedAction, removeOrderItemAction, setShippingCostAction,
  stepBackOrderAction, updateOrderAction, uploadLabelAction, type OrderEditForm,
} from "../actions";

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

/** Upload a label that was made on the marketplace. PDF or image. Large files go straight to private storage first. */
export function LabelUpload({ orderId, hasLabel }: { orderId: string; hasLabel: boolean }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  async function upload(file: File) {
    setBusy(true); setMsg(null);
    try {
      const body = new FormData(); body.append("file", file);
      const r = await uploadLabelAction(orderId, await prepareUploads(body));
      if (!r.ok) setMsg({ ok: false, text: r.error });
      else { setMsg({ ok: true, text: "Label attached." }); router.refresh(); }
    } catch (e) { setMsg({ ok: false, text: e instanceof Error && /upload/i.test(e.message) ? e.message : "The upload didn't go through. Check your connection and try again." }); }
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

const Msg = ({ msg }: { msg: { ok: boolean; text: string } | null }) =>
  msg ? <p role={msg.ok ? "status" : "alert"} className={`rounded-2xl px-4 py-2 text-sm ${msg.ok ? "bg-sage-soft text-sage-deep" : "bg-rose-soft text-rose"}`}>{msg.text}</p> : null;

/** Correct the order's details after it was created. "all" shows the fields only the owner or a partner may change. */
export function EditOrder({ orderId, all, initial }: { orderId: string; all: boolean; initial: Required<OrderEditForm> }) {
  const router = useRouter();
  const [f, setF] = useState(initial);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const dirty = JSON.stringify(f) !== JSON.stringify(initial);
  const bind = (k: keyof OrderEditForm) => ({ value: f[k], onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => { setF({ ...f, [k]: e.target.value }); setMsg(null); } });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => {
      // send only what this person may change, and only what they actually changed
      const send: OrderEditForm = {};
      for (const k of Object.keys(f) as (keyof OrderEditForm)[]) if (f[k] !== initial[k] && (all || ["packingNotes", "carrier", "tracking"].includes(k))) send[k] = f[k];
      const r = await updateOrderAction(orderId, send);
      if (!r.ok) setMsg({ ok: false, text: r.error }); else { setMsg({ ok: true, text: r.data.changed.length ? "Saved. The change is in the history below." : "Nothing changed." }); router.refresh(); }
    }); }}>
      {all && (
        <>
          <Field label="Buyer"><Input {...bind("buyer")} maxLength={120} /></Field>
          <Field label="Order number" hint="From the marketplace."><Input {...bind("externalOrderId")} autoCorrect="off" maxLength={80} /></Field>
          <Field label="Ship by" hint="Clear the date if there isn't a deadline."><Input type="date" {...bind("shipByDate")} /></Field>
        </>
      )}
      <Field label="Packing note" hint="Shown to whoever packs it."><Textarea {...bind("packingNotes")} maxLength={1000} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Carrier"><Select {...bind("carrier")}><option value="">None</option>{[...new Set([...CARRIERS, initial.carrier].filter(Boolean))].map((c) => <option key={c}>{c}</option>)}</Select></Field>
        <Field label="Tracking number"><Input {...bind("tracking")} autoCapitalize="characters" autoCorrect="off" maxLength={80} /></Field>
      </div>
      <Button type="submit" variant="secondary" className="w-full" disabled={pending || !dirty}>{pending ? "Saving…" : "Save changes"}</Button>
      <Msg msg={msg} />
    </form>
  );
}

/** Undo a step that was tapped by mistake. A reason is required and is kept in the order's history. */
export function StepBack({ orderId, current, options }: { orderId: string; current: string; options: { value: string; label: string }[] }) {
  const router = useRouter();
  const [to, setTo] = useState(options[0]?.value ?? ""); const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => {
      const r = await stepBackOrderAction(orderId, to, reason);
      if (!r.ok) { setMsg({ ok: false, text: r.error }); return; }
      setReason(""); setMsg({ ok: true, text: "Moved back." }); router.refresh();
    }); }}>
      <Field label={`Now ${current}. Move back to`}>
        <Select value={to} onChange={(e) => setTo(e.target.value)}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</Select>
      </Field>
      <Field label="Why?" hint="For example: tapped Shipped by mistake."><Input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} maxLength={300} /></Field>
      <Button type="submit" variant="secondary" className="w-full" disabled={pending || !to}>{pending ? "Saving…" : "Move it back"}</Button>
      <Msg msg={msg} />
    </form>
  );
}

/** Take one item off an order that hasn't shipped. Its sale is undone and it becomes available again. */
export function RemoveLine({ orderId, saleId, itemCode, last }: { orderId: string; saleId: string; itemCode: string; last: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false); const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  if (!open) return <button type="button" className="mt-1 block min-h-11 text-left text-sm underline" onClick={() => setOpen(true)}>Take this off the order</button>;
  return (
    <div className="mt-2 space-y-2 rounded-2xl bg-ivory-deep p-3">
      <p className="text-sm">{last ? `${itemCode} is the only item, so taking it off cancels the whole order.` : `${itemCode} comes off this order.`} Its sale is undone and it goes back to being available.</p>
      <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why? (optional)" aria-label={`Why ${itemCode} is coming off the order`} maxLength={300} />
      <div className="flex gap-2">
        <Button type="button" variant="danger" disabled={pending} onClick={() => start(async () => {
          const r = await removeOrderItemAction(orderId, saleId, reason);
          if (!r.ok) { setError(r.error); return; }
          setOpen(false); router.refresh();
        })}>{pending ? "Working…" : "Take it off"}</Button>
        <Button type="button" variant="ghost" disabled={pending} onClick={() => { setOpen(false); setError(null); }}>Keep it</Button>
      </div>
      {error && <p role="alert" className="text-sm text-rose">{error}</p>}
    </div>
  );
}

/** Add another item to an order that hasn't shipped. An item on hold is refused unless she chooses to sell it anyway and says why. */
export function AddItem({ orderId, needsRescan }: { orderId: string; needsRescan: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [item, setItem] = useState<{ code: string; name: string; holdText: string | null } | null>(null);
  const [price, setPrice] = useState(""); const [anyway, setAnyway] = useState(false); const [why, setWhy] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const reset = () => { setItem(null); setPrice(""); setAnyway(false); setWhy(""); };
  async function onScan(code: string) {
    setMsg(null);
    const r = await lookupItemAction(code);
    if (!r.ok) { setMsg({ ok: false, text: r.error }); scanFeedback("error"); return; }
    scanFeedback("success");
    setItem({ code: r.data.item_code, name: r.data.display_name, holdText: r.data.holdText });
    setPrice(r.data.listed_price_cents != null ? (r.data.listed_price_cents / 100).toFixed(2) : ""); setAnyway(false); setWhy("");
  }
  if (!open) return <Button type="button" variant="secondary" className="w-full" onClick={() => setOpen(true)}>Add an item to this order</Button>;
  return (
    <div className="space-y-3">
      <h3 className="font-medium">Add an item to this order</h3>
      {needsRescan && <p className="text-sm text-charcoal-soft">This order goes back to Awaiting, because the new item still has to be pulled and scanned.</p>}
      {!item ? <Scanner onScan={onScan} placeholder="Scan or type the item number" /> : (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => {
          const r = await addOrderItemAction(orderId, { code: item.code, price, overrideReason: anyway ? why : "" });
          if (!r.ok) { setMsg({ ok: false, text: r.error }); return; }
          setMsg({ ok: true, text: `Added ${r.data.itemCode}.${r.data.delistTasks ? " It is still listed somewhere else: see Listings to update." : ""}` }); reset(); setOpen(false); router.refresh();
        }); }}>
          <p className="font-medium">{item.code} · {item.name}</p>
          {item.holdText && (
            <div className="space-y-2 rounded-2xl border-2 border-amber bg-amber-soft p-3 text-[#8a6420]">
              <p className="font-semibold">This item is on hold: {item.holdText}</p>
              <label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="h-5 w-5" checked={anyway} onChange={(e) => setAnyway(e.target.checked)} /><span className="font-medium">Sell it anyway</span></label>
              {anyway && <Field label="Why is it OK to sell?" hint="Kept with the hold's history."><Input value={why} onChange={(e) => setWhy(e.target.value)} required minLength={2} maxLength={200} /></Field>}
            </div>
          )}
          <Field label="Sold for"><Input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="0.00" required /></Field>
          <div className="flex gap-2">
            <Button type="submit" disabled={pending || (!!item.holdText && !anyway)}>{pending ? "Saving…" : "Add to order"}</Button>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => { reset(); setMsg(null); }}>Scan a different item</Button>
          </div>
          {item.holdText && !anyway && <p className="text-sm text-charcoal-soft">Tick “Sell it anyway” to continue, or release the hold first under Holds.</p>}
        </form>
      )}
      <Msg msg={msg} />
    </div>
  );
}
