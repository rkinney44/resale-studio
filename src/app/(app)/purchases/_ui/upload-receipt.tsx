"use client";
import { prepareUploads } from "@/lib/upload-client";
import Link from "next/link";
import { Field, Notice, Select } from "@/components/ui";
import type { Result } from "@/lib/action";
import { ActionForm, Submit } from "../../money/_ui/action-form";

type Out = Result<{ message?: string; duplicate?: { href: string; label: string } }>;

/** Receipt upload. An exact copy of a file already uploaded is refused with a link to the original. */
export function UploadReceipt({ action, compact, ai }: { action: (fd: FormData) => Promise<Out>; compact?: boolean; ai?: boolean }) {
  return (
    <ActionForm action={async (fd: FormData) => action(await prepareUploads(fd))} resetOnSuccess>
      {(state) => (
        <div className="space-y-3">
          <Field label={compact ? "Attach a receipt to this purchase" : "Receipt, invoice or order confirmation"} hint={compact ? "Photo or PDF, up to 20 MB" : "Take a photo or choose a PDF. Up to 20 MB. Old ones are welcome."}>
            <input type="file" name="file" accept="image/*,application/pdf" required className="block w-full text-sm file:mr-3 file:h-12 file:rounded-full file:border-0 file:bg-taupe-soft file:px-5 file:font-medium" />
          </Field>
          <Field label="What is it?"><Select name="kind" defaultValue="receipt"><option value="receipt">Receipt</option><option value="invoice">Supplier invoice</option><option value="order_confirmation">Order confirmation</option></Select></Field>
          <Submit size={compact ? "md" : "lg"} variant={compact ? "secondary" : "primary"} className="w-full" pendingText={ai ? "Uploading and reading…" : "Uploading…"}>{compact ? "Attach receipt" : "Add receipt"}</Submit>
          {state?.ok && state.data.duplicate && (
            <div role="alert"><Notice tone="amber" title="You've already uploaded this exact file">It wasn&apos;t added again, so nothing gets counted twice. The original is with <Link className="font-medium underline" href={state.data.duplicate.href}>{state.data.duplicate.label}</Link>.</Notice></div>
          )}
        </div>
      )}
    </ActionForm>
  );
}
