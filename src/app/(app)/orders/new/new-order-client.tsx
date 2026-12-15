"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Scanner } from "@/components/scanner";
import { Button, Card, CardTitle, Field, Input, Select, Textarea, Thumb } from "@/components/ui";
import { createOrderAction, lookupItemAction } from "../actions";
import { alarm, chime } from "../_components/client";

type Line = { itemId: string; itemCode: string; name: string; photoUrl: string | null; location: string | null; price: string; holdText: string | null; anyway: boolean; why: string };

export function NewOrderClient({ channels }: { channels: { id: string; name: string }[] }) {
  const router = useRouter();
  const [lines, setLines] = useState<Line[]>([]);
  const [scanMsg, setScanMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [channelId, setChannelId] = useState(""); const [orderNo, setOrderNo] = useState(""); const [buyer, setBuyer] = useState("");
  const [shipBy, setShipBy] = useState(""); const [notes, setNotes] = useState(""); const [shipping, setShipping] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  async function onScan(code: string) {
    setScanMsg(null);
    const r = await lookupItemAction(code);
    if (!r.ok) { setScanMsg({ ok: false, text: r.error }); alarm(); return; }
    const it = r.data;
    if (lines.some((l) => l.itemId === it.id)) { setScanMsg({ ok: false, text: `${it.item_code} is already in this order.` }); return; }
    chime();
    setLines((ls) => [...ls, { itemId: it.id, itemCode: it.item_code, name: it.display_name, photoUrl: it.photoUrl, location: it.location_code,
      price: it.listed_price_cents != null ? (it.listed_price_cents / 100).toFixed(2) : "", holdText: it.holdText, anyway: false, why: "" }]);
    if (it.holdText) { alarm(); setScanMsg({ ok: false, text: `${it.item_code} is on hold: ${it.holdText}. It's in the list below, but it can't be sold unless you choose "Sell it anyway" and say why. Or remove it from this order.` }); }
    else setScanMsg({ ok: true, text: `Added ${it.item_code}. Scan the next one, or fill in the order below.` });
  }

  function submit(e: React.FormEvent) {
    e.preventDefault(); setError(null);
    if (!lines.length) { setError("Scan at least one item for this order."); return; }
    const stuck = lines.find((l) => l.holdText && !(l.anyway && l.why.trim().length >= 2));
    if (stuck) { setError(`${stuck.itemCode} is on hold. Choose "Sell it anyway" and say why, or remove it from this order.`); return; }
    start(async () => {
      // the ship-by day is sent as a plain date; the server reads it as the end of that day in the business time zone
      const r = await createOrderAction({ channelId, externalOrderId: orderNo, buyer, shipBy, packingNotes: notes, shippingCharged: shipping,
        lines: lines.map((l) => ({ itemId: l.itemId, itemCode: l.itemCode, price: l.price, overrideReason: l.holdText && l.anyway ? l.why : "" })) });
      if (!r.ok) { setError(r.error); return; }
      router.push(`/orders/${r.data.orderId}`);
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Card>
        <CardTitle>1. Scan what sold</CardTitle>
        <div className="mt-3"><Scanner onScan={onScan} placeholder="Scan or type an item number" /></div>
        {scanMsg && <p role={scanMsg.ok ? "status" : "alert"} className={`mt-2 rounded-2xl px-4 py-2 text-sm ${scanMsg.ok ? "bg-sage-soft text-sage-deep" : "bg-rose-soft text-rose"}`}>{scanMsg.text}</p>}
        {lines.length === 0 ? <p className="mt-3 text-sm text-charcoal-soft">Nothing scanned yet. Each item you scan becomes one line of the order.</p> : (
          <ul className="mt-3 space-y-3">
            {lines.map((l, n) => (
              <li key={l.itemId} className="flex flex-wrap items-center gap-3">
                <Thumb src={l.photoUrl} alt={l.name} className="h-16 w-16 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{l.name}</div>
                  <div className="text-sm text-charcoal-soft">{l.itemCode}{l.location ? ` · shelf/bin ${l.location}` : ""}</div>
                  <button type="button" className="text-sm underline" onClick={() => setLines((ls) => ls.filter((x) => x.itemId !== l.itemId))}>Remove</button>
                </div>
                <label className="w-28 shrink-0">
                  <span className="mb-1 block text-xs text-charcoal-soft">Sold for</span>
                  <Input value={l.price} inputMode="decimal" placeholder="0.00" aria-label={`Price ${l.itemCode} sold for`} required
                    onChange={(e) => setLines((ls) => ls.map((x, i) => (i === n ? { ...x, price: e.target.value } : x)))} />
                </label>
                {l.holdText && (
                  <div className="w-full space-y-2 rounded-2xl border-2 border-amber bg-amber-soft p-3 text-[#8a6420]">
                    <p className="font-semibold">On hold: {l.holdText}</p>
                    <p className="text-sm">A held item isn&apos;t sold unless you say so here.</p>
                    <label className="flex min-h-11 items-center gap-3">
                      <input type="checkbox" className="h-5 w-5" checked={l.anyway} onChange={(e) => setLines((ls) => ls.map((x, i) => (i === n ? { ...x, anyway: e.target.checked } : x)))} />
                      <span className="font-medium">Sell it anyway</span>
                    </label>
                    {l.anyway && (
                      <Field label="Why is it OK to sell?" hint="Kept with the hold's history and on the order.">
                        <Input value={l.why} required minLength={2} maxLength={200} onChange={(e) => setLines((ls) => ls.map((x, i) => (i === n ? { ...x, why: e.target.value } : x)))} />
                      </Field>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card className="space-y-3">
        <CardTitle>2. The order</CardTitle>
        <Field label="Where it sold">
          <Select value={channelId} onChange={(e) => setChannelId(e.target.value)} required>
            <option value="">Choose…</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field label="Order number" hint="From the marketplace. Optional for direct sales."><Input value={orderNo} onChange={(e) => setOrderNo(e.target.value)} autoCorrect="off" /></Field>
        <Field label="Buyer" hint="Optional. A name or username."><Input value={buyer} onChange={(e) => setBuyer(e.target.value)} /></Field>
        <Field label="Ship by"><Input type="date" value={shipBy} onChange={(e) => setShipBy(e.target.value)} /></Field>
        <Field label="Shipping the buyer paid" hint="Optional."><Input value={shipping} onChange={(e) => setShipping(e.target.value)} inputMode="decimal" placeholder="e.g. 4.99" /></Field>
        <Field label="Packing note" hint="Optional. Shown to whoever packs it."><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      </Card>
      <p className="text-sm text-charcoal-soft">Marketplace fees are filled in as estimates from the fee settings under Where I Sell, and can be corrected on each sale later.</p>
      {error && <p role="alert" className="rounded-2xl bg-rose-soft px-4 py-3 text-sm text-rose">{error}</p>}
      <Button type="submit" size="lg" className="w-full" disabled={pending}>{pending ? "Saving…" : lines.length > 1 ? `Create order with ${lines.length} items` : "Create order"}</Button>
    </form>
  );
}
