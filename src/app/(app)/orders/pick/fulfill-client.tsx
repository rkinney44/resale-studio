"use client";
// Phone-first picking and packing on scan-to-assign. Used by /orders/pick (every waiting order) and by the pack step of
// /orders/[id] (one order). Big bin text, progress, success and error tones, offline waiting list.
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Scanner, scanFeedback } from "@/components/scanner";
import { Badge, Button, Progress, Thumb } from "@/components/ui";
import { cn } from "@/lib/cn";
import { enqueueAction, newKey } from "@/lib/offline";
import { orderScanAction, packedAction, pickListScanAction, unpickAction } from "./actions";
import { enqueueScan, fulfillQueue } from "./queue";

export type FulfillLine = {
  saleId: string; orderId: string; orderLabel: string; deadline: string | null; bound: boolean; itemCode: string | null; name: string; detail: string;
  bins: { code: string | null; count: number }[]; matching: number; photoUrl: string | null; picked: boolean; packed: boolean; canUnpick: boolean;
};
type Banner = { tone: "ok" | "warn" | "wrong"; title: string; body?: string; override?: { code: string; saleId?: string | null } } | null;

const binText = (l: FulfillLine) => l.bound ? (l.bins[0]?.code ?? "No shelf") : l.bins.filter((b) => b.code).map((b) => `${b.code}${b.count > 1 ? ` (${b.count})` : ""}`).join(" · ") || (l.matching ? "No shelf on file" : "None on hand");

