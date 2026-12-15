import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireUser } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { Badge, Card, CardTitle, LinkButton, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { getProduct, intakeSuggestions } from "@/server/inventory";
import { STATUS_GROUPS, PHOTO_TEMPLATES } from "../../inventory/shared";
import { ArchiveButton, ProductForm, VariantEditor } from "../product-client";

export const metadata = { title: "Product" };

const groupCounts = (c: Record<string, number>) => STATUS_GROUPS.map((g) => ({ key: g.key, label: g.label, n: g.statuses.reduce((s, st) => s + (c[st] ?? 0), 0) }));
const totalOf = (c: Record<string, number>) => Object.entries(c).reduce((s, [k, n]) => (k === "reserved_label" ? s : s + n), 0);
const money = (c: number | null) => (c == null ? "" : fmtCents(c).replace(/[$,]/g, ""));

function Counts({ counts, href }: { counts: Record<string, number>; href: string }) {
  const groups = groupCounts(counts).filter((g) => g.n > 0);
  if (!groups.length) return <span className="text-sm text-taupe-deep">No items yet</span>;
  return (
    <span className="flex flex-wrap gap-1.5">
      {groups.map((g) => (
        <Link key={g.key} href={`${href}&status=${g.key}`} className="inline-flex min-h-8 items-center">
          <Badge tone={g.key === "in_stock" ? "sage" : g.key === "listed" ? "blush" : g.key === "sold" ? "amber" : g.key === "missing" ? "rose" : "neutral"}>{g.n.toLocaleString()} {g.label.toLowerCase()}</Badge>
        </Link>
      ))}
    </span>
  );
}

export default async function ProductPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireUser();
  const data = await ctx.db(async (tx) => {
    const p = await getProduct(tx, id);
    return p ? { p, s: await intakeSuggestions(tx) } : null;
  });
  if (!data) notFound();
  const { p, s } = data;
  const product = p.product;
  const canEdit = can(ctx, "inventory");
  const itemsHref = `/inventory?q=${product.product_code}`;
  const total = totalOf(p.totals);
  const label = (v: { size: string; color: string; pattern: string; material: string; style: string }) => [v.size, v.color, v.pattern, v.material, v.style].filter(Boolean).join(" · ") || "No size or color";

  return (
    <div className="space-y-4">
      <PageHeader title={product.name} subtitle={[product.brand, product.category, product.product_code].filter(Boolean).join(" · ")} back="/products"
        action={canEdit && !product.archived ? <LinkButton href={`/add?product=${product.id}`} size="sm">Add items</LinkButton> : undefined} />
      {product.archived && <Notice tone="amber" title="This product is hidden">It won&apos;t show up when adding items. Its existing items are untouched.</Notice>}

      <Card>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>Items</CardTitle>
          {total > 0 && <Link href={itemsHref} className="text-sm font-medium text-sage-deep underline">See all {total.toLocaleString()}</Link>}
        </div>
        <div className="mt-2">
          {total > 0 ? <Counts counts={p.totals} href={itemsHref} /> : <p className="text-charcoal-soft">No items of this product yet. {canEdit && !product.archived ? "Use Add items to bring some in." : ""}</p>}
        </div>
      </Card>

      <SectionTitle>Sizes and colors</SectionTitle>
      {p.variants.length === 0 && <p className="text-charcoal-soft">None yet. They&apos;re created as you add items, or you can set them up here.</p>}
      <ul className="space-y-2">
        {p.variants.map((v) => (
          <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-taupe-soft/70 bg-paper px-4 py-2">
            <span className="min-w-0">
              <span className="block font-medium">{label(v)}</span>
              <Counts counts={v.counts} href={`${itemsHref}&variant=${v.id}`} />
            </span>
            {canEdit && <VariantEditor productId={product.id} variant={v} canDelete={ctx.isAdmin && totalOf(v.counts) === 0 && !v.counts.reserved_label} />}
          </li>
        ))}
        {totalOf(p.noVariantCounts) > 0 && (
          <li className="rounded-2xl border border-dashed border-taupe bg-paper/60 px-4 py-2">
            <span className="block font-medium">No size or color recorded</span>
            <Counts counts={p.noVariantCounts} href={itemsHref} />
          </li>
        )}
      </ul>
      {canEdit && <VariantEditor productId={product.id} variant={null} />}

      <SectionTitle>Product details</SectionTitle>
      {canEdit ? (
        <Card>
          <ProductForm id={product.id} brands={s.brands} categories={s.categories} initial={{
            name: product.name, brand: product.brand ?? "", model: product.model ?? "", upc: product.upc ?? "", category: product.category ?? "", subcategory: product.subcategory ?? "",
            description: product.description ?? "", material: product.material ?? "", retail: money(product.retail_cents), suggested: money(product.suggested_price_cents),
            photoTemplate: product.photo_template, authenticityNotes: product.authenticity_notes ?? "", sharedPhotosOk: product.shared_photos_ok,
          }} />
        </Card>
      ) : (
        <Card>
          <dl className="divide-y divide-taupe-soft/70">
            {([["Brand", product.brand], ["Style or model number", product.model], ["Barcode number", product.upc], ["Category", product.category], ["Subcategory", product.subcategory], ["Material", product.material],
              ["Original retail price", product.retail_cents == null ? null : fmtCents(product.retail_cents)], ["Suggested price", product.suggested_price_cents == null ? null : fmtCents(product.suggested_price_cents)],
              ["Photo style", PHOTO_TEMPLATES.find((t) => t.value === product.photo_template)?.label], ["Description", product.description], ["Authenticity notes", product.authenticity_notes]] as [string, string | null | undefined][])
              .filter(([, v]) => v).map(([k, v]) => <div key={k} className="flex justify-between gap-4 py-2"><dt className="shrink-0 text-charcoal-soft">{k}</dt><dd className="text-right">{v}</dd></div>)}
          </dl>
        </Card>
      )}
      {canEdit && <ArchiveButton id={product.id} archived={product.archived} />}
    </div>
  );
}
