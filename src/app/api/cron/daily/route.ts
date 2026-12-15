// Scheduled job (see vercel.json). Vercel sends "Authorization: Bearer $CRON_SECRET"; anything else is turned away.
import { env } from "@/lib/env";
import { asService } from "@/lib/db";
import { deactivateExpired } from "@/server/team";
import { handleCron } from "@/server/notify";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const res = await handleCron(req, "daily", env.cronSecret, asService);
  // temporary helpers lose access the morning after their end date
  if (res.ok) await asService((tx) => deactivateExpired(tx));
  return res;
}
