import Link from "next/link";
import { can, requireUser } from "@/lib/auth";
import { fmtDate } from "@/lib/time";
import { UserError } from "@/server/core";
import { Badge, Button, Card, EmptyState, Field, Input, LinkButton, Notice, PageHeader, Row, SectionTitle, Textarea } from "@/components/ui";
import {
  ITEM_PARAM_KEYS, STICKER_FORMATS, getBatch, getLabelSettings, hasItemQuery, itemQueryFromParams, loadItemLabels, printedSplit, recentLabelGroups,
  unprintableCount, type ItemLabel, type ItemParams,
} from "@/server/labels";
import { TrackedPrint } from "./print-panel";
import { MarkLabeled } from "./mark-labeled";
import { formatOptions } from "./formats";

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** Shared by "Labels for new items" and "Hangtags": choose items, see what will print, get the print run ready. */
export async function ItemsLabelPage({ searchParams, mode }: { searchParams: Promise<SP>; mode: "labels" | "hangtags" }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const base = mode === "hangtags" ? "/labels/hangtags" : "/labels/items";
  const p: ItemParams = {};
  for (const k of ITEM_PARAM_KEYS) p[k] = one(sp[k]);
  const chosen = hasItemQuery(p);
  const onlyUnprinted = p.unprinted === "1";

  const { settings, groups, labels, split, batch, error } = await ctx.db(async (tx) => {
    let labels: ItemLabel[] = [], error: string | null = null, split: { total: number; printed: number; unprinted: number } | null = null;
    let batch: Awaited<ReturnType<typeof getBatch>> = null;
    if (chosen) {
      try {
        const q = itemQueryFromParams(p);
        labels = await loadItemLabels(tx, q);
        split = await printedSplit(tx, { ...q, unprintedOnly: false });
        if (p.batch) batch = await getBatch(tx, p.batch);
      } catch (e) { if (e instanceof UserError) error = e.message; else throw e; }
    }
    return { settings: await getLabelSettings(tx), groups: chosen ? null : await recentLabelGroups(tx), labels, split, batch, error };
  });
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) if (v) params[k] = v;
  const withParam = (k: string, v: string | null) => { const q = new URLSearchParams(params); if (v === null) q.delete(k); else q.set(k, v); return `${base}?${q}`; };
  const title = mode === "hangtags" ? "Hangtags" : "Labels for new items";
  const marks = labels.reduce((n, l) => n + (l.name ? unprintableCount(l.name) : 0), 0);

  if (chosen) {
    const what = batch ? (batch.kind === "label_roll" ? `Roll ${batch.batch_code}` : `Batch ${batch.batch_code}${batch.product_name ? ` · ${batch.product_name}` : ""}`) : null;
    return (
      <div>
        <PageHeader title={title} back={base} subtitle={error ? undefined : `${what ? `${what} · ` : ""}${labels.length.toLocaleString()} ${labels.length === 1 ? "label" : "labels"} ready${onlyUnprinted ? ", not printed yet" : ""}`} />
        {error && <Notice tone="rose" title="Those couldn't be found">{error}</Notice>}
        {!error && split && split.total > 0 && split.printed > 0 && (
          <div className="mb-4">
            <Notice tone={onlyUnprinted ? "sage" : "amber"} title={onlyUnprinted ? `Leaving out ${split.printed.toLocaleString()} already printed` : `${split.printed.toLocaleString()} of these ${split.total.toLocaleString()} already have a printed label`}>
              {onlyUnprinted
                ? <Link className="font-medium underline underline-offset-4" href={withParam("unprinted", null)}>Include the ones already printed</Link>
                : split.unprinted > 0 ? <Link className="font-medium underline underline-offset-4" href={withParam("unprinted", "1")}>Print only the {split.unprinted.toLocaleString()} not printed yet</Link>
                : "Printing them again is fine. It will be kept as a reprint."}
            </Notice>
          </div>
        )}
        {!error && labels.length === 0 && (
          <EmptyState title={onlyUnprinted && split?.total ? "Everything here is already printed" : "No items matched"}
            body={onlyUnprinted && split?.total ? "Nothing in this group is waiting for a label." : "Check the item numbers, or pick from recent items instead."}
            action={<LinkButton href={onlyUnprinted && split?.total ? withParam("unprinted", null) : base}>{onlyUnprinted && split?.total ? "Show them anyway" : "Choose again"}</LinkButton>} />
        )}
        {!error && labels.length > 0 && (
          <>
            <Card>
              {mode === "hangtags"
                ? <TrackedPrint request={{ kind: "hangtag", params }} formats={formatOptions(["hangtag"])} defaults={{ format: "hangtag", symbology: settings.symbology }} count={labels.length} noun="hangtag" lockFormat />
                : <TrackedPrint request={{ kind: "item", params }} formats={formatOptions(STICKER_FORMATS)} defaults={settings} count={labels.length} csvParams={params} />}
              {mode === "hangtags" && <p className="mt-3 text-sm text-charcoal-soft">Each tag is 2 x 3.5 inches with a small circle showing where to punch the hole. Print on card stock and cut, or on tag stock of that size.</p>}
            </Card>
            {marks > 0 && (
              <div className="mt-4"><Notice tone="amber" title="Some names have characters the label can't print">
                {marks.toLocaleString()} {marks === 1 ? "character prints" : "characters print"} as a question mark (emoji and non-Western letters). Accents are kept or simplified. Item numbers and barcodes are not affected.
              </Notice></div>
            )}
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
            {onlyUnprinted && can(ctx, "inventory") && (
              <div className="mt-6"><MarkLabeled params={params} count={labels.length} /></div>
            )}
          </>
        )}
      </div>
    );
  }

  const g = groups!;
  return (
    <div>
      <PageHeader title={title} back="/labels" subtitle="Which items?" />
      {g.week === 0 && g.purchases.length === 0 && g.unprinted === 0 ? (
        <EmptyState title="No items yet" body="Add items first, then come back to print their labels." action={<LinkButton href="/add">Add items</LinkButton>} />
      ) : (
        <div className="space-y-2">
          {g.unprinted > 0 && <Row href={`${base}?unprinted=1`}><div className="flex-1"><div className="font-medium">Only labels not printed yet</div><div className="text-sm text-charcoal-soft">{g.unprinted.toLocaleString()} {g.unprinted === 1 ? "item on hand has" : "items on hand have"} no printed label</div></div><Badge tone="sage">Quickest</Badge></Row>}
          {g.batches.map((b) => (
            <Row key={b.id} href={`${base}?batch=${b.batch_code}${b.unprinted > 0 && b.unprinted < b.item_count ? "&unprinted=1" : ""}`}>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">Batch {b.batch_code}{b.product_name ? ` · ${b.product_name}` : ""}</div>
                <div className="text-sm text-charcoal-soft">{b.item_count.toLocaleString()} {b.item_count === 1 ? "item" : "items"} · added {fmtDate(b.created_at)}</div>
              </div>
              {b.unprinted === 0 ? <Badge tone="sage">Printed</Badge> : <Badge tone="amber">{b.unprinted === b.item_count ? "Not printed" : `${b.unprinted.toLocaleString()} left`}</Badge>}
            </Row>
          ))}
          {g.today > 0 && <Row href={`${base}?since=today`}><div className="flex-1"><div className="font-medium">Everything added today</div><div className="text-sm text-charcoal-soft">{g.today.toLocaleString()} {g.today === 1 ? "item" : "items"}</div></div></Row>}
          {g.week > g.today && <Row href={`${base}?since=week`}><div className="flex-1"><div className="font-medium">Everything added in the last 7 days</div><div className="text-sm text-charcoal-soft">{g.week.toLocaleString()} items</div></div></Row>}
          {g.purchases.map((l) => (
            <Row key={l.id} href={`${base}?lot=${l.id}${l.unprinted > 0 && l.unprinted < l.items ? "&unprinted=1" : ""}`}>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">Purchase {l.lot_code}{l.supplier_name ? ` · ${l.supplier_name}` : ""}</div>
                <div className="text-sm text-charcoal-soft">{l.items.toLocaleString()} {l.items === 1 ? "item" : "items"}{l.purchase_date ? ` · bought ${fmtDate(l.purchase_date)}` : ""}</div>
              </div>
              {l.unprinted === 0 ? <Badge tone="sage">Printed</Badge> : <Badge tone="amber">{l.unprinted === l.items ? "Not printed" : `${l.unprinted.toLocaleString()} left`}</Badge>}
            </Row>
          ))}
        </div>
      )}

      <SectionTitle>By shelf</SectionTitle>
      <Card>
        <form action={base} method="get" className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="From shelf or bin"><Input name="shelf_from" placeholder="A-01" autoCapitalize="characters" autoCorrect="off" /></Field>
            <Field label="Through"><Input name="shelf_to" placeholder="A-03" autoCapitalize="characters" autoCorrect="off" /></Field>
          </div>
          <label className="flex min-h-11 items-center gap-3 text-[15px]"><input type="checkbox" name="unprinted" value="1" defaultChecked className="h-5 w-5 accent-[var(--color-sage-deep)]" /> Only labels not printed yet</label>
          <Button type="submit" variant="secondary" className="w-full">Show what&rsquo;s on these shelves</Button>
        </form>
      </Card>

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
