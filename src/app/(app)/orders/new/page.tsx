import { can, requireFin } from "@/lib/auth";
import { Notice, PageHeader } from "@/components/ui";
import { listChannels } from "@/server/channels";
import { NewOrderClient } from "./new-order-client";

export const metadata = { title: "New order" };

export default async function NewOrderPage() {
  const ctx = await requireFin();
  const channels = await ctx.db((tx) => listChannels(tx));
  return (
    <div>
      <PageHeader title="New order" subtitle="For a sale that needs to be shipped." back="/orders" />
      {can(ctx, "finance")
        ? <NewOrderClient channels={channels.map((c) => ({ id: c.id, name: c.name }))} />
        : <Notice tone="blush">Creating an order records a sale, so it needs the owner or a partner with money access.</Notice>}
    </div>
  );
}
