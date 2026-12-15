"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { FileUp } from "lucide-react";
import { Badge, Notice } from "@/components/ui";
import { cn } from "@/lib/cn";
import { QueueFullError, enqueueInbox, newKey } from "@/lib/offline";
import { sendInboxFile } from "@/lib/offline/handlers";

const ACCEPT = "image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif,application/pdf,.pdf,.csv,text/csv,.xlsx,.xls,.txt,text/plain";

type Row = { key: string; name: string; state: "waiting" | "uploading" | "reading" | "added" | "already" | "queued" | "error"; pct: number; href?: string; label?: string; error?: string };

/**
 * Drop or choose any number of files. Each one is sent straight away; if the connection drops, it is kept on this
 * device and the waiting-work queue finishes it later, with the same key, so nothing is added twice.
 */
export function InboxUploader({ ai }: { ai: boolean }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (key: string, p: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));

  async function add(list: FileList | File[] | null) {
    const files = [...(list ?? [])].filter((f) => f.size > 0);
    if (!files.length) return;
    const fresh = files.map((f) => ({ file: f, row: { key: newKey(), name: f.name || "File", state: "waiting" as const, pct: 0 } }));
    setRows((rs) => [...fresh.map((x) => x.row), ...rs].slice(0, 40));
    setBusy(true);
    for (const { file, row } of fresh) {
      set(row.key, { state: "uploading" });
      const r = await sendInboxFile(file, row.key, (loaded, total) => {
        const pct = total ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
        set(row.key, pct >= 100 ? { state: "reading", pct } : { pct });
      });
      if (r.ok) set(row.key, r.status === "created" ? { state: "added", href: r.href } : { state: "already", href: r.href, label: r.label });
      else if (r.retry) {
        try { await enqueueInbox(file, row.key); set(row.key, { state: "queued" }); }
        catch (e) { set(row.key, { state: "error", error: e instanceof QueueFullError ? "This device is out of room, so the file couldn't be kept for later. Free up some space and add it again." : r.error }); }
      } else set(row.key, { state: "error", error: r.error });
      router.refresh();
    }
    setBusy(false);
    if (input.current) input.current.value = "";
  }

  return (
    <div>
      <label
        onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); void add(e.dataTransfer.files); }}
        className={cn("flex min-h-40 cursor-pointer flex-col items-center justify-center gap-2 rounded-[var(--radius-card)] border-2 border-dashed px-4 py-6 text-center transition",
          over ? "border-sage-deep bg-sage-soft/50" : "border-taupe bg-paper hover:bg-ivory-deep")}>
        <FileUp className="h-8 w-8 text-taupe-deep" aria-hidden />
        <span className="font-display text-xl">Choose files or take a photo</span>
        <span className="max-w-sm text-sm text-charcoal-soft">Receipts, invoices, Whatnot reports, bank or card statements, spreadsheets. Photos, PDF, CSV, Excel or text. You can pick several at once.</span>
        <span className="mt-1 inline-flex h-12 items-center rounded-full bg-charcoal px-6 font-medium text-ivory">{busy ? "Adding…" : "Add files"}</span>
        <input ref={input} type="file" multiple accept={ACCEPT} className="sr-only" disabled={busy} onChange={(e) => void add(e.target.files)} aria-label="Add files" />
      </label>
      <p className="mt-2 text-center text-xs text-taupe-deep">
        {ai ? "AI reads each file and suggests what to record. Nothing goes into your books until you check it and tap save." : "AI help isn't set up, so you'll fill in the details yourself next to the file. Nothing goes into your books until you tap save."}
      </p>
      {rows.length > 0 && (
        <ul className="mt-3 space-y-2" aria-live="polite">
          {rows.map((r) => (
            <li key={r.key} className="rounded-2xl border border-taupe-soft bg-paper px-3 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate font-medium">{r.name}</span>
                <span className="shrink-0 whitespace-nowrap"><Badge tone={r.state === "added" ? "sage" : r.state === "error" ? "rose" : r.state === "already" || r.state === "queued" ? "amber" : "neutral"}>
                  {{ waiting: "Waiting", uploading: `Uploading ${r.pct}%`, reading: "Reading…", added: "Added", already: "Already added", queued: "Saved on this device", error: "Not added" }[r.state]}
                </Badge></span>
              </div>
              {r.state === "added" && r.href && <Link href={r.href} className="mt-1 inline-flex min-h-11 items-center text-sm font-medium underline">Check it now</Link>}
              {r.state === "already" && r.href && <p className="mt-1 text-sm text-charcoal-soft">This exact file was added before, so nothing new was made. It went to <Link href={r.href} className="font-medium underline">{r.label}</Link>.</p>}
              {r.state === "queued" && <p className="mt-1 text-sm text-charcoal-soft">No connection right now. It will upload by itself once you&apos;re back online.</p>}
              {r.state === "error" && <div className="mt-1"><Notice tone="rose">{r.error}</Notice></div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
