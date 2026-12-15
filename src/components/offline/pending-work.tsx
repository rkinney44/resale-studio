"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { CloudOff, CloudUpload, Download, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { getQueue, queueIsDurable, saveToDevice, type JobView, type Snapshot } from "@/lib/offline";

const EMPTY: Snapshot = { ready: false, jobs: [], waiting: 0, failed: 0, working: null, paused: null, storageError: null };
const subscribe = (fn: () => void) => getQueue().subscribe(fn);
const read = () => getQueue().snapshot();
const readServer = () => EMPTY;

/** Live view of the waiting-work queue. Starts the queue the first time it is used on a page. */
export function usePendingWork(): Snapshot { return useSyncExternalStore(subscribe, read, readServer); }

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
function summary(s: Snapshot): string {
  const live = s.jobs.filter((j) => j.state !== "failed");
  const photos = live.filter((j) => j.kind === "photo").length, receipts = live.filter((j) => j.kind === "receipt").length, files = live.filter((j) => j.kind === "inbox").length, other = live.length - photos - receipts - files;
  const parts: string[] = [];
  if (photos) parts.push(`${plural(photos, "photo", "photos")} waiting to upload`);
  if (receipts) parts.push(`${plural(receipts, "receipt", "receipts")} waiting to upload`);
  if (files) parts.push(`${plural(files, "file", "files")} waiting to upload`);
  if (other) parts.push(`${plural(other, "scan", "scans")} waiting to send`);
  if (s.failed) parts.push(`${plural(s.failed, "item needs", "items need")} a look`);
  return parts.join(" · ");
}
function stateLine(j: JobView, s: Snapshot): string {
  if (j.state === "failed") return j.lastError ?? "This couldn't be finished.";
  if (j.state === "working") return j.progress && j.progress.total > 0 ? `Uploading… ${Math.min(100, Math.round((j.progress.loaded / j.progress.total) * 100))}%` : "Sending…";
  if (s.paused === "offline") return "Waiting for a connection. It's saved on this device.";
  if (s.paused === "signed_out") return "Waiting for you to sign in. It's saved on this device.";
  if (j.attempts > 0) return `${j.stuck ? "Still having trouble" : "Will try again by itself"}${j.lastError ? `: ${j.lastError}` : "."}`;
  return "Waiting its turn.";
}
const mb = (n?: number) => (n ? (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`) : "");

/**
 * The always-there status chip for work that hasn't reached the server yet: "3 photos waiting to upload".
 * Tap it for the list, with Retry, Remove and "Save to my phone" on each item and "Try again now" for everything.
 * Shows nothing when there is nothing waiting. `floating` pins it above the bottom tab bar (for the app shell);
 * without it the chip sits in the page where it is placed.
 */
export function PendingWork({ floating = false, className }: { floating?: boolean; className?: string }) {
  const s = usePendingWork();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // when the last item leaves the list, the list closes (and stays closed when new work arrives later)
  useEffect(() => getQueue().subscribe((snap) => { if (snap.jobs.length === 0) setOpen(false); }), []);
  if (!s.ready || (s.jobs.length === 0 && !s.storageError)) return null;
  const q = getQueue();
  const trouble = s.failed > 0 || !!s.storageError;
  const Icon = trouble ? TriangleAlert : s.paused ? CloudOff : CloudUpload;
  const current = s.jobs.find((j) => j.id === s.working);
  const pct = current?.progress && current.progress.total > 0 ? Math.min(100, Math.round((current.progress.loaded / current.progress.total) * 100)) : null;
  const again = async () => { setBusy(true); try { await q.kick("manual"); } finally { setBusy(false); } };

  return (
    <div className={cn(floating ? "no-print pointer-events-none fixed inset-x-0 bottom-[calc(6.75rem+env(safe-area-inset-bottom))] z-40 flex justify-center px-4 lg:bottom-6 lg:justify-end lg:px-8" : "my-3", className)} data-testid="pending-work">
      <div className={cn("pointer-events-auto", floating && "max-w-md")}>
        <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" data-testid="pending-chip"
          className={cn("relative flex min-h-11 w-full items-center gap-2 overflow-hidden rounded-full border px-4 py-2 text-left text-sm font-medium shadow-[var(--shadow-soft)]",
            trouble ? "border-rose bg-rose-soft text-charcoal" : s.paused ? "border-amber bg-amber-soft text-charcoal" : "border-sage bg-sage-soft text-charcoal")}>
          {pct !== null && <span aria-hidden className="absolute inset-y-0 left-0 bg-sage/30 transition-[width]" style={{ width: `${pct}%` }} />}
          <Icon className="relative h-5 w-5 shrink-0" aria-hidden />
          <span className="relative" role="status">{s.jobs.length ? summary(s) : "This device is out of space for waiting photos"}{pct !== null ? ` · ${pct}%` : ""}{s.paused === "offline" ? " · no connection" : s.paused === "signed_out" ? " · sign in to finish" : ""}</span>
        </button>
      </div>

      {open && (
        <div className="pointer-events-auto fixed inset-0 z-50 flex items-end justify-center bg-charcoal/40 sm:items-center" role="dialog" aria-modal="true" aria-label="Waiting to upload" onClick={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className="max-h-[85dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl bg-paper p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:rounded-3xl">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="font-display text-xl">Waiting to upload</h2>
              <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-taupe-soft/60"><X className="h-5 w-5" aria-hidden /></button>
            </div>
            <p className="mb-3 text-sm text-charcoal-soft">
              {s.paused === "signed_out" ? "You've been signed out. Sign in again and these finish by themselves. Nothing here is lost."
                : s.paused === "offline" ? "No connection right now. Everything here is saved on this device and uploads by itself when you're back online."
                : "These are saved on this device and upload by themselves. You can keep working."}
              {!queueIsDurable() && " This browser can't keep them if the page is closed (private browsing), so leave this page open until they finish."}
            </p>
            {s.storageError && <p className="mb-3 rounded-2xl bg-rose-soft px-4 py-3 text-sm" role="alert">{s.storageError}</p>}
            {s.paused === "signed_out" && <a href="/login" className="mb-3 flex h-12 items-center justify-center rounded-full bg-charcoal font-medium text-ivory">Sign in</a>}
            <button type="button" onClick={again} disabled={busy || !!s.working} data-testid="pending-try-now"
              className="mb-3 flex h-12 w-full items-center justify-center gap-2 rounded-full bg-charcoal font-medium text-ivory disabled:opacity-60">
              <RefreshCw className={cn("h-5 w-5", (busy || s.working) && "animate-spin")} aria-hidden /> {s.working ? "Uploading…" : "Try again now"}
            </button>
            <ul className="space-y-2">
              {s.jobs.map((j) => (
                <li key={j.id} data-testid="pending-item" data-state={j.state} className={cn("rounded-2xl border p-3", j.state === "failed" ? "border-rose bg-rose-soft/50" : "border-taupe-soft/70")}>
                  <div className="flex items-baseline justify-between gap-2"><span className="font-medium">{j.label}</span><span className="shrink-0 text-xs text-charcoal-soft">{mb(j.bytes)}</span></div>
                  <p className={cn("mt-0.5 text-sm", j.state === "failed" ? "text-charcoal" : "text-charcoal-soft")}>{j.state === "failed" && <span className="font-semibold">Couldn&rsquo;t be finished: </span>}{stateLine(j, s)}</p>
                  {j.state === "failed" && j.hasFile && <p className="mt-1 text-sm text-charcoal-soft">The original photo is still safe on this device. Save it to your phone before removing it here.</p>}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button type="button" disabled={j.state === "working"} onClick={() => void q.retry(j.id)} className="flex h-11 items-center gap-1.5 rounded-full border border-taupe-soft bg-paper px-4 text-sm font-medium disabled:opacity-40"><RefreshCw className="h-4 w-4" aria-hidden /> Retry</button>
                    {j.hasFile && <button type="button" onClick={() => saveToDevice(j.id)} className="flex h-11 items-center gap-1.5 rounded-full border border-taupe-soft bg-paper px-4 text-sm font-medium"><Download className="h-4 w-4" aria-hidden /> Save to my phone</button>}
                    <button type="button" disabled={j.state === "working"} onClick={() => { if (window.confirm(j.hasFile ? `Remove "${j.label}" from this list? It has NOT been uploaded. Unless you saved it to your phone first, the photo will be gone.` : `Remove "${j.label}" from this list? It has not been sent.`)) void q.remove(j.id); }}
                      className="flex h-11 items-center gap-1.5 rounded-full px-3 text-sm font-medium text-rose underline underline-offset-4 disabled:opacity-40"><Trash2 className="h-4 w-4" aria-hidden /> Remove</button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
