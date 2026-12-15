import { requireUser, can } from "@/lib/auth";
import { classifyScan } from "@/lib/codes";
import { Card, LinkButton, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { STICKER_FORMATS, getLabelSettings, reservedUnused } from "@/server/labels";
import { PrintPanel } from "../print-panel";
import { formatOptions } from "../formats";
import { ReserveForm } from "./reserve-form";

export const metadata = { title: "Blank numbered labels" };
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function BlankLabelsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const { settings, unused } = await ctx.db(async (tx) => ({ settings: await getLabelSettings(tx), unused: await reservedUnused(tx) }));
  const from = classifyScan(one(sp.from)), to = classifyScan(one(sp.to));
  const justMade = from.kind === "item" && to.kind === "item";
  const made = Number(one(sp.made)) || null;
  const formats = formatOptions(STICKER_FORMATS);

  return (
    <div>
      <PageHeader title="Blank numbered labels" back="/labels" subtitle="Print numbers ahead of time. Stick one on each item as you go, then scan it to add the item." />
      {justMade ? (
        <Card className="space-y-4 animate-rise">
          <Notice tone="sage" title={made ? `${made.toLocaleString()} numbers set aside` : "Numbers set aside"}>
            {from.value} to {to.value}. These numbers are yours now and won&rsquo;t be given to anything else.
          </Notice>
          <PrintPanel path="/api/labels/items" params={{ from: from.value, to: to.value }} formats={formats} defaults={settings} count={made ?? undefined} csvPath="/api/labels/csv" />
          <LinkButton href="/labels/blank" variant="ghost" className="w-full">Done</LinkButton>
        </Card>
      ) : (
        <>
          <Card>
            {can(ctx, "inventory")
              ? <ReserveForm />
              : <Notice tone="amber">Your account can print labels, but setting aside new numbers is for the owner, a partner or an inventory assistant.</Notice>}
          </Card>
          <p className="mt-3 text-sm text-charcoal-soft">Each label shows the item number, a scannable code and a blank line to write on. Nothing else.</p>
          {unused.count > 0 && unused.first && unused.last && (
            <>
              <SectionTitle>Numbers not used yet</SectionTitle>
              <Card className="space-y-4">
                <p>{unused.count.toLocaleString()} numbered {unused.count === 1 ? "label is" : "labels are"} waiting, between {unused.first} and {unused.last}. If the roll got lost or damaged, print them again.</p>
                {unused.count <= 1000
                  ? <PrintPanel path="/api/labels/items" params={{ from: unused.first, to: unused.last }} formats={formats} defaults={settings} noun="unused label" />
                  : <Notice tone="amber">That&rsquo;s more than 1,000. Print them in smaller groups from &ldquo;Labels for new items&rdquo; using From and To.</Notice>}
                <p className="text-sm text-charcoal-soft">If numbers in between are already in use, their labels print too, with their item details.</p>
              </Card>
            </>
          )}
        </>
      )}
    </div>
  );
}
