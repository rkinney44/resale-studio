import { requireUser } from "@/lib/auth";
import { fmtDate } from "@/lib/time";
import { UserError } from "@/server/core";
import { Card, EmptyState, LinkButton, Notice, PageHeader, Row, SectionTitle } from "@/components/ui";
import { STICKER_FORMATS, getLabelSettings, loadLotLabels, purchasesForLabels } from "@/server/labels";
import { formatOptions } from "../formats";
import { LotPrint } from "./lot-print";

export const metadata = { title: "Purchase labels" };
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Labels for the boxes and bags a purchase came in. Supplier, date and piece count only: never what was paid. */
export default async function PurchaseLabelsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const ref = one(sp.lot);
  const { settings, list, chosen, error } = await ctx.db(async (tx) => {
    let chosen: Awaited<ReturnType<typeof loadLotLabels>> | null = null, error: string | null = null;
    if (ref) { try { chosen = await loadLotLabels(tx, [ref], 1); } catch (e) { if (e instanceof UserError) error = e.message; else throw e; } }
    return { settings: await getLabelSettings(tx), list: ref ? [] : await purchasesForLabels(tx), chosen, error };
  });

  if (ref) {
    const l = chosen?.labels[0];
    return (
      <div>
        <PageHeader title="Purchase labels" back="/labels/purchases" subtitle={l ? `Purchase ${l.code}` : undefined} />
        {error && <Notice tone="rose">{error}</Notice>}
        {l && chosen && (
          <>
            <Card><LotPrint lotId={chosen.lotIds[0]} formats={formatOptions(STICKER_FORMATS)} defaults={settings} /></Card>
            <SectionTitle>What will print</SectionTitle>
            <Card className="space-y-1">
              <div className="font-display text-2xl tabular-nums">{l.code}</div>
              <div className="text-charcoal-soft">{[l.supplier ?? "No supplier recorded", l.date ? `bought ${fmtDate(l.date)}` : null, l.count !== null ? `${l.count.toLocaleString()} ${l.count === 1 ? "piece" : "pieces"}` : null].filter(Boolean).join(" · ")}</div>
              <p className="pt-2 text-sm text-charcoal-soft">Plus a scannable code. Stick one on each box or bag from this purchase. Scanning it in the app opens the purchase, and on the Add screen it ties the item you are adding to this purchase. What you paid is never printed.</p>
            </Card>
          </>
        )}
      </div>
    );
  }
  return (
    <div>
      <PageHeader title="Purchase labels" back="/labels" subtitle="A label for each box or bag, so you always know which purchase it came from." />
      {list.length === 0
        ? <EmptyState title="No purchases yet" body="Once a purchase is entered, you can print labels for its boxes and bags here." action={ctx.canFin ? <LinkButton href="/purchases">Go to Purchases</LinkButton> : undefined} />
        : <div className="space-y-2">{list.map((p) => (
            <Row key={p.id} href={`/labels/purchases?lot=${p.id}`}>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">Purchase {p.lot_code}{p.supplier_name ? ` · ${p.supplier_name}` : ""}</div>
                <div className="text-sm text-charcoal-soft">{[p.purchase_date ? `bought ${fmtDate(p.purchase_date)}` : null, p.qty_purchased !== null ? `${p.qty_purchased.toLocaleString()} pieces` : null, `${p.qty_received.toLocaleString()} added so far`].filter(Boolean).join(" · ")}</div>
              </div>
            </Row>))}</div>}
    </div>
  );
}
