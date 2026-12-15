"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, CameraOff, Keyboard } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * One scanner for everything: phone camera, Bluetooth or USB scanner (they type like a keyboard and press Enter),
 * or typing a code by hand. Calls onScan once per read and ignores an immediate repeat of the same code.
 */
export function Scanner({ onScan, camera = true, autoStartCamera = false, placeholder = "Scan or type a code", className, paused = false }: {
  onScan: (code: string) => void; camera?: boolean; autoStartCamera?: boolean; placeholder?: string; className?: string; paused?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const last = useRef<{ code: string; at: number }>({ code: "", at: 0 });
  const cb = useRef(onScan);
  const pausedRef = useRef(paused);
  useEffect(() => { cb.current = onScan; pausedRef.current = paused; }, [onScan, paused]);
  const [camOn, setCamOn] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [flash, setFlash] = useState(false);

  const emit = useCallback((code: string) => {
    const c = code.trim();
    if (!c || pausedRef.current) return;
    const now = Date.now();
    if (c === last.current.code && now - last.current.at < 1800) return;
    last.current = { code: c, at: now };
    setFlash(true); setTimeout(() => setFlash(false), 250);
    if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate?.(40);
    cb.current(c);
  }, []);

  const stop = useCallback(() => { stopRef.current?.(); stopRef.current = null; setCamOn(false); }, []);

  const start = useCallback(async () => {
    setErr(null);
    try {
      const { BrowserMultiFormatReader } = await import("@zxing/browser");
      const reader = new BrowserMultiFormatReader(undefined, { delayBetweenScanAttempts: 120, delayBetweenScanSuccess: 600 });
      const controls = await reader.decodeFromConstraints(
        { audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } },
        videoRef.current!, (result) => { if (result) emit(result.getText()); });
      stopRef.current = () => controls.stop();
      setCamOn(true);
    } catch (e) {
      setErr(e instanceof Error && /Permission|NotAllowed/i.test(e.name + e.message) ? "Camera permission is off. Allow the camera for this site, or use a scanner or type the code." : "Couldn't start the camera. You can still use a scanner or type the code.");
      setCamOn(false);
    }
  }, [emit]);

  useEffect(() => {
    // start after the first paint so the video element exists
    const t = camera && autoStartCamera ? setTimeout(() => { void start(); }, 0) : null;
    return () => { if (t) clearTimeout(t); stopRef.current?.(); };
  }, [camera, autoStartCamera, start]);

  return (
    <div className={cn("space-y-3", className)}>
      {camera && (
        <div className={cn("relative overflow-hidden rounded-[var(--radius-card)] bg-charcoal transition", camOn ? "aspect-[4/3] sm:aspect-video" : "h-0")}>
          <video ref={videoRef} className="h-full w-full object-cover" playsInline muted />
          {camOn && <div className={cn("pointer-events-none absolute inset-6 rounded-2xl border-2 transition", flash ? "border-sage bg-sage/20" : "border-ivory/70")} />}
        </div>
      )}
      {/* not a <form>: this component is often placed inside another form */}
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Keyboard className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-taupe" />
          <input ref={inputRef} enterKeyHint="go" onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); const v = e.currentTarget.value; e.currentTarget.value = ""; emit(v); } }} autoFocus={!autoStartCamera} inputMode="text" autoCapitalize="characters" autoCorrect="off" spellCheck={false} placeholder={placeholder} aria-label={placeholder}
            className={cn("h-14 w-full rounded-full border bg-paper pl-12 pr-4 text-lg tracking-wide focus:outline-none", flash ? "border-sage-deep" : "border-taupe-soft focus:border-sage-deep")} />
        </div>
        {camera && (
          <button type="button" onClick={() => (camOn ? stop() : start())} aria-label={camOn ? "Turn camera off" : "Scan with camera"}
            className={cn("flex h-14 w-14 shrink-0 items-center justify-center rounded-full transition active:scale-95", camOn ? "bg-blush text-charcoal" : "bg-charcoal text-ivory")}>
            {camOn ? <CameraOff className="h-6 w-6" /> : <Camera className="h-6 w-6" />}
          </button>
        )}
      </div>
      {err && <p className="rounded-2xl bg-amber-soft px-4 py-2 text-sm text-[#8a6420]">{err}</p>}
    </div>
  );
}
