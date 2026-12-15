"use client";
import type { ScanOutcome } from "@/server/orders";

export type Banner = { tone: "ok" | "warn" | "wrong"; title: string; body?: string; expected?: { itemCode: string; name: string; location: string | null }[] } | null;

export function bannerFor(r: ScanOutcome, okTitle: (r: Extract<ScanOutcome, { result: "ok" }>) => string): Banner {
  if (r.result === "ok") return { tone: "ok", title: okTitle(r), body: r.name };
  if (r.result === "already") return { tone: "warn", title: r.message, body: r.name };
  if (r.result === "not_item") return { tone: "warn", title: r.message, body: `Scanned: ${r.scanned}` };
  return { tone: "wrong", title: "Wrong item", body: `${r.message}${r.scannedName ? ` (${r.scannedName})` : ""}`, expected: r.expected };
}

/** The result of the last scan. A wrong item gets a large red banner with what was expected, in words as well as color. */
export function ScanBanner({ banner, expectedLabel }: { banner: Banner; expectedLabel: string }) {
  if (!banner) return null;
  if (banner.tone === "wrong") return (
    <div role="alert" aria-live="assertive" className="rounded-[var(--radius-card)] border-4 border-rose bg-rose p-5 text-white animate-pop">
      <div className="font-display text-3xl">✕ {banner.title}</div>
      {banner.body && <p className="mt-1 text-lg">{banner.body}</p>}
      {banner.expected && banner.expected.length > 0 && (
        <div className="mt-3 rounded-2xl bg-white/15 p-3">
          <div className="text-sm font-semibold uppercase tracking-wide">{expectedLabel}</div>
          <ul className="mt-1 space-y-1">
            {banner.expected.map((e) => <li key={e.itemCode} className="text-lg"><span className="font-semibold">{e.itemCode}</span> · {e.name}{e.location ? ` · shelf/bin ${e.location}` : ""}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
  return (
    <div role="status" aria-live="polite" className={banner.tone === "ok" ? "rounded-2xl bg-sage-soft px-4 py-3 text-sage-deep animate-pop" : "rounded-2xl bg-amber-soft px-4 py-3 text-[#8a6420] animate-pop"}>
      <div className="font-semibold">{banner.tone === "ok" ? "✓ " : ""}{banner.title}</div>
      {banner.body && <div className="text-sm">{banner.body}</div>}
    </div>
  );
}
