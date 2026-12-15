import { can, requireUser } from "@/lib/auth";
import { LinkButton, Notice, PageHeader } from "@/components/ui";
import { findProductByUpc, getProductPick, intakeSuggestions, listPurchases, searchProducts } from "@/server/inventory";
import { missingCounts } from "@/server/intake";
import { labelsLeft } from "@/server/labels";
import { AddFlow } from "./add-client";

export const metadata = { title: "Add Item" };

export default async function AddPage({ searchParams }: { searchParams: Promise<{ upc?: string; product?: string; mode?: string }> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  if (!can(ctx, "inventory")) {
    return (
      <div>
        <PageHeader title="Add Item" />
        <Notice tone="blush" title="Your account can't add items">You can still look things up. Ask the owner if you need to add inventory.</Notice>
        <div className="mt-4"><LinkButton href="/inventory" variant="secondary">Go to inventory</LinkButton></div>
      </div>
    );
  }
  const upc = /^(\d{8}|\d{12,14})$/.test(sp.upc ?? "") ? sp.upc! : "";
  const data = await ctx.db(async (tx) => {
    let product = sp.product ? await getProductPick(tx, sp.product) : null;
    if (!product && upc) product = await findProductByUpc(tx, upc);
    const missing = await missingCounts(tx);
    return {
      product, recent: await searchProducts(tx, "", 5), purchases: await listPurchases(tx), left: await labelsLeft(tx),
      toFix: missing.bin + missing.photos + missing.product + missing.size, ...(await intakeSuggestions(tx)),
    };
  });
  return (
    <div>
      <PageHeader title="Add Item" subtitle="Each thing you add gets its own number and label."
        action={data.toFix > 0 ? <LinkButton href="/add/fix" variant="secondary" size="sm">Fill in what&rsquo;s missing</LinkButton> : undefined} />
      <AddFlow initialMode={sp.mode === "batch" ? "batch" : "single"} initialProduct={data.product} newUpc={data.product ? "" : upc}
        recent={data.recent} purchases={data.purchases} brands={data.brands} categories={data.categories}
        labelsWaiting={data.left.left} canPhoto={can(ctx, "photo")} />
    </div>
  );
}
