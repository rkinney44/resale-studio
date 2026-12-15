import { can, requireUser } from "@/lib/auth";
import { Card, Notice, PageHeader } from "@/components/ui";
import { intakeSuggestions } from "@/server/inventory";
import { ProductForm } from "../product-client";

const BLANK_PRODUCT = { name: "", brand: "", model: "", upc: "", category: "", subcategory: "", description: "", material: "", retail: "", suggested: "", photoTemplate: "apparel", authenticityNotes: "", sharedPhotosOk: false };

export const metadata = { title: "New product" };

export default async function NewProductPage({ searchParams }: { searchParams: Promise<{ upc?: string }> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const upc = /^\d{6,14}$/.test(sp.upc ?? "") ? sp.upc! : "";
  if (!can(ctx, "inventory")) {
    return <div><PageHeader title="New product" back="/products" /><Notice tone="blush">Your account can look at products but not add them. Ask the owner if you need access.</Notice></div>;
  }
  const s = await ctx.db((tx) => intakeSuggestions(tx));
  return (
    <div>
      <PageHeader title="New product" subtitle="Just the basics. You add sizes, colors and the items themselves next." back="/products" />
      <Card><ProductForm id={null} initial={{ ...BLANK_PRODUCT, upc }} brands={s.brands} categories={s.categories} /></Card>
    </div>
  );
}
