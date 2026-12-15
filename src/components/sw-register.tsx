"use client";
import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

/**
 * Registers the service worker (public/sw.js) on the live site only, so development never fights a stale cache.
 * The worker caches static build files and shows an offline page; it never stores pages or data.
 *
 * Updates: a new version installs in the background and waits. This shows "A new version is ready, tap to refresh";
 * nothing reloads until she taps. Work waiting to upload lives in the device's own storage (IndexedDB), which a refresh
 * does not touch, and an upload that was mid-way simply goes back in line.
 * Set NEXT_PUBLIC_SW_DEV=1 to register it in development for testing.
 */
export function SwRegister() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const refreshing = useRef(false);
  useEffect(() => {
    const enabled = process.env.NODE_ENV === "production" || process.env.NEXT_PUBLIC_SW_DEV === "1";
    if (!enabled || !("serviceWorker" in navigator)) return;
    let reg: ServiceWorkerRegistration | null = null;
    let stop = false;
    const offer = (w: ServiceWorker | null) => { if (w && navigator.serviceWorker.controller) setWaiting(w); }; // no controller = first install, nothing to refresh
    const watch = (r: ServiceWorkerRegistration) => {
      offer(r.waiting);
      r.addEventListener("updatefound", () => {
        const w = r.installing;
        w?.addEventListener("statechange", () => { if (w.state === "installed") offer(w); });
      });
    };
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).then((r) => { if (stop) return; reg = r; watch(r); }).catch(() => { /* the app works fine without it */ });
    // an installed home-screen app can stay open for days: look for a new version whenever it comes back to the front
    const check = () => { if (document.visibilityState === "visible") reg?.update().catch(() => {}); };
    document.addEventListener("visibilitychange", check);
    const hourly = setInterval(check, 60 * 60_000);
    const onChange = () => { if (refreshing.current) { refreshing.current = false; window.location.reload(); } }; // reload only when she asked for it
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
    return () => { stop = true; document.removeEventListener("visibilitychange", check); clearInterval(hourly); navigator.serviceWorker.removeEventListener("controllerchange", onChange); };
  }, []);

  if (!waiting) return null;
  return (
    <div className="no-print fixed inset-x-0 top-0 z-50 flex justify-center px-3 pt-[calc(0.5rem+env(safe-area-inset-top))]" role="status">
      <button type="button" data-testid="update-ready"
        onClick={() => {
          refreshing.current = true;
          waiting.postMessage({ type: "SKIP_WAITING" });
          setTimeout(() => { if (refreshing.current) window.location.reload(); }, 4000); // if the hand-over is slow, refresh anyway
        }}
        className="flex min-h-12 items-center gap-2 rounded-full bg-charcoal px-5 text-sm font-medium text-ivory shadow-lg">
        <RefreshCw className="h-4 w-4" aria-hidden /> A new version is ready, tap to refresh
      </button>
    </div>
  );
}
