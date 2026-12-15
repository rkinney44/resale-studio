// Scheduled job (see vercel.json). Vercel sends "Authorization: Bearer $CRON_SECRET"; anything else is turned away.
import { env } from "@/lib/env";
import { asService } from "@/lib/db";
import { handleCron } from "@/server/notify";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handleCron(req, "weekly", env.cronSecret, asService);
}