export function FulfillScan({ lines, mode, orderId, canScan }: { lines: FulfillLine[]; mode: "list" | "pack"; orderId?: string; canScan: boolean }) {
  const router = useRouter();
  const [banner, setBanner] = useState<Banner>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(0);
  const [pending, start] = useTransition();
  const stage = mode === "pack" ? "pack" : "pick";
  const doneOf = (l: FulfillLine) => l.bound && (stage === "pack" ? l.packed : l.picked);
  const done = lines.filter(doneOf).length;
  const allDone = lines.length > 0 && done === lines.length;
  const next = lines.find((l) => !doneOf(l));
  const said = useRef(false);

  useEffect(() => {
    const q = fulfillQueue();
    const off = q.subscribe((s) => { setWaiting(s.waiting + s.failed); if (s.waiting === 0 && said.current) { said.current = false; router.refresh(); } });
    return () => { off(); };
  }, [router]);

  const queue = async (code: string) => {
    const bound = lines.find((l) => l.bound && l.itemCode === code.trim().toUpperCase());
    if (bound) await enqueueAction(stage === "pack" ? "scan_pack" : "scan_pick", stage === "pack" ? { orderId: bound.orderId, code } : { code }, `${code} ${stage === "pack" ? "packed" : "picked"}`);
    else if (mode === "pack" && orderId) await enqueueScan("order_scan", { orderId, code, stage }, `${code} for this order`);
    else await enqueueScan("pick_list_scan", { code }, `${code} picked`);
    said.current = true;
    setBanner({ tone: "warn", title: "No connection. The scan is saved on this phone.", body: "It is sent as soon as the connection is back. Keep the item with this order." });
  };

  async function send(code: string, allowMismatch = false, saleId: string | null = null): Promise<boolean> {
    setBusy(true);
    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false) { await queue(code); return true; }
      const key = newKey();
      const r = mode === "pack" && orderId ? await orderScanAction({ orderId, code, stage, allowMismatch, saleId, idempotencyKey: key }) : await pickListScanAction({ code, allowMismatch, saleId, idempotencyKey: key });
      if (!r.ok) { if (r.retry) { await queue(code); return true; } setBanner({ tone: "wrong", title: r.error }); scanFeedback("error"); return false; }
      const d = r.data;
      if (d.result === "ok") {
        scanFeedback("success");
        setBanner({ tone: "ok", title: d.message, body: d.orderComplete ? (stage === "pack" ? "Everything is in the box. You can tap Packed." : "That order is fully picked.") : `${d.done} of ${d.total} for this order` });
        router.refresh(); return true;
      }
      if (d.result === "already") { setBanner({ tone: "warn", title: d.message }); return true; }
      scanFeedback("error");
      if (d.result === "wrong") setBanner({ tone: "wrong", title: "Wrong item", body: `${d.message}${d.expected.length ? ` Expected: ${d.expected.join(", ")}.` : ""}`, override: d.canOverride ? { code, saleId } : undefined });
      else setBanner({ tone: "wrong", title: d.result === "refused" ? "Can't use this one" : "Not an item label", body: d.message });
      return false;
    } catch { await queue(code); return true; }
    finally { setBusy(false); }
  }

  const row = (l: FulfillLine) => {
    const isDone = doneOf(l), isNext = next?.saleId === l.saleId;
    return (
      <li key={l.saleId} className={cn("rounded-2xl border bg-paper p-3 transition", isDone ? "border-sage/60 opacity-70" : isNext ? "border-2 border-charcoal" : "border-taupe-soft/70")}>
        <div className="flex items-start gap-3">
          <Thumb src={l.photoUrl} alt={l.name} className="h-16 w-16 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-xs uppercase tracking-wide text-taupe-deep">{l.bound ? "Shelf/bin" : "Any one, from"}</div>
            <div className="font-display text-3xl leading-tight break-words">{binText(l)}</div>
            <div className="mt-1 font-medium">{l.name}</div>
            <div className="text-sm text-charcoal-soft">{l.bound ? l.itemCode : "Any matching item"}{l.detail ? ` · ${l.detail}` : ""}</div>
            {mode === "list" && <div className="mt-1 text-xs text-charcoal-soft">{l.orderLabel}{l.deadline ? ` · ${l.deadline}` : ""}</div>}
            {!l.bound && <p className="mt-1 text-sm text-[#8a6420]">Sold as “one of these”. You&apos;ll scan the one you actually pick, and that one goes with this order.</p>}
          </div>
          <div className="shrink-0">{isDone ? <Badge tone="sage">✓ {stage === "pack" ? "In the box" : "Picked"}</Badge> : isNext ? <Badge tone="neutral">Next</Badge> : null}</div>
        </div>
        {l.bound && l.canUnpick && canScan && (
          <button type="button" className="mt-1 min-h-11 text-sm underline" disabled={pending} onClick={() => start(async () => {
            const r = await unpickAction(l.saleId);
            if (r.ok) { setBanner({ tone: "warn", title: `${r.data.itemCode ?? "The item"} is back on the shelf list. Scan the one to send instead.` }); router.refresh(); } else setBanner({ tone: "wrong", title: r.error });
          })}>Wrong one? Put it back and scan another</button>
        )}
      </li>
    );
  };

  return (
    <div className="space-y-4">
      {canScan && (
        <div className="sticky top-2 z-10 space-y-3 rounded-[var(--radius-card)] bg-ivory/95 pb-1 backdrop-blur">
          <Scanner onScan={(c) => send(c)} paused={busy} sound="manual" placeholder={stage === "pack" ? "Scan each item as it goes in the box" : "Scan each item as you pull it"} />
          {banner && (
            <div role={banner.tone === "wrong" ? "alert" : "status"} className={cn("rounded-[var(--radius-card)] p-4 animate-pop", banner.tone === "wrong" ? "border-4 border-rose bg-rose text-white" : banner.tone === "ok" ? "bg-sage-soft text-sage-deep" : "bg-amber-soft text-[#8a6420]")}>
              <div className={cn("font-semibold", banner.tone === "wrong" && "font-display text-2xl")}>{banner.tone === "wrong" ? "✕ " : banner.tone === "ok" ? "✓ " : ""}{banner.title}</div>
              {banner.body && <p className="mt-1">{banner.body}</p>}
              {banner.override && (
                <Button type="button" variant="secondary" className="mt-3 w-full" disabled={busy} onClick={() => { const o = banner.override!; void send(o.code, true, o.saleId); }}>
                  It&apos;s the right item, the record is wrong. Use it.
                </Button>
              )}
            </div>
          )}
          {waiting > 0 && <p className="rounded-2xl bg-amber-soft px-4 py-2 text-sm text-[#8a6420]" role="status">{waiting} {waiting === 1 ? "scan is" : "scans are"} saved on this phone, waiting for a connection.</p>}
        </div>
      )}
      <Progress value={done} max={lines.length} label={stage === "pack" ? "In the box" : "Picked"} />
      <ul className="space-y-2">{lines.map(row)}</ul>
      {mode === "pack" && orderId && (
        <div className="space-y-2">
          <Button type="button" size="lg" className="w-full" disabled={!allDone || pending || !canScan} onClick={() => start(async () => {
            const r = await packedAction(orderId);
            if (r.ok) { scanFeedback("success"); router.refresh(); } else { scanFeedback("error"); setBanner({ tone: "wrong", title: r.error }); }
          })}>{allDone ? "Packed" : `Packed (scan ${lines.length - done} more first)`}</Button>
          <a className="flex min-h-12 w-full items-center justify-center rounded-full border border-taupe-soft bg-paper text-base font-medium" href={`/api/labels/shipping?order=${orderId}`} target="_blank" rel="noreferrer">Print the 4 x 6 shipping label</a>
        </div>
      )}
    </div>
  );
}
