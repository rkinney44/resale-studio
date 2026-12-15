"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Card, CardTitle, Field, Input } from "@/components/ui";
import { savePriceRuleAction, type RuleForm } from "../actions";

const blank: RuleForm = { name: "", brand: "", category: "", multiple: "", percentOfRetail: "", minMargin: "", floor: "" };

function RuleFields({ initial, id, onDone }: { initial: RuleForm; id?: string; onDone?: () => void }) {
  const router = useRouter();
  const [f, setF] = useState<RuleForm>(initial);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const bind = (k: keyof RuleForm) => ({ value: f[k], onChange: (e: React.ChangeEvent<HTMLInputElement>) => { setF({ ...f, [k]: e.target.value }); setMsg(null); } });
  return (
    <form className="mt-3 grid grid-cols-2 gap-3" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => {
      const r = await savePriceRuleAction(f, id);
      if (!r.ok) { setMsg({ ok: false, text: r.error }); return; }
      if (!id) setF(blank);
      setMsg({ ok: true, text: id ? "Rule saved." : "Rule added." }); router.refresh(); onDone?.();
    }); }}>
      <Field label="Name" className="col-span-2"><Input {...bind("name")} placeholder="e.g. Dresses" required /></Field>
      <Field label="Only this brand"><Input {...bind("brand")} placeholder="any" /></Field>
      <Field label="Only this category"><Input {...bind("category")} placeholder="any" /></Field>
      <Field label="Ask this many times cost" hint="e.g. 3"><Input {...bind("multiple")} inputMode="decimal" /></Field>
      <Field label="Ask this % of retail" hint="e.g. 40"><Input {...bind("percentOfRetail")} inputMode="decimal" /></Field>
      <Field label="Keep at least this % after fees and cost" hint="e.g. 30"><Input {...bind("minMargin")} inputMode="decimal" /></Field>
      <Field label="Never price below ($)"><Input {...bind("floor")} inputMode="decimal" /></Field>
      <Button type="submit" className="col-span-2" disabled={pending}>{pending ? "Saving…" : id ? "Save rule" : "Add rule"}</Button>
      {msg && <p role={msg.ok ? "status" : "alert"} className={`col-span-2 text-sm ${msg.ok ? "text-sage-deep" : "text-rose"}`}>{msg.text}</p>}
    </form>
  );
}

export function NewRule() {
  return (
    <Card>
      <CardTitle>Add a rule</CardTitle>
      <p className="mt-1 text-sm text-charcoal-soft">Fill in only the parts you want. Leave brand and category blank for a rule that applies to everything.</p>
      <RuleFields initial={blank} />
    </Card>
  );
}

/** Change an existing rule in place: opens the same form, filled in with the rule as it is now. */
export function EditRule({ id, initial }: { id: string; initial: RuleForm }) {
  const [open, setOpen] = useState(false);
  if (!open) return <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>Edit</Button>;
  return (
    <div className="w-full rounded-2xl bg-ivory-deep p-3">
      <div className="flex items-center justify-between"><span className="font-medium">Edit this rule</span><button type="button" className="min-h-11 px-2 text-sm underline" onClick={() => setOpen(false)}>Close</button></div>
      <p className="text-sm text-charcoal-soft">Clear a box to drop that part of the rule. Prices already saved on listings don&apos;t change.</p>
      <RuleFields key={id} id={id} initial={initial} onDone={() => setOpen(false)} />
    </div>
  );
}
