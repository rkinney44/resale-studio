"use client";
import { useEffect, useState } from "react";
import { Button, Notice } from "@/components/ui";

type State = "checking" | "unsupported" | "needs-install" | "needs-update" | "denied" | "off" | "on" | "working";

function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4);
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Ask the installed service worker whether it knows how to show a pushed alert (it answers only once that update is in). */
function workerShowsAlerts(reg: ServiceWorkerRegistration): Promise<boolean> {
  return new Promise((resolve) => {
    const w = reg.active;
    if (!w) return resolve(false);
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(false), 1500);
    ch.port1.onmessage = (e) => { clearTimeout(t); resolve(e.data?.type === "rs-push-ready"); };
    w.postMessage({ type: "rs-push-check" }, [ch.port2]);
  });
}

/**
 * Turns alerts on or off for THIS device. Permission is only ever asked from the button tap, which iPhone and iPad
 * require. On iPhone and iPad alerts only work from the app on the Home Screen (iOS 16.4 or later).
 */
export function PushToggle({ vapidPublicKey, devices }: { vapidPublicKey: string; devices: number }) {
  const [state, setState] = useState<State>("checking");
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
        const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes("Mac") && "ontouchend" in document);
        const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
        return live && setState(ios && !standalone ? "needs-install" : "unsupported");
      }
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) return live && setState("needs-update");
      if (!(await workerShowsAlerts(reg))) return live && setState("needs-update");
      if (Notification.permission === "denied") return live && setState("denied");
      const sub = await reg.pushManager.getSubscription();
      if (live) setState(sub ? "on" : "off");
    })().catch(() => live && setState("unsupported"));
    return () => { live = false; };
  }, []);

  async function turnOn() {
    setMsg(null); setState("working");
    try {
      const permission = await Notification.requestPermission(); // must be the direct result of this tap
      if (permission !== "granted") { setState(permission === "denied" ? "denied" : "off"); return; }
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(vapidPublicKey) }));
      const res = await fetch("/api/push/subscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subscription: sub.toJSON(), label: navigator.platform || "device" }) });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !j.ok) { await sub.unsubscribe().catch(() => undefined); setMsg(j.error ?? "Alerts couldn't be turned on. Please try again."); setState("off"); return; }
      setState("on"); setMsg("Alerts are on for this device. Send yourself a test below.");
    } catch { setMsg("Alerts couldn't be turned on. Please try again."); setState("off"); }
  }
  async function turnOff() {
    setMsg(null); setState("working");
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await fetch("/api/push/subscribe", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
        await sub.unsubscribe();
      }
      setState("off"); setMsg("Alerts are off for this device.");
    } catch { setMsg("That didn't work. Please try again."); setState("on"); }
  }

  return (
    <div className="mt-2 space-y-2">
      {state === "checking" && <p className="text-sm text-charcoal-soft">Checking this device…</p>}
      {state === "needs-install" && <Notice tone="amber">On an iPhone or iPad, alerts only work from the app on your Home Screen. Add it (Share, then Add to Home Screen), open it from the new icon, and come back to this page.</Notice>}
      {state === "unsupported" && <Notice tone="amber">This browser can&apos;t receive alerts. Email alerts still work.</Notice>}
      {state === "needs-update" && <Notice tone="amber">Alerts on this device aren&apos;t available yet. They need the live site (not a test copy) and its latest update. Email alerts still work.</Notice>}
      {state === "denied" && <Notice tone="amber">Notifications are blocked for this app on this device. Allow them in the device&apos;s Settings under Notifications, then come back here.</Notice>}
      {(state === "off" || state === "working") && <Button type="button" onClick={turnOn} disabled={state === "working"}>{state === "working" ? "Working…" : "Turn on alerts on this device"}</Button>}
      {state === "on" && <Button type="button" variant="secondary" onClick={turnOff}>Turn off alerts on this device</Button>}
      {msg && <Notice tone="sage">{msg}</Notice>}
      <p className="text-sm text-charcoal-soft">{devices === 0 ? "No devices have alerts on yet." : `${devices} of your devices ${devices === 1 ? "has" : "have"} alerts on.`} Each phone or tablet is turned on separately.</p>
    </div>
  );
}
