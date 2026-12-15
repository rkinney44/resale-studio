// For uptime checks. Public on purpose, so it says only whether the app and its database are answering:
// {"ok":true} with 200, or {"ok":false} with 503. No versions, no configuration, no error text, no data.
import { asService } from "@/lib/db";

export const dynamic = "force-dynamic";
const TIMEOUT_MS = 3000;

export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ok = await Promise.race([
      asService(async (tx) => (await tx`select 1 as ok`).length === 1),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), TIMEOUT_MS); }),
    ]);
    return Response.json({ ok }, { status: ok ? 200 : 503, headers });
  } catch {
    return Response.json({ ok: false }, { status: 503, headers });
  } finally {
    if (timer) clearTimeout(timer);
  }
}
