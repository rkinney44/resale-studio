import { notFound, redirect } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { Notice, PageHeader } from "@/components/ui";
import { getPurchase, listSuppliers } from "@/server/purchases";
import { updatePurchaseAction } from "../../actions";
import { PurchaseForm } from "../../_ui/purchase-form";
import { dollars } from "@/server/accounting";

export const metadata = { title: "Edit purchase" };

export default async function EditPurchasePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireFin();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  if (!can(ctx, "finance")) redirect(`/purchases/${id}`);
  const { data, suppliers } = await ctx.db(async (tx) => ({ data: await getPurchase(tx, id), suppliers: await listSuppliers(tx) }));
  if (!data) notFound();
  const l = data.lot;
  const amt = (c: number | null) => (c === null || Number(c) === 0 ? "" : dollars(Number(c)));
  return (
    <div className="mx-auto max-w-xl">
      <PageHeader title="Edit purchase" subtitle={l.lot_code} back={`/purchases/${id}`} />
      {data.items.length > 0 && <div className="mb-4"><Notice tone="blush">Changing the amounts here re-spreads the cost across the {data.items.length} {data.items.length === 1 ? "item" : "items"} in this purchase. Costs you set by hand are kept.</Notice></div>}
      <PurchaseForm action={updatePurchaseAction.bind(null, id)} suppliers={suppliers.map((s) => s.name)} submitLabel="Save changes" askReason
        initial={{ supplier: l.supplier_name ?? "", purchase_date: l.purchase_date ?? "", cost_basis: l.cost_basis, merchandise: l.merchandise_cents === null ? "" : dollars(Number(l.merchandise_cents)),
          shipping: amt(l.shipping_cents), tax: amt(l.tax_cents), discount: amt(l.discount_cents), qty: l.qty_purchased == null ? "" : String(l.qty_purchased),
          payment_method: l.payment_method ?? "", return_eligible: l.return_eligible, return_deadline: l.return_deadline ?? "", notes: l.notes ?? "" }} />
    </div>
  );
}
