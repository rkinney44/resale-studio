import Link from "next/link";
import { Search } from "lucide-react";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { EmptyState, Input, LinkButton, PageHeader, Thumb, buttonClass } from "@/components/ui";
import { listProducts } from "@/server/inventory";

export const metadata = { title: "Products" };
const PAGE = 40;

export default async function ProductsPage({ searchParams }: { searchParams: Promise<{ q?: string; hidden?: string; before?: string }> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const q = (sp.q ?? "").trim().slice(0, 200);
  const hidden = sp.hidden === "1";
  // keyset paging: "before" is the product number of the last one already shown, so adding a product never shifts a page
  const before = sp.before && /^\d{1,12}$/.test(sp.before) ? Number(sp.before) : null;
  const { products, nextBefore, total } = await ctx.db((tx) => listProducts(tx, { q, archived: hidden, limit: PAGE, before }));
  const urls = await fileUrls(products.map((p) => p.photo_path));
  const canEdit = can(ctx, "inventory");
  const link = (patch: Record<string, string | undefined>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ q: q || undefined, hidden: hidden ? "1" : undefined, ...patch })) if (v) qs.set(k, v);
    const s = qs.toString();
    return s ? `/products?${s}` : "/products";
  };
  return (
    <div>
      <PageHeader title="Products" subtitle="The styles you carry. Each one can have many items in different sizes and colors." back="/more"
        action={canEdit ? <LinkButton href="/products/new" size="sm">New product</LinkButton> : undefined} />
      <form action="/products" method="get" role="search" className="mb-3 flex gap-2">
        {hidden && <input type="hidden" name="hidden" value="1" />}
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-taupe" aria-hidden />
          <Input type="search" name="q" defaultValue={q} placeholder="Name, brand, style number or barcode" aria-label="Search products" className="rounded-full pl-12" autoComplete="off" />
        </div>
        <button type="submit" className={buttonClass("primary", "md")}>Search</button>
      </form>
      <div className="mb-4 flex flex-wrap items-center gap-4 text-sm">
        <Link href={link({ hidden: undefined })} className={hidden ? "text-charcoal-soft underline" : "font-semibold"} aria-current={hidden ? undefined : "true"}>In use</Link>
        <Link href={link({ hidden: "1" })} className={hidden ? "font-semibold" : "text-charcoal-soft underline"} aria-current={hidden ? "true" : undefined}>Hidden</Link>
        {total > 0 && <span className="ml-auto text-charcoal-soft" role="status">{products.length < total || before ? `Showing ${products.length} of ${total.toLocaleString("en-US")}${q ? " that match" : ""}` : `${total.toLocaleString("en-US")} ${total === 1 ? "product" : "products"}${q ? (total === 1 ? " matches" : " match") : ""}`}</span>}
      </div>

      {products.length === 0 ? (
        q || hidden || before ? (
          <EmptyState title={hidden && !q ? "No hidden products" : "No products match that"} body="Try a different word, or look at everything." action={<LinkButton href="/products" variant="secondary">See all products</LinkButton>} />
        ) : (
          <EmptyState title="No products yet" body="A product is created the first time you add an item of it. You can also set one up here before the items arrive."
            action={canEdit ? <div className="flex flex-wrap justify-center gap-2"><LinkButton href="/add">Add an item</LinkButton><LinkButton href="/products/new" variant="secondary">New product</LinkButton></div> : undefined} />
        )
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {products.map((p, i) => (
            <li key={p.id}>
              <Link href={`/products/${p.id}`} className="flex items-center gap-3 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3 shadow-[var(--shadow-soft)] transition hover:border-taupe active:scale-[0.99]">
                <Thumb src={urls[i]} alt={p.name} className="w-20 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{p.name}</span>
                  <span className="block truncate text-sm text-charcoal-soft">{[p.brand, p.category].filter(Boolean).join(" · ") || p.product_code}</span>
                  <span className="mt-1 block text-sm">
                    <span className="font-semibold tabular-nums">{p.on_hand.toLocaleString()}</span> on hand
                    <span className="text-taupe-deep"> · {p.total.toLocaleString()} ever · {p.variant_count} {p.variant_count === 1 ? "size/color" : "sizes/colors"}</span>
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-6 flex justify-center gap-3">
        {before && <Link href={link({})} className={buttonClass("ghost", "md")}>Back to newest</Link>}
        {nextBefore && <Link href={link({ before: String(nextBefore) })} className={buttonClass("secondary", "md")}>Show more</Link>}
      </div>
    </div>
  );
}
