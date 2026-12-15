"use client";
import { useState, useTransition } from "react";
import { Scanner } from "@/components/scanner";
import { Badge, Button, Card, Field, Input, Notice, Select, Thumb } from "@/components/ui";
import { fmtCents, parseCents } from "@/lib/money";
import { estimateFees, type ChannelFees } from "@/server/core";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import { plainAmount } from "../../money/_ui/format";
import { lookupItemAction, recordSaleAction, type LookedUp } from "../actions";

type Channel = ChannelFees & { id: string; name: string };

export function SaleForm({ channels, initialItem, initialError, today, trackTax = false }: { channels: Channel[]; initialItem: LookedUp | null; initialError: string | null; today: string; trackTax?: boolean }) {
  const [item, setItem] = useState<LookedUp | null>(initialItem);
  const [lookupError, setLookupError] = useState<string | null>(initialError);
  const [looking, startLookup] = useTransition();
  const [v, setV] = useState({ price: initialItem?.listed_cents != null ? plainAmount(initialItem.listed_cents) : "", discount: "", shipping_charged: "", shipping_cost: "", channel_id: "", marketplace_fee: "", processing_fee: "" });
  const [inPerson, setInPerson] = useState(false);
  const [actualFees, setActualFees] = useState(false);
  const set = (k: keyof typeof v, val: string) => setV((p) => ({ ...p, [k]: val }));

  const scan = (code: string) => startLookup(async () => {
    setLookupError(null);
    const r = await lookupItemAction(code);
    if (!r.ok) { setItem(null); setLookupError(r.error); return; }
    setItem(r.data);
    if (r.data.listed_cents != null) setV((p) => (p.price ? p : { ...p, price: plainAmount(r.data.listed_cents!) }));
  });

  const channel = channels.find((c) => c.id === v.channel_id) ?? null;
  const price = parseCents(v.price), discount = parseCents(v.discount) ?? 0;
  const shipCharged = inPerson ? 0 : parseCents(v.shipping_charged) ?? 0, shipCost = inPerson ? 0 : parseCents(v.shipping_cost) ?? 0;
  const buyerPaid = price === null ? null : price - discount + shipCharged;
  const est = estimateFees(channel, Math.max(0, buyerPaid ?? 0));
  const mFee = actualFees ? parseCents(v.marketplace_fee) ?? 0 : est.marketplace, pFee = actualFees ? parseCents(v.processing_fee) ?? 0 : est.processing;
  const beforeCost = buyerPaid === null ? null : buyerPaid - mFee - pFee - shipCost;
  const profit = beforeCost === null || !item || item.cost_cents === null ? null : beforeCost - item.cost_cents;
  const feesNotSet = !!channel && channel.fee_percent_bp === 0 && channel.processing_percent_bp === 0 && channel.processing_fixed_cents === 0;

  return (
    <div className="space-y-4">
      <Card>
        <p className="mb-2 text-sm font-medium text-charcoal-soft">Which item sold?</p>
        <Scanner onScan={scan} placeholder="Scan or type the item number" />
        {looking && <p className="mt-2 text-sm text-charcoal-soft" role="status">Looking it up…</p>}
        {lookupError && <div className="mt-3" role="alert"><Notice tone="rose">{lookupError}</Notice></div>}
        {item && (
          <div className="mt-3 flex items-center gap-3 rounded-2xl bg-ivory-deep p-3 animate-pop">
            <Thumb src={item.photo_url} alt={item.display_name} className="h-16 w-16 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{item.display_name}</div>
              <div className="text-sm text-charcoal-soft">{item.item_code}{item.size ? ` · ${item.size}` : ""}{item.color ? ` · ${item.color}` : ""}</div>
              <div className="mt-1">{item.cost_cents === null ? <Badge tone="neutral">Cost unknown</Badge> : <Badge tone={item.cost_status === "estimated" ? "amber" : "sage"}>Cost {fmtCents(item.cost_cents)}{item.cost_status === "estimated" ? " (best guess)" : ""}</Badge>}</div>
            </div>
          </div>
        )}
        {item?.blocked && <div className="mt-3" role="alert"><Notice tone="rose">{item.blocked}</Notice></div>}
      </Card>

      {item && !item.blocked && (
        <ActionForm action={recordSaleAction} className="space-y-4">
          <input type="hidden" name="item_id" value={item.id} />
          {item.onHold && (
            <div role="alert"><Notice tone="amber" title="This item is on hold">
              Someone set it aside so it wouldn&apos;t be sold. Release the hold first if you can. If it really did sell, tick the box and the override is written to the change history.
              <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-3"><input type="checkbox" name="override_hold" required className="h-5 w-5 accent-[#33302d]" /><span className="font-medium">Sell it anyway</span></label>
              <div className="mt-2"><Field label="Why? (kept in the change history)"><Input name="override_reason" required maxLength={300} placeholder="Buyer changed her mind; sold on Whatnot instead" /></Field></div>
            </Notice></div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Sold for"><Input name="price" inputMode="decimal" placeholder="0.00" required value={v.price} onChange={(e) => set("price", e.target.value)} /></Field>
            <Field label="Discount given" hint="Coupons, offers"><Input name="discount" inputMode="decimal" placeholder="0.00" value={v.discount} onChange={(e) => set("discount", e.target.value)} /></Field>
          </div>
          <Field label="Where did it sell?">
            <Select name="channel_id" value={v.channel_id} onChange={(e) => set("channel_id", e.target.value)}>
              <option value="">Not recorded</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </Field>
          <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl border border-taupe-soft bg-paper p-3">
            <input type="checkbox" name="in_person" checked={inPerson} onChange={(e) => setInPerson(e.target.checked)} className="h-5 w-5 accent-[#33302d]" />
            <span>Sold in person, no shipping<span className="block text-sm text-charcoal-soft">The buyer has it already, so nothing goes to Orders.</span></span>
          </label>
          {!inPerson && (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Shipping the buyer paid"><Input name="shipping_charged" inputMode="decimal" placeholder="0.00" value={v.shipping_charged} onChange={(e) => set("shipping_charged", e.target.value)} /></Field>
              <Field label="Shipping I paid" hint="The label cost"><Input name="shipping_cost" inputMode="decimal" placeholder="0.00" value={v.shipping_cost} onChange={(e) => set("shipping_cost", e.target.value)} /></Field>
              <Field label="Buyer" hint="Optional"><Input name="buyer" autoComplete="off" /></Field>
              <Field label="Order number" hint="Optional"><Input name="order_number" autoComplete="off" /></Field>
            </div>
          )}

          <div className="rounded-2xl border border-taupe-soft bg-paper p-3">
            <div className="flex items-center justify-between gap-2"><span className="font-medium">Fees</span>{actualFees ? <Badge tone="sage">Actual amounts</Badge> : <Badge tone="amber">Estimate</Badge>}</div>
            {!actualFees ? (
              <>
                <p className="mt-1 text-sm text-charcoal-soft">
                  {!channel ? "No marketplace chosen, so no fees are assumed." : feesNotSet ? `Fee rates for ${channel.name} haven't been entered in Where I Sell yet, so the estimate is $0.00. You can type the real fees instead.`
                    : `Estimated from your ${channel.name} fee settings${channel.fees_verified ? "" : " (not yet confirmed against their fee page)"}: marketplace ${fmtCents(est.marketplace)}, payment ${fmtCents(est.processing)}.`}
                </p>
                <Button type="button" variant="secondary" size="sm" className="mt-2" onClick={() => { setActualFees(true); setV((p) => ({ ...p, marketplace_fee: plainAmount(est.marketplace), processing_fee: plainAmount(est.processing) })); }}>I know the actual fees</Button>
              </>
            ) : (
              <>
                <input type="hidden" name="fees_actual" value="1" />
                <div className="mt-2 grid grid-cols-2 gap-3">
                  <Field label="Marketplace fee"><Input name="marketplace_fee" inputMode="decimal" placeholder="0.00" value={v.marketplace_fee} onChange={(e) => set("marketplace_fee", e.target.value)} /></Field>
                  <Field label="Payment fee"><Input name="processing_fee" inputMode="decimal" placeholder="0.00" value={v.processing_fee} onChange={(e) => set("processing_fee", e.target.value)} /></Field>
                </div>
                <button type="button" className="mt-1 min-h-11 text-sm text-charcoal-soft underline" onClick={() => setActualFees(false)}>Use the estimate instead</button>
              </>
            )}
          </div>
          {trackTax && <Field label="Sales tax collected from the buyer" hint="On top of the price. It isn't income and never counts as sales. Leave blank if you don't know it yet: it's kept as unknown, not as zero."><Input name="sales_tax" inputMode="decimal" placeholder="Unknown" /></Field>}
          <Field label="Date sold"><Input type="date" name="sold_on" defaultValue={today} max={today} /></Field>

          <div className="rounded-2xl bg-ivory-deep p-3 text-sm" aria-live="polite">
            <div className="mb-1 font-medium">What you keep <span className="font-normal text-charcoal-soft">(preview)</span></div>
            {buyerPaid === null ? <p className="text-charcoal-soft">Enter the price to see the breakdown.</p> : (
              <dl className="space-y-0.5 tabular-nums">
                <div className="flex justify-between"><dt>Buyer pays</dt><dd>{fmtCents(buyerPaid)}</dd></div>
                <div className="flex justify-between"><dt>Fees{actualFees ? "" : " (estimate)"}</dt><dd>-{fmtCents(mFee + pFee)}</dd></div>
                {!inPerson && <div className="flex justify-between"><dt>Shipping I paid</dt><dd>-{fmtCents(shipCost)}</dd></div>}
                <div className="flex justify-between"><dt>What the item cost me</dt><dd>{item.cost_cents === null ? <em className="text-taupe-deep">Unknown</em> : `-${fmtCents(item.cost_cents)}`}</dd></div>
                <div className="flex justify-between border-t border-taupe pt-1 text-base font-semibold"><dt>Profit</dt><dd>{profit === null ? <em className="font-normal text-taupe-deep">Can&apos;t say yet: cost unknown</em> : fmtCents(profit)}</dd></div>
              </dl>
            )}
          </div>
          <Submit size="lg" className="w-full" pendingText="Recording…">Record sale</Submit>
        </ActionForm>
      )}
    </div>
  );
}
