import { can, requireUser } from "@/lib/auth";
import { fileUrl } from "@/lib/storage";
import { LinkButton, Notice, PageHeader } from "@/components/ui";
import { intakeSuggestions, searchProducts } from "@/server/inventory";
import { MISSING_KINDS, isMissingKind, missingCounts, nextMissing, type MissingKind } from "@/server/intake";
import { FixQueue } from "./fix-client";

export const metadata = { title: "Fill in what's missing" };

/** Items that are missing a bin, a photo, a product or a size, shown one at a time with the quickest way to fix each. */
export default async function FixPage({ searchParams }: { searchParams: Promise<{ kind?: string }> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const canEdit = can(ctx, "inventory"), canPhoto = can(ctx, "photo");
  if (!canEdit && !canPhoto) {
    return (
      <div>
        <PageHeader title="Fill in what's missing" back="/recovery" />
        <Notice tone="blush" title="Your account can follow along">Fixing items needs an inventory or photo account. Ask the owner if you need access.</Notice>
        <div className="mt-4"><LinkButton href="/inventory" variant="secondary">Go to inventory</LinkButton></div>
      </div>
    );
  }
  const data = await ctx.db(async (tx) => {
    const counts = await missingCounts(tx);
    // start where there is the most to gain: the asked-for kind, else the first kind this person can fix that has anything in it
    const allowed = MISSING_KINDS.filter((k) => (k === "photos" ? canPhoto : canEdit));
    const kind: MissingKind = isMissingKind(sp.kind) && allowed.includes(sp.kind) ? sp.kind : allowed.find((k) => counts[k] > 0) ?? allowed[0];
    const item = await nextMissing(tx, kind);
    return { counts, kind, allowed, item, recent: await searchProducts(tx, "", 5), ...(await intakeSuggestions(tx)) };
  });
  const first = data.item ? { ...data.item, photoUrl: await fileUrl(data.item.photo_path) } : null;
  return (
    <div>
      <PageHeader title="Fill in what's missing" back="/recovery" subtitle="One item at a time. Fix it or skip it. Nothing here is urgent." />
      <FixQueue initialKind={data.kind} allowed={data.allowed} initialCounts={data.counts} initialItem={first} recent={data.recent} brands={data.brands} categories={data.categories} />
    </div>
  );
}
