import { redirect } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { fileUrl } from "@/lib/storage";
import { PageHeader } from "@/components/ui";
import { UserError } from "@/server/core";
import { channelOptions, saleItemLookup } from "@/server/accounting";
import { SaleForm } from "../_ui/sale-form";
import { today } from "../../money/_ui/format";
import type { LookedUp } from "../actions";

export const metadata = { title: "Record a sale" };

export default async function NewSalePage({ searchParams }: { searchParams: Promise<{ item?: string }> }) {
  const ctx = await requireFin();
  if (!can(ctx, "finance")) redirect("/sales");
  const { item } = await searchParams;
  const { channels, looked, error } = await ctx.db(async (tx) => {
    const channels = await channelOptions(tx);
    if (!item) return { channels, looked: null, error: null as string | null };
    try { return { channels, looked: await saleItemLookup(tx, item), error: null as string | null }; }
    catch (e) { if (e instanceof UserError) return { channels, looked: null, error: e.message as string | null }; throw e; }
  });
  const found: LookedUp | null = looked ? { ...looked, photo_url: await fileUrl(looked.photo_path) } : null;
  return (
    <div className="mx-auto max-w-xl">
      <PageHeader title="Record a sale" subtitle="Scan the item, enter what it sold for, done" back="/sales" />
      <SaleForm channels={channels.map((c) => ({ id: c.id, name: c.name, fee_percent_bp: c.fee_percent_bp, processing_percent_bp: c.processing_percent_bp, processing_fixed_cents: Number(c.processing_fixed_cents), fees_verified: c.fees_verified }))}
        initialItem={found} initialError={error} today={today()} />
    </div>
  );
}
