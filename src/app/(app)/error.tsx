"use client"; // error boundaries must be Client Components
import { useEffect } from "react";
import { reportScreenError } from "../report-error";

/**
 * Shown in place of a screen that crashed, inside the normal app frame (the menu still works).
 * Props are this Next.js version's: `error` and `retry` (node_modules/next/dist/docs/app/api-reference/file-conventions/error.md).
 */
export default function ScreenError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => { reportScreenError(error); }, [error]);
  const digest = typeof error === "object" && error !== null && "digest" in error ? String((error as { digest?: unknown }).digest ?? "") : "";
  return (
    <div className="mx-auto max-w-md px-2 py-10 text-center" role="alert">
      <h1 className="font-display text-3xl">Something went wrong</h1>
      <p className="mt-3 text-charcoal-soft">Your work is saved up to the last step. Nothing you already saved was lost.</p>
      <div className="mt-6 flex flex-col gap-3">
        <button type="button" onClick={() => retry()} className="min-h-12 rounded-full bg-charcoal px-6 text-lg font-medium text-ivory">Try again</button>
        {/* a full page load on purpose: it also recovers from a stale app version */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a href="/" className="min-h-12 rounded-full border border-taupe px-6 py-3 text-lg font-medium">Go to Home</a>
      </div>
      <p className="mt-6 text-sm text-charcoal-soft">If it keeps happening, the owner can see what went wrong under Settings, Problems.{digest ? ` Reference: ${digest}` : ""}</p>
    </div>
  );
}
