import { after } from "next/server";
import { requireUser } from "@/lib/auth";
import { Shell } from "@/components/shell";
import { deliverIfDue } from "@/server/deliver";
import { syncSignInBlocksIfDue } from "@/server/team";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const ctx = await requireUser();
  const orders = await ctx.db(async (tx) => (await tx`select count(*)::int as n from orders where status in ('awaiting_fulfillment','picked','packed')`)[0].n as number);
  // After the page has been sent (so it never slows her down): send any email or phone alerts that are due, and make
  // sure people who were turned off are also blocked from signing in. Both are cheap no-ops almost every time, are
  // throttled per server and never throw. after() is best effort by design, so the daily scheduled job should make
  // the same two calls (requested from its owner in docs/_notes/w2-infra.md).
  after(async () => {
    await deliverIfDue();
    await syncSignInBlocksIfDue();
  });
  return <Shell name={ctx.profile.display_name || ctx.profile.email || ""} badge={{ orders }}>{children}</Shell>;
}
