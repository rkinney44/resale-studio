"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui";
import type { Result } from "@/lib/action";

type BtnProps = React.ComponentProps<typeof Button>;

/** A button that runs a server action, shows any problem right next to itself, and refreshes the page when it works. */
export function ActionButton({ action, confirm, then, done, children, className, wrapClassName, ...props }: Omit<BtnProps, "onClick" | "type"> & {
  action: () => Promise<Result<unknown>>; confirm?: string; then?: string; done?: string; wrapClassName?: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  return (
    <div className={wrapClassName}>
      <Button type="button" className={className} {...props} disabled={pending || props.disabled}
        onClick={() => {
          if (confirm && !window.confirm(confirm)) return;
          setError(null); setOk(false);
          start(async () => {
            const r = await action();
            if (!r.ok) { setError(r.error); return; }
            setOk(true);
            if (then) router.push(then); else router.refresh();
          });
        }}>
        {pending ? "Working…" : children}
      </Button>
      {error && <p role="alert" className="mt-2 rounded-2xl bg-rose-soft px-4 py-2 text-sm text-rose">{error}</p>}
      {ok && done && <p role="status" className="mt-2 text-sm text-sage-deep">{done}</p>}
    </div>
  );
}

/** A loud "that's wrong" signal: two low beeps and a long buzz where the device supports them. */
export function alarm() {
  try {
    if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate?.([250, 100, 250, 100, 400]);
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    [0, 0.28].forEach((at) => {
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.type = "square"; osc.frequency.value = 220;
      gain.gain.setValueAtTime(0.25, ctx.currentTime + at);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + at + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + at); osc.stop(ctx.currentTime + at + 0.24);
    });
    setTimeout(() => ctx.close().catch(() => {}), 900);
  } catch { /* sound is a bonus; the red banner is the real warning */ }
}
/** A short, pleasant "got it" tone. */
export function chime() {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC(), osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.type = "sine"; osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.15, ctx.currentTime); gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15);
    osc.connect(gain).connect(ctx.destination); osc.start(); osc.stop(ctx.currentTime + 0.16);
    setTimeout(() => ctx.close().catch(() => {}), 500);
  } catch { /* optional */ }
}

export function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <Button type="button" variant="secondary" className={className} disabled={!text}
      onClick={async () => {
        try { await navigator.clipboard.writeText(text); setState("copied"); }
        catch { setState("failed"); }
        setTimeout(() => setState("idle"), 2500);
      }}>
      {state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy. Select the text instead." : label}
    </Button>
  );
}
