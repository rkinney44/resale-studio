import Link from "next/link";
import { redirect } from "next/navigation";
import { ChevronRight, Layers, MapPin, Package, Radio, RotateCcw, Shirt, Tag, Ticket } from "lucide-react";
import { requireUser } from "@/lib/auth";
import { Card, CardTitle, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { ITEM_FORMATS, ITEM_PARAM_KEYS, getLabelSettings, labelsLeft, recentLabelGroups } from "@/server/labels";
import { PrintPanel } from "./print-panel";
import { DefaultLabelForm } from "./default-form";
import { formatOptions } from "./formats";

export const metadata = { title: "Labels" };

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function LabelsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  // other screens link here with the items or show already chosen
  if (one(sp.show)) redirect(`/labels/show?show=${encodeURIComponent(one(sp.show))}`);
  // old links (?items=, ?from=&to=, ?lot=) and new ones (?batch=, ?unprinted=1, shelves) all land on the same chooser
  if (ITEM_PARAM_KEYS.some((k) => k !== "since" && k !== "unused" && one(sp[k]))) {
    const q = new URLSearchParams();
    for (const k of ITEM_PARAM_KEYS) if (one(sp[k])) q.set(k, one(sp[k]));
    redirect(`/labels/items?${q}`);
  }
  const ctx = await requireUser();
  const { settings, left, groups } = await ctx.db(async (tx) => ({ settings: await getLabelSettings(tx), left: await labelsLeft(tx), groups: await recentLabelGroups(tx) }));

  const choices = [
    { href: groups.unprinted ? "/labels/items?unprinted=1" : "/labels/items", icon: Tag, title: "Labels for new items", blurb: groups.unprinted ? `${groups.unprinted.toLocaleString()} ${groups.unprinted === 1 ? "item has" : "items have"} no printed label yet` : "Every item on hand has a printed label" },
    { href: "/labels/blank", icon: Layers, title: "A roll of blank numbered labels", blurb: left.left ? `${left.left.toLocaleString()} ${left.left === 1 ? "label" : "labels"} left on your roll${left.next ? `, next is ${left.next}` : ""}` : "Print numbers ahead of time, stick them on as you go" },
    { href: "/labels/bins", icon: MapPin, title: "Shelf and bin labels", blurb: "Big labels for your shelves, bins and racks" },
    { href: "/labels/purchases", icon: Package, title: "Purchase labels", blurb: "For the boxes and bags a purchase came in" },
    { href: "/labels/hangtags", icon: Shirt, title: "Hangtags", blurb: "Tags to tie onto clothing" },
    { href: "/labels/reprint", icon: RotateCcw, title: "Reprint a label", blurb: "Scan or type one that got damaged or lost" },
    { href: "/labels/show", icon: Radio, title: "Show labels", blurb: "Big numbers for a live show" },
  ];
  return (
    <div>
      <PageHeader title="Labels" subtitle="What would you like to print?" />
      <div className="grid gap-3 sm:grid-cols-2">
        {choices.map((c) => (
          <Link key={c.href} href={c.href} className="flex min-h-[72px] items-center gap-3 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4 shadow-[var(--shadow-soft)] transition hover:border-taupe active:scale-[0.99]">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-blush-soft text-blush-deep"><c.icon className="h-5 w-5" aria-hidden /></span>
            <span className="min-w-0 flex-1"><span className="block font-medium">{c.title}</span><span className="block text-sm text-charcoal-soft">{c.blurb}</span></span>
            <ChevronRight className="h-5 w-5 shrink-0 text-taupe" aria-hidden />
          </Link>
        ))}
      </div>

      <SectionTitle>How printing works</SectionTitle>
      <Card className="space-y-3">
        <ol className="list-decimal space-y-1.5 pl-5 text-charcoal">
          <li>Pick what to print and tap &ldquo;Get them ready&rdquo;. The labels open as a PDF (large runs come in parts of 500).</li>
          <li>Print the PDF from your device&rsquo;s own print screen. On iPhone or iPad: Share, then Print. That needs a wireless printer that supports AirPrint.</li>
          <li>Choose the paper size that matches your labels, at 100% size.</li>
          <li>Tap &ldquo;They printed fine&rdquo;. Only then are they marked as printed.</li>
        </ol>
        <Notice tone="amber" title="Good to know">
          This app does not send labels straight to a Brother or Rollo printer. Printing the PDF, or loading the CSV into the printer&rsquo;s own label software, is the supported way.
          It has not been tried with your printer yet, so print one test label first.
        </Notice>
        <Link href="/labels/help" className="inline-flex min-h-11 items-center font-medium text-sage-deep underline underline-offset-4">Paper size settings for each printer</Link>
      </Card>

      <SectionTitle>Print one test label</SectionTitle>
      <Card className="space-y-3">
        <p className="text-charcoal-soft">It prints a thin outline right at the label&rsquo;s edge. If the outline is whole and the code scans, your paper size is right.</p>
        <PrintPanel path="/api/labels/test" params={{}} formats={formatOptions(ITEM_FORMATS)} defaults={settings} count={1} noun="test label" />
        <p className="flex items-center gap-2 text-sm text-charcoal-soft"><Ticket className="h-4 w-4" aria-hidden /> The test code reads &ldquo;TEST-LABEL&rdquo;. Scanning it in the app will say it isn&rsquo;t an item, which is expected.</p>
      </Card>

      <SectionTitle>My usual label</SectionTitle>
      <Card>
        <CardTitle className="sr-only">Default label</CardTitle>
        <DefaultLabelForm formats={formatOptions(ITEM_FORMATS.filter((f) => f !== "hangtag"))} current={settings} canEdit={ctx.isAdmin} />
      </Card>
    </div>
  );
}
