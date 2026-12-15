// Scheduled job (see vercel.json). Vercel sends "Authorization: Bearer $CRON_SECRET"; anything else is turned away.
// What it does: the step list in notify.defaultSteps("weekly"). Each step is isolated and recorded in job_runs.
import { env } from "@/lib/env";
import { asService } from "@/lib/db";
import { handleCron } from "@/server/notify";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  return handleCron(req, "weekly", env.cronSecret, asService);
}
