"use client";
import { useState, useSyncExternalStore } from "react";
import { Share, SquarePlus, X } from "lucide-react";

const KEY = "rs.install-help.dismissed";

/** iPhone or iPad (iPadOS says it is a Mac, so also check for touch). */
export function isIos(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
/** Opened from the home screen icon rather than a browser tab. */
export function isInstalledApp(): boolean {
  if (typeof window === "undefined") return false;
  return (navigator as unknown as { standalone?: boolean }).standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

const noChange = () => () => {};
function shouldOffer(): boolean {
  let dismissed = false;
  try { dismissed = localStorage.getItem(KEY) === "1"; } catch { /* storage blocked */ }
  return isIos() && !isInstalledApp() && !dismissed;
}

/**
 * How to put the app on the home screen of an iPhone or iPad. iOS has no install prompt a site can trigger, so these are
 * the manual steps. Shown only on iOS, only in a browser tab (not once installed), and it stays away after "Not now".
 */
export function InstallHelp({ className }: { className?: string }) {
  // decided in the browser only (the server can't know the device), without a flash of the wrong state
  const wanted = useSyncExternalStore(noChange, shouldOffer, () => false);
  const [closed, setClosed] = useState(false);
  if (!wanted || closed) return null;
  const safari = !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent);
  return (
    <aside className={`rounded-2xl border border-taupe-soft bg-paper p-4 text-sm ${className ?? ""}`} aria-label="Add this app to your home screen">
      <div className="flex items-start justify-between gap-2">
        <h2 className="font-display text-lg">Put Resale Studio on your home screen</h2>
        <button type="button" aria-label="Not now" onClick={() => { try { localStorage.setItem(KEY, "1"); } catch { /* fine */ } setClosed(true); }} className="-mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full hover:bg-taupe-soft/60"><X className="h-5 w-5" aria-hidden /></button>
      </div>
      <p className="mt-1 text-charcoal-soft">It opens full screen like an app and keeps you signed in separately from Safari.</p>
      {safari ? (
        <ol className="mt-2 list-decimal space-y-1 pl-5">
          <li>Tap the <Share className="inline h-4 w-4 align-text-bottom" aria-hidden /> <strong>Share</strong> button (bottom of the screen on iPhone, top right on iPad).</li>
          <li>Scroll down and tap <SquarePlus className="inline h-4 w-4 align-text-bottom" aria-hidden /> <strong>Add to Home Screen</strong>.</li>
          <li>Tap <strong>Add</strong>. Open the new icon and sign in once more there.</li>
        </ol>
      ) : (
        <p className="mt-2">Open this page in <strong>Safari</strong> first, then tap <strong>Share</strong> and <strong>Add to Home Screen</strong>.</p>
      )}
      <p className="mt-2 text-charcoal-soft">Photos that are still waiting to upload stay with the place they were taken (Safari or the home screen app), so finish those before switching.</p>
    </aside>
  );
}
