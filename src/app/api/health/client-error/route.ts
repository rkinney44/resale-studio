// Receives a report from the on-screen error boundaries (src/app/global-error.tsx, src/app/(app)/error.tsx).
// Signed-in team members only, small bodies only, and nothing from the body is trusted beyond being stored as text.
import { getCtx } from "@/lib/auth";
import { recordError } from "@/server/errors";

export const dynamic = "force-dynamic";
const MAX_BYTES = 8 * 1024;

export async function POST(req: Request) {
  const headers = { "Cache-Control": "no-store" };
  const ctx = await getCtx();
  if (!ctx) return Response.json({ ok: false }, { status: 401, headers });
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) return Response.json({ ok: false }, { status: 413, headers });
  const raw = await req.text();
  if (Buffer.byteLength(raw) > MAX_BYTES) return Response.json({ ok: false }, { status: 413, headers });
  let b: Record<string, unknown>;
  try { b = JSON.parse(raw) as Record<string, unknown>; } catch { return Response.json({ ok: false }, { status: 400, headers }); }
  const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : null);
  const message = str(b.message, 500);
  if (!message) return Response.json({ ok: false }, { status: 400, headers });
  const r = await recordError({ source: "client", message, digest: str(b.digest, 80), stack: str(b.stack, 4000), route: str(b.route, 200), userId: ctx.userId });
  return Response.json({ ok: r.stored }, { status: 200, headers });
}
