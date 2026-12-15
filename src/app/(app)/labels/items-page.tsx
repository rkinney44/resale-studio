import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { UserError } from "@/server/core";
import { Badge, Button, Card, EmptyState, Field, Input, LinkButton, Notice, PageHeader, Row, SectionTitle, Textarea } from "@/components/ui";
import { STICKER_FORMATS, getLabelSettings, hasItemQuery, itemQueryFromParams, loadItemLabels, recentLabelGroups, type ItemLabel, type ItemParams } from "@/server/labels";
import { PrintPanel } from "./print-panel";
import { formatOptions } from "./formats";

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Shared by "Labels for new items" and "Hangtags": choose items, see what will print, open the PDF. */
export async function ItemsLabelPage({ searchParams, mode }: { searchParams: Promise<SP>; mode: "labels" | "hangtags" }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const base = mode === "hangtags" ? "/labels/hangtags" : "/labels/items";
  const p: ItemParams = { items: one(sp.items), from: one(sp.from), to: one(sp.to), lot: one(sp.lot), since: one(sp.since) };
  const chosen = hasItemQuery(p);

  const { settings, groups, labels, error } = await ctx.db(async (tx) => {
    let labels: ItemLabel[] = [], error: string | null = null;
    if (chosen) {
      try { labels = await loadItemLabels(tx, itemQueryFromParams(p)); }
      catch (e) { if (e instanceof UserError) error = e.message; else throw e; }
    }
    return { settings: await getLabelSettings(tx), groups: chosen ? null : await recentLabelGroups(tx), labels, error };
  });
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) if (v) params[k] = v;
  const title = mode === "hangtags" ? "Hangtags" : "Labels for new items";

  if (chosen) {
    return (
      <div>
        <PageHeader title={title} back={base} subtitle={error ? undefined : `${labels.length.toLocaleString()} ${labels.length === 1 ? "item" : "items"} ready to print`} />
        {error && <Notice tone="rose" title="Those couldn't be found">{error}</Notice>}
        {!error && labels.length === 0 && <EmptyState title="No items matched" body="Check the item numbers, or pick from recent items instead." action={<LinkButton href={base}>Choose again</LinkButton>} />}
        {!error && labels.length > 0 && (
          <>
            <Card>
              {mode === "hangtags"
                ? <PrintPanel path="/api/labels/items" params={params} formats={formatOptions(["hangtag"])} defaults={{ format: "hangtag", symbology: settings.symbology }} count={labels.length} noun="hangtag" lockFormat />
                : <PrintPanel path="/api/labels/items" params={params} formats={formatOptions(STICKER_FORMATS)} defaults={settings} count={labels.length} csvPath="/api/labels/csv" />}
              {mode === "hangtags" && <p className="mt-3 text-sm text-charcoal-soft">Each tag is 2 x 3.5 inches with a small circle showing where to punch the hole. Print on card stock and cut, or on tag stock of that size.</p>}
            </Card>
            <SectionTitle>What will print</SectionTitle>
            <p className="-mt-1 mb-2 text-sm text-charcoal-soft">Item number, a scannable code, name, size{mode === "labels" ? ", color and purchase number" : " and color"}. Cost is never printed.</p>
            <div className="space-y-2">
              {labels.slice(0, 8).map((l) => (
                <Row key={l.code}>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium tabular-nums">{l.code}</div>
                    <div className="truncate text-sm text-charcoal-soft">{l.blank ? "Blank numbered label with a line to write on" : [l.name ?? "No name yet", l.color].filter(Boolean).join(" · ")}</div>
                  </div>
                  {l.size && <Badge>{l.size}</Badge>}
                </Row>
              ))}
              {labels.length > 8 && <p className="px-1 text-sm text-charcoal-soft">and {(labels.length - 8).toLocaleString()} more, in item number order.</p>}
            </div>
          </>
        )}
      </div>
    );
  }

  const g = groups!;
  return (
    <div>
      <PageHeader title={title} back="/labels" subtitle="Which items?" />
      {g.week === 0 && g.purchases.length === 0 ? (
        <EmptyState title="No items yet" body="Add items first, then come back to print their labels." action={<LinkButton href="/add">Add items</LinkButton>} />
      ) : (
        <div className="space-y-2">
          {g.today > 0 && <Row href={`${base}?since=today`}><div className="flex-1"><div className="font-medium">Everything added in the last 24 hours</div><div className="text-sm text-charcoal-soft">{g.today.toLocaleString()} {g.today === 1 ? "item" : "items"}</div></div><Badge tone="sage">Quickest</Badge></Row>}
          {g.week > g.today && <Row href={`${base}?since=week`}><div className="flex-1"><div className="font-medium">Everything added in the last 7 days</div><div className="text-sm text-charcoal-soft">{g.week.toLocaleString()} items</div></div></Row>}
          {g.purchases.map((l) => (
            <Row key={l.id} href={`${base}?lot=${l.id}`}>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">Purchase {l.lot_code}{l.supplier_name ? ` · ${l.supplier_name}` : ""}</div>
                <div className="text-sm text-charcoal-soft">{l.items.toLocaleString()} {l.items === 1 ? "item" : "items"}{l.purchase_date ? ` · bought ${l.purchase_date}` : ""}</div>
              </div>
            </Row>
          ))}
        </div>
      )}

      <SectionTitle>Or choose by item number</SectionTitle>
      <Card>
        <form action={base} method="get" className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="From"><Input name="from" placeholder="ITM-000001" autoCapitalize="characters" autoCorrect="off" /></Field>
            <Field label="To"><Input name="to" placeholder="ITM-000100" autoCapitalize="characters" autoCorrect="off" /></Field>
          </div>
          <Field label="Or a list of item numbers" hint="Separate them with commas or spaces."><Textarea name="items" placeholder="ITM-000012, ITM-000019" autoCapitalize="characters" autoCorrect="off" /></Field>
          <Button type="submit" className="w-full">Show these</Button>
        </form>
      </Card>
      {mode === "labels" && <p className="mt-4 text-sm text-charcoal-soft">Need tags to tie on instead? <Link href="/labels/hangtags" className="font-medium text-sage-deep underline underline-offset-4">Print hangtags</Link>.</p>}
    </div>
  );
}
