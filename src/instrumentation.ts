// Server-side error reporting. Next.js calls onRequestError whenever the server catches an error while rendering a
// page, running a route handler or a server action (API as documented in this version's own docs:
// node_modules/next/dist/docs/app/api-reference/file-conventions/instrumentation.md).
// Errors are written to the error_log table; the owner sees them under Settings, Problems. See src/server/errors.ts.
import type { Instrumentation } from "next";

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== "nodejs") return; // the database client needs Node
  try {
    const { recordError } = await import("@/server/errors");
    const e = err as { message?: unknown; digest?: unknown; stack?: unknown } | null;
    await recordError({
      source: "server",
      message: e && typeof e.message === "string" ? e.message : String(err),
      digest: e && typeof e.digest === "string" ? e.digest : null,
      stack: e && typeof e.stack === "string" ? e.stack : null,
      // routePath is the route's pattern (for example /inventory/[code]), so no item numbers or search text are stored
      route: context?.routePath || request?.path || null,
      method: request?.method ?? null,
    });
  } catch (e2) {
    console.error("error reporting failed:", e2 instanceof Error ? e2.message : e2);
  }
};
