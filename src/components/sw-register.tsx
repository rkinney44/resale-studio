"use client";
import { useEffect } from "react";

/**
 * Registers the service worker (public/sw.js) on the live site only, so development never fights a stale cache.
 * The worker caches static build files and shows an offline message; it never stores pages or data.
 */
export function SwRegister() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => { /* the app works fine without it */ });
  }, []);
  return null;
}
