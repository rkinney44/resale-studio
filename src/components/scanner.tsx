"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Camera, CameraOff, Flashlight, FlashlightOff, Keyboard, KeyboardOff, ScanLine } from "lucide-react";
import { cn } from "@/lib/cn";

// ---------- sound and touch feedback ----------
// iPhones have no vibration from a web page, so a wrong scan needs a sound. Browsers only allow sound after the person
// has touched the page, so the audio is switched on at the first tap or key press anywhere ("unlocked") and reused after that.

type Tone = "success" | "error";
type AudioCtor = typeof AudioContext;
let audio: AudioContext | null = null;
let unlockHooked = false;

function unlockAudio() {
  try {
    const Ctor: AudioCtor | undefined = window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return;
    audio ??= new Ctor();
    if (audio.state === "suspended") void audio.resume();
  } catch { /* no sound on this device */ }
}
function hookUnlock() {
  if (unlockHooked || typeof document === "undefined") return;
  unlockHooked = true;
  for (const ev of ["pointerdown", "touchend", "keydown"] as const) document.addEventListener(ev, unlockAudio, { capture: true, passive: true });
}
function beep(ctx: AudioContext, freq: number, at: number, len: number, type: OscillatorType, peak: number) {
  const osc = ctx.createOscillator(), gain = ctx.createGain();
  osc.type = type; osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + len);
  osc.connect(gain).connect(ctx.destination);
  osc.start(at); osc.stop(at + len + 0.02);
}
/**
 * Tell the person how a scan went, by sound (and vibration where the device has it).
 * success: one short high chirp. error: two low buzzes, clearly different even with the screen out of view.
 * Screens that check a scan against something (wrong item for this order) call scanFeedback("error") themselves.
 * Returns true if a sound was started (false when sound isn't unlocked or available yet).
 */
export function scanFeedback(tone: Tone): boolean {
  try { if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate?.(tone === "success" ? 40 : [120, 60, 120]); } catch { /* no vibration */ }
  if (!audio || audio.state !== "running") return false;
  const t = audio.currentTime + 0.005;
  if (tone === "success") beep(audio, 1320, t, 0.11, "sine", 0.35);
  else { beep(audio, 196, t, 0.2, "square", 0.3); beep(audio, 165, t + 0.26, 0.28, "square", 0.3); }
  return true;
}

// ---------- remembered choices (per device) ----------
const CAMERA_KEY = "rs.scanner.camera";
const remembered = (): "on" | "off" | null => { try { const v = localStorage.getItem(CAMERA_KEY); return v === "on" || v === "off" ? v : null; } catch { return null; } };
const remember = (v: "on" | "off") => { try { localStorage.setItem(CAMERA_KEY, v); } catch { /* storage blocked */ } };

