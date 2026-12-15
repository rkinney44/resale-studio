"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Card, CardTitle, Field, Input, Select, Textarea } from "@/components/ui";
import { updateChannelAction, type ChannelForm } from "../actions";

const STATUS = [["not_set_up", "Not set up yet"], ["active", "Active"], ["restricted", "Restricted"], ["suspended", "Suspended"], ["closed", "Closed"], ["historical", "Past sales only"]];
const YN = [["unknown", "Not sure yet"], ["yes", "Yes"], ["no", "No"]];

function Toggle({ label, hint, checked, onChange, disabled }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="flex min-h-12 items-start gap-3 rounded-2xl border border-taupe-soft bg-paper px-4 py-3">
      <input type="checkbox" className="mt-1 h-5 w-5 shrink-0 accent-[var(--color-sage-deep)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span><span className="block font-medium">{label}</span>{hint && <span className="block text-sm text-charcoal-soft">{hint}</span>}</span>
    </label>
  );
}

export function ChannelFormView({ channelKey, initial, canEdit }: { channelKey: string; initial: ChannelForm; canEdit: boolean }) {
  const router = useRouter();
  const [f, setF] = useState<ChannelForm>(initial);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const set = <K extends keyof ChannelForm>(k: K, v: ChannelForm[K]) => { setF((x) => ({ ...x, [k]: v })); setMsg(null); };
  const text = (k: keyof ChannelForm) => ({ value: f[k] as string, disabled: !canEdit, onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => set(k, e.target.value as never) });
  const blocked = ["restricted", "suspended", "closed", "historical"].includes(f.account_status);
  const today = new Date(); const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;

  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => {
      const r = await updateChannelAction(channelKey, f);
      if (!r.ok) setMsg({ ok: false, text: r.error }); else { setMsg({ ok: true, text: "Saved." }); router.refresh(); }
    }); }}>
      <Card className="space-y-3">
        <CardTitle>Your account</CardTitle>
        <Field label="Name"><Input {...text("name")} required maxLength={60} /></Field>
        <Field label="Account status" hint="Set this to match what the marketplace says about your account.">
          <Select {...text("account_status")}>{STATUS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
        </Field>
        <Toggle label="I list here" hint={blocked ? "Not available while the account is restricted, suspended, closed or kept for past sales only." : "Turn on to prepare listings for this place."}
          checked={f.enabled && !blocked} disabled={!canEdit || blocked} onChange={(v) => set("enabled", v)} />
        <Field label="Allowed to sell as a business here?" hint="Some places have separate rules for business sellers. Check theirs.">
          <Select {...text("commercial_eligible")}>{YN.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
        </Field>
      </Card>

      <Card className="space-y-3">
        <CardTitle>Listing rules</CardTitle>
        <p className="text-sm text-charcoal-soft">Write these in your own words from the marketplace&apos;s help pages. Left blank means not checked yet.</p>
        <Field label="What you can sell there (categories)"><Textarea {...text("supported_categories")} /></Field>
        <Field label="Quantity rules" hint="For example, whether each listing is a single item."><Textarea {...text("quantity_rules")} /></Field>
        <Field label="Can one listing cover several identical items?" hint="Only when this is Yes will the app offer a single listing with a quantity.">
          <Select {...text("quantity_listings")}>{YN.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
        </Field>
        <Field label="Photo requirements"><Textarea {...text("photo_requirements")} /></Field>
        <Toggle label="Each item needs its own photos here" hint="When on, items that only have shared style photos are flagged before listing."
          checked={f.requires_individual_photos} disabled={!canEdit} onChange={(v) => set("requires_individual_photos", v)} />
        <Field label="Listing restrictions" hint="Things this place doesn't allow."><Textarea {...text("listing_restrictions")} /></Field>
        <Field label="Can the same item be listed in other places too?" hint="If No, the app won't let an item be listed here and elsewhere at once.">
          <Select {...text("crosslist_allowed")}>{YN.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
        </Field>
      </Card>

      <Card className="space-y-3">
        <CardTitle>Fees</CardTitle>
        <p className="text-sm text-charcoal-soft">Enter the numbers from the marketplace&apos;s own fee page. They&apos;re used to estimate fees on drafts and sales; real fees from reports replace the estimates later. Blank means not set.</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Marketplace fee (%)"><Input {...text("fee_percent")} inputMode="decimal" placeholder="not set" /></Field>
          <Field label="Payment processing (%)"><Input {...text("processing_percent")} inputMode="decimal" placeholder="not set" /></Field>
        </div>
        <Field label="Fixed fee per order ($)"><Input {...text("processing_fixed")} inputMode="decimal" placeholder="not set" /></Field>
        <Field label="Fee notes" hint="Anything that doesn't fit above, like different rates by category."><Textarea {...text("fee_notes")} /></Field>
        <Toggle label="I checked these against the marketplace's fee page" hint="Also tick this if the fees really are zero, so the app stops saying “not set”."
          checked={f.fees_verified} disabled={!canEdit} onChange={(v) => set("fees_verified", v)} />
      </Card>

      <Card className="space-y-3">
        <CardTitle>How you work with it</CardTitle>
        <Field label="Does it offer an official connection for sellers?">
          <Select {...text("api_available")}><option value="unknown">Not sure yet</option><option value="yes">Yes</option><option value="limited">Limited</option><option value="no">No</option></Select>
        </Field>
        <Field label="How you work with it today" hint="This is a note about how you work. Choosing “Connected” here doesn't connect anything by itself.">
          <Select {...text("integration_mode")}><option value="manual">By hand</option><option value="csv">Spreadsheet files</option><option value="api">Connected</option></Select>
        </Field>
        <Field label="Reports it gives you" hint="Where to download sales, fee or payout reports."><Textarea {...text("reporting_notes")} /></Field>
      </Card>

      <Card className="space-y-3">
        <CardTitle>Rules check</CardTitle>
        <Field label="Last time you read through this place's rules">
          <Input type="date" max={todayStr} {...text("last_policy_review")} />
        </Field>
        {canEdit && <Button type="button" variant="secondary" onClick={() => set("last_policy_review", todayStr)}>I checked today</Button>}
      </Card>

      {canEdit ? (
        <div className="sticky bottom-20 z-10 space-y-2 sm:bottom-4">
          {msg && <p role={msg.ok ? "status" : "alert"} className={`rounded-2xl px-4 py-2 text-sm ${msg.ok ? "bg-sage-soft text-sage-deep" : "bg-rose-soft text-rose"}`}>{msg.text}</p>}
          <Button type="submit" size="lg" className="w-full shadow-[var(--shadow-soft)]" disabled={pending}>{pending ? "Saving…" : "Save"}</Button>
        </div>
      ) : <p className="text-sm text-charcoal-soft">Only the owner or a partner can change these.</p>}
    </form>
  );
}
