// Scheduled job (see vercel.json). Vercel sends "Authorization: Bearer $CRON_SECRET"; anything else is turned away.
// The schedule is in UTC (a host limitation); the job itself works out the owner's calendar day from the time zone setting.
// What it does: the step list in notify.defaultSteps("daily"). Each step is isolated and recorded in job_runs.
import { env } from "@/lib/env";
import { asService } from "@/lib/db";
import { handleCron } from "@/server/notify";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  return handleCron(req, "daily", env.cronSecret, asService);
}
