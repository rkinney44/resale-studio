// Detailed health check for whoever looks after the site. Needs "Authorization: Bearer $CRON_SECRET".
// Answers 200 when everything passes and 503 when any check fails, with a short reason per check and no secret values.
import { env } from "@/lib/env";
import { deepHealth, sameSecret } from "../checks";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request) {
  const headers = { "Cache-Control": "no-store" };
  if (!env.cronSecret) return Response.json({ ok: false, error: "Not set up: CRON_SECRET is missing." }, { status: 503, headers });
  if (!sameSecret(req.headers.get("authorization") ?? "", `Bearer ${env.cronSecret}`)) return Response.json({ ok: false, error: "Not authorized." }, { status: 401, headers });
  const report = await deepHealth();
  return Response.json(report, { status: report.ok ? 200 : 503, headers });
}
