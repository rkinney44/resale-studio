"use client";
import { prepareUploads, UploadError } from "@/lib/upload-client";
import { enqueueReceipt } from "@/lib/offline";
import Link from "next/link";
import { Field, Notice, Select } from "@/components/ui";
import type { Result } from "@/lib/action";
import { ActionForm, Submit } from "../../money/_ui/action-form";

type Out = Result<{ message?: string; duplicate?: { href: string; label: string } }>;

/** A failure that means "no connection right now" rather than "this file was refused". */
const offline = (e: unknown) => (e instanceof UploadError ? e.retryable && !e.signedOut : e instanceof TypeError);

/**
 * Receipt upload. An exact copy of a file already uploaded is refused with a link to the original.
 * With no connection, the receipt is kept on this device and the waiting-work queue uploads it by itself later
 * (src/lib/offline enqueueReceipt), so a photo taken in a store with no signal isn't lost.
 */
export function UploadReceipt({ action, compact, ai, lotId = null }: { action: (fd: FormData) => Promise<Out>; compact?: boolean; ai?: boolean; lotId?: string | null }) {
  const send = async (fd: FormData): Promise<Out> => {
    const file = fd.get("file");
    const kind = String(fd.get("kind") ?? "receipt");
    try { return await action(await prepareUploads(fd)); }
    catch (e) {
      const digest = (e as { digest?: string })?.digest;
      if (typeof digest === "string" && digest.startsWith("NEXT_")) throw e; // the action sent her to the receipt's page
      if (!(file instanceof File) || file.size === 0 || !offline(e)) throw e;
      await enqueueReceipt({ file, lotId, kind });
      return { ok: true, data: { message: "No connection right now. The receipt is saved on this device and will upload by itself once you're back online." } };
    }
  };
  return (
    <ActionForm action={send} resetOnSuccess>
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
