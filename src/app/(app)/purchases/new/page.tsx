import { redirect } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { LinkButton, PageHeader } from "@/components/ui";
import { listSuppliers } from "@/server/purchases";
import { createPurchaseAction } from "../actions";
import { PurchaseForm } from "../_ui/purchase-form";
import { today } from "../../money/_ui/format";

export const metadata = { title: "New purchase" };

export default async function NewPurchasePage() {
  const ctx = await requireFin();
  if (!can(ctx, "finance")) redirect("/purchases");
  const suppliers = await ctx.db((tx) => listSuppliers(tx));
  return (
    <div className="mx-auto max-w-xl">
      <PageHeader title="New purchase" subtitle="A quick record of what you bought. You can add the items and a receipt afterwards." back="/purchases" />
      <div className="mb-4"><LinkButton variant="secondary" href="/purchases/receipts" className="w-full">Have a receipt? Start from it instead</LinkButton></div>
      <PurchaseForm action={createPurchaseAction} suppliers={suppliers.map((s) => s.name)} submitLabel="Save purchase"
        initial={{ supplier: "", purchase_date: today(), cost_basis: "verified", merchandise: "", shipping: "", tax: "", discount: "", qty: "", payment_method: "", return_eligible: false, return_deadline: "", notes: "" }} />
    </div>
  );
}
