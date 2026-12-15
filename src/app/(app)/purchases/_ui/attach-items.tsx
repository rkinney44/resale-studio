"use client";
import { useState } from "react";
import { Scanner } from "@/components/scanner";
import { Field, Textarea } from "@/components/ui";
import type { Result } from "@/lib/action";
import { ActionForm, Submit } from "../../money/_ui/action-form";

/** Scan items one after another, or type item numbers and ranges, then add them all to this purchase in one go. */
export function AttachItems({ action }: { action: (fd: FormData) => Promise<Result<{ message: string }>> }) {
  const [codes, setCodes] = useState("");
  const count = codes.split(/[\s,;]+/).filter(Boolean).length;
  return (
    <ActionForm action={action} className="space-y-3" onResult={(r) => { if (r.ok) setCodes(""); }}>
      <Scanner camera autoStartCamera={false} placeholder="Scan an item label" onScan={(c) => setCodes((p) => (p.trim() ? `${p.trim()}\n${c.trim()}` : c.trim()))} />
      <Field label="Items to add" hint="Item numbers, one per line or separated by commas. Ranges work too: ITM-000120 to ITM-000145, or 120-145.">
        <Textarea name="codes" value={codes} onChange={(e) => setCodes(e.target.value)} placeholder={"ITM-000120\n125-140"} autoCapitalize="characters" spellCheck={false} />
      </Field>
      <Submit variant="secondary" className="w-full" disabled={count === 0}>{count ? `Add ${count === 1 ? "this entry" : `these ${count} entries`} to the purchase` : "Add to this purchase"}</Submit>
    </ActionForm>
  );
}