// ---------- camera problems, in words she can act on ----------
type Help = { title: string; steps: string[]; detail: string };
function cameraHelp(e: unknown): Help {
  // browsers raise a DOMException here; read it loosely rather than trusting what kind of object it is
  const name = String((e as { name?: unknown } | null)?.name ?? ""), msg = String((e as { message?: unknown } | null)?.message ?? "");
  return { ...explain(name, msg), detail: [name, msg].filter(Boolean).join(": ").slice(0, 140) };
}
function explain(name: string, msg: string): { title: string; steps: string[] } {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const ios = /iPad|iPhone|iPod/.test(ua) || (typeof navigator !== "undefined" && navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const installed = typeof window !== "undefined" && ((navigator as unknown as { standalone?: boolean }).standalone === true || window.matchMedia?.("(display-mode: standalone)").matches);
  const fallback = "Until then you can use a handheld scanner or type the number.";
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return { title: "This browser can't use the camera here.", steps: ["Open the app from its normal web address (it must start with https).", fallback] };
  if (name === "NotAllowedError" || name === "SecurityError" || /permission|denied|not allowed/i.test(msg)) {
    if (ios && installed) return { title: "The camera is turned off for this app.", steps: [
      "Close this app completely (swipe it away), open it again, tap the camera button and choose Allow when asked.",
      "If it doesn't ask: open the Settings app, then Apps, then Safari, then Camera, and choose Ask or Allow. The home screen app follows Safari's setting.",
      "Still nothing: check Settings, Screen Time, Content & Privacy Restrictions, Allowed Apps, and make sure Camera is on.", fallback] };
    if (ios) return { title: "The camera is turned off for this site.", steps: [
      "Tap the button at the left of the address bar (it looks like \"aA\" or a small page icon), then Website Settings, then Camera, and choose Allow.",
      "Or open the Settings app, then Apps, then Safari, then Camera, and choose Ask or Allow.",
      "Come back here, reload the page and tap the camera button again.", fallback] };
    return { title: "The camera is turned off for this site.", steps: ["Tap the lock or settings icon next to the web address, find Camera and choose Allow.", "Reload the page and tap the camera button again.", fallback] };
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return { title: "No camera was found on this device.", steps: [fallback] };
  if (name === "NotReadableError" || name === "AbortError") return { title: "The camera is busy.", steps: ["Another app or tab may be using it. Close the Camera app, FaceTime or other tabs, then tap the camera button again.", fallback] };
  return { title: "Couldn't start the camera.", steps: ["Tap the camera button to try again.", fallback] };
}

// touch screen (phone, tablet) or mouse: decides whether the on-screen keyboard is held down by default
const isCoarse = () => typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches === true;
const watchPointer = (fn: () => void) => { const m = window.matchMedia?.("(pointer: coarse)"); m?.addEventListener?.("change", fn); return () => m?.removeEventListener?.("change", fn); };

// only one scanner at a time listens for a handheld scanner typing while nothing is focused
const keyOwners: symbol[] = [];

/**
 * One scanner for everything: phone camera, Bluetooth or USB scanner (they type like a keyboard and press Enter),
 * or typing a code by hand. Calls onScan once per read and ignores an immediate repeat of the same code.
 *
 * Reads Code 128 (item and bin labels), QR (long bin names, small labels), and the retail codes EAN-13, UPC-A and EAN-8.
 * Sound: a chirp on every read. If onScan returns false the error tone plays instead; screens that decide later
 * (after asking the server) pass sound="manual" and call scanFeedback("success" | "error") themselves.
 */
export function Scanner({ onScan, camera = true, autoStartCamera = false, placeholder = "Scan or type a code", className, paused = false, sound = "auto" }: {
  onScan: (code: string) => void | boolean | Promise<unknown>; camera?: boolean; autoStartCamera?: boolean; placeholder?: string; className?: string; paused?: boolean; sound?: "auto" | "manual" | "off";
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const torchRef = useRef<((on: boolean) => Promise<void>) | null>(null);
  const last = useRef<{ code: string; at: number }>({ code: "", at: 0 });
  const inView = useRef<{ code: string; at: number }>({ code: "", at: 0 });
  const cb = useRef(onScan);
  const pausedRef = useRef(paused);
  const soundRef = useRef(sound);
  useEffect(() => { cb.current = onScan; pausedRef.current = paused; soundRef.current = sound; }, [onScan, paused, sound]);
  const [camOn, setCamOn] = useState(false);
  const [starting, setStarting] = useState(false);
  const [help, setHelp] = useState<Help | null>(null);
  const [flash, setFlash] = useState(false);
  const [torch, setTorch] = useState<"none" | "off" | "on">("none");
  // touch devices: keep the on-screen keyboard down (a handheld scanner still types into the box) until she asks for it
  const touch = useSyncExternalStore(watchPointer, isCoarse, () => false);
  const [keys, setKeys] = useState(false);

  const emit = useCallback((code: string) => {
    const c = code.trim();
    if (!c || pausedRef.current) return;
    const now = Date.now();
    if (c === last.current.code && now - last.current.at < 1800) return;
    last.current = { code: c, at: now };
    setFlash(true); setTimeout(() => setFlash(false), 250);
    const verdict = cb.current(c);
    if (soundRef.current === "auto") scanFeedback(verdict === false ? "error" : "success");
  }, []);

  const stop = useCallback(() => { stopRef.current?.(); stopRef.current = null; torchRef.current = null; setTorch("none"); setCamOn(false); }, []);

  const start = useCallback(async () => {
    setHelp(null); setStarting(true);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("no camera api");
      const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([import("@zxing/browser"), import("@zxing/library")]);
      // only the formats this app prints or meets on products: fewer formats to try means faster reads
      const hints = new Map<unknown, unknown>([[DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.CODE_128, BarcodeFormat.QR_CODE, BarcodeFormat.EAN_13, BarcodeFormat.UPC_A, BarcodeFormat.EAN_8]]]);
      const reader = new BrowserMultiFormatReader(hints as never, { delayBetweenScanAttempts: 100, delayBetweenScanSuccess: 600 });
      // ask for the camera ourselves so a refusal arrives as the browser's own, recognisable error
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } });
      const release = () => { for (const track of stream.getTracks()) track.stop(); };
      const controls = await reader.decodeFromStream(stream, videoRef.current!, (result) => {
          if (!result) return;
          // A label resting in view is one scan, however long it stays there. It counts again only after it has left the picture.
          const text = result.getText().trim(), now = Date.now();
          const held = text === inView.current.code && now - inView.current.at < 1500;
          inView.current = { code: text, at: now };
          if (!held) emit(text);
        });
      stopRef.current = () => { try { controls.stop(); } finally { release(); } };
      // the light: only where the camera says it has one (most Android phones; iPhone support depends on the iOS version)
      let hasTorch = false;
      try {
        const track = (videoRef.current?.srcObject as MediaStream | null)?.getVideoTracks()[0];
        hasTorch = !!(track?.getCapabilities?.() as { torch?: boolean } | undefined)?.torch && typeof controls.switchTorch === "function";
      } catch { /* no capabilities api */ }
      torchRef.current = hasTorch ? (on) => controls.switchTorch!(on) : null;
      setTorch(hasTorch ? "off" : "none");
      setCamOn(true);
    } catch (e) {
      setHelp(cameraHelp(e)); setCamOn(false);
    } finally { setStarting(false); }
  }, [emit]);

  const toggleCamera = () => { if (camOn) { remember("off"); stop(); } else { remember("on"); void start(); } };
  const toggleTorch = async () => {
    if (!torchRef.current || torch === "none") return;
    const next = torch === "on" ? "off" : "on";
    try { await torchRef.current(next === "on"); setTorch(next); } catch { setTorch("none"); }
  };

  useEffect(() => {
    hookUnlock();
    const coarse = isCoarse();
    // the camera opens by itself when the screen asks for it or when she left it on last time on this device; "off" is respected too
    const pref = remembered();
    const auto = camera && pref !== "off" && (autoStartCamera || pref === "on");
    // start after the first paint so the video element exists
    const t = auto ? setTimeout(() => { void start(); }, 0) : null;
    // with the keyboard held down (touch) focusing the box is harmless, so a handheld scanner can type straight away
    if (coarse || !autoStartCamera) inputRef.current?.focus({ preventScroll: true });
    return () => { if (t) clearTimeout(t); stopRef.current?.(); };
  }, [camera, autoStartCamera, start]);

  // A handheld scanner types fast and ends with Enter. If nothing is focused (she tapped elsewhere), still catch it.
  useEffect(() => {
    const me = Symbol("scanner");
    keyOwners.push(me);
    let buf = "", lastKey = 0;
    const onKey = (e: KeyboardEvent) => {
      if (keyOwners[keyOwners.length - 1] !== me || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && el !== document.body && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      const now = Date.now();
      if (now - lastKey > 300) buf = "";
      lastKey = now;
      if (e.key === "Enter") { if (buf.length >= 3) { e.preventDefault(); const v = buf; buf = ""; emit(v); } buf = ""; return; }
      if (e.key.length === 1) buf += e.key;
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); const i = keyOwners.indexOf(me); if (i >= 0) keyOwners.splice(i, 1); };
  }, [emit]);

  const showKeys = !touch || keys;
  return (
    <div className={cn("space-y-3", className)} data-scanner>
      {camera && (
        <div className={cn("relative overflow-hidden rounded-[var(--radius-card)] bg-charcoal transition", camOn ? "aspect-[4/3] sm:aspect-video" : "h-0")}>
          <video ref={videoRef} className="h-full w-full object-cover" playsInline muted />
          {camOn && <div className={cn("pointer-events-none absolute inset-6 rounded-2xl border-2 transition", flash ? "border-sage bg-sage/20" : "border-ivory/70")} />}
          {camOn && torch !== "none" && (
            <button type="button" onClick={toggleTorch} aria-pressed={torch === "on"} aria-label={torch === "on" ? "Turn the light off" : "Turn the light on"}
              className={cn("absolute bottom-3 right-3 flex h-12 w-12 items-center justify-center rounded-full shadow-lg", torch === "on" ? "bg-amber text-charcoal" : "bg-charcoal/80 text-ivory")}>
              {torch === "on" ? <Flashlight className="h-6 w-6" aria-hidden /> : <FlashlightOff className="h-6 w-6" aria-hidden />}
            </button>
          )}
        </div>
      )}
      {/* not a <form>: this component is often placed inside another form */}
      <div className="flex gap-2">
        <div className="relative flex-1">
          {showKeys ? <Keyboard className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-taupe" aria-hidden /> : <ScanLine className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-taupe" aria-hidden />}
          <input ref={inputRef} enterKeyHint="go" onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); const v = e.currentTarget.value; e.currentTarget.value = ""; emit(v); } }}
            inputMode={showKeys ? "text" : "none"} autoCapitalize="characters" autoCorrect="off" autoComplete="off" spellCheck={false}
            placeholder={showKeys ? placeholder : `${placeholder} (scanner ready)`} aria-label={placeholder} data-scanner-input
            className={cn("h-14 w-full rounded-full border bg-paper pl-12 pr-4 text-lg tracking-wide focus:outline-none", flash ? "border-sage-deep" : "border-taupe-soft focus:border-sage-deep")} />
        </div>
        {touch && (
          <button type="button" aria-pressed={keys} aria-label={keys ? "Hide the keyboard" : "Type the code with the keyboard"}
            onClick={() => {
              const next = !keys; setKeys(next);
              const el = inputRef.current;
              // set the mode before focusing so the keyboard follows straight away (this runs inside her tap, which iOS requires)
              if (el) { el.inputMode = next ? "text" : "none"; el.blur(); el.focus({ preventScroll: true }); }
            }}
            className={cn("flex h-14 w-14 shrink-0 items-center justify-center rounded-full border transition active:scale-95", keys ? "border-charcoal bg-blush text-charcoal" : "border-taupe-soft bg-paper text-charcoal")}>
            {keys ? <KeyboardOff className="h-6 w-6" aria-hidden /> : <Keyboard className="h-6 w-6" aria-hidden />}
          </button>
        )}
        {camera && (
          <button type="button" onClick={toggleCamera} disabled={starting} aria-label={camOn ? "Turn camera off" : "Scan with camera"} aria-pressed={camOn}
            className={cn("flex h-14 w-14 shrink-0 items-center justify-center rounded-full transition active:scale-95 disabled:opacity-60", camOn ? "bg-blush text-charcoal" : "bg-charcoal text-ivory")}>
            {camOn ? <CameraOff className="h-6 w-6" aria-hidden /> : <Camera className="h-6 w-6" aria-hidden />}
          </button>
        )}
      </div>
      {help && (
        <div className="rounded-2xl bg-amber-soft px-4 py-3 text-sm text-[#8a6420]" role="alert">
          <p className="font-semibold">{help.title}</p>
          <ol className={cn("mt-1 space-y-1", help.steps.length > 1 && "list-decimal pl-5")}>{help.steps.map((s) => <li key={s}>{s}</li>)}</ol>
          {help.detail && <p className="mt-2 text-xs opacity-80" data-testid="camera-error">If you ask for help, mention this: {help.detail}</p>}
        </div>
      )}
    </div>
  );
}
