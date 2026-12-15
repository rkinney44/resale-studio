import { requireUser } from "@/lib/auth";
import { Shell } from "@/components/shell";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const ctx = await requireUser();
  const orders = await ctx.db(async (tx) => (await tx`select count(*)::int as n from orders where status in ('awaiting_fulfillment','picked','packed')`)[0].n as number);
  return <Shell name={ctx.profile.display_name || ctx.profile.email || ""} badge={{ orders }}>{children}</Shell>;
}
