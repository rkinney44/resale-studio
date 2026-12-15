"use client"; // error boundaries must be Client Components
import { useEffect } from "react";
import { reportScreenError } from "./report-error";

/**
 * The last-resort screen, shown when even the app frame could not be drawn. It replaces the root layout, so it brings
 * its own <html>, <body> and styles (global styles are not available here).
 */
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => { reportScreenError(error); }, [error]);
  const digest = typeof error === "object" && error !== null && "digest" in error ? String((error as { digest?: unknown }).digest ?? "") : "";
  const button = { minHeight: 48, padding: "0 24px", borderRadius: 999, fontSize: 18, border: 0, background: "#33302d", color: "#faf6ef" } as const;
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#faf6ef", color: "#33302d", fontFamily: "system-ui, -apple-system, sans-serif" }}>
        <title>Something went wrong · Resale Studio</title>
        <main role="alert" style={{ maxWidth: 352, margin: "22vh auto 0", padding: "0 24px", textAlign: "center" }}>
          <h1 style={{ fontFamily: "Georgia, serif", fontWeight: 500, fontSize: 28, margin: "0 0 12px" }}>Something went wrong</h1>
          <p style={{ color: "#6b655f", margin: "0 0 24px" }}>Your work is saved up to the last step. Nothing you already saved was lost.</p>
          <button type="button" onClick={() => retry()} style={button}>Try again</button>
          {/* a full page load on purpose: the app frame itself failed, so client-side navigation cannot be trusted */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <p style={{ margin: "16px 0 0" }}><a href="/" style={{ color: "#33302d" }}>Go to Home</a></p>
          {digest ? <p style={{ color: "#6b655f", fontSize: 13, margin: "24px 0 0" }}>Reference: {digest}</p> : null}
        </main>
      </body>
    </html>
  );
}
