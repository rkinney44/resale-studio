"use client";

const sent = new Set<string>();

/**
 * Tell the server a screen crashed, once per distinct error per page load. Best effort: if the report itself fails
 * (offline, signed out), nothing else happens. Only the error's own text is sent, never form contents.
 */
export function reportScreenError(error: unknown): void {
  try {
    const e = (typeof error === "object" && error !== null ? error : {}) as { message?: unknown; digest?: unknown; stack?: unknown };
    const message = typeof e.message === "string" && e.message ? e.message : String(error);
    const digest = typeof e.digest === "string" ? e.digest : "";
    const key = digest || message;
    if (sent.has(key) || sent.size >= 5) return;
    sent.add(key);
    const body = JSON.stringify({ message: message.slice(0, 500), digest: digest.slice(0, 80), stack: typeof e.stack === "string" ? e.stack.slice(0, 3000) : "", route: window.location.pathname.slice(0, 200) });
    void fetch("/api/health/client-error", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true, credentials: "same-origin" }).catch(() => undefined);
  } catch { /* reporting must never make things worse */ }
}
