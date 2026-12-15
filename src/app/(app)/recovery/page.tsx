import Link from "next/link";
import { Check, ChevronRight } from "lucide-react";
import { can, requireUser } from "@/lib/auth";
import { Card, Notice, PageHeader, Progress, SectionTitle, Stat } from "@/components/ui";
import { intakeSuggestions, normalizeItemCode, recoveryProgress } from "@/server/inventory";
import { RecoveryLoop } from "./loop-client";

export const metadata = { title: "Get Organized" };

function StepRow({ n, done, title, body, href, cta }: { n: number; done: boolean; title: string; body: string; href: string; cta: string }) {
  return (
    <Link href={href} className="flex min-h-16 items-center gap-3 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4 shadow-[var(--shadow-soft)] transition hover:border-taupe active:scale-[0.99]">
      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full font-semibold ${done ? "bg-sage text-white" : "bg-blush-soft text-blush-deep"}`}>
        {done ? <Check className="h-5 w-5" aria-label="Done" /> : n}
      </span>
      <span className="min-w-0 flex-1"><span className="block font-medium">{title}</span><span className="block text-sm text-charcoal-soft">{body}</span></span>
      <span className="flex shrink-0 items-center text-sm font-medium text-sage-deep">{cta}<ChevronRight className="h-4 w-4" aria-hidden /></span>
    </Link>
  );
}

export default async function RecoveryPage({ searchParams }: { searchParams: Promise<{ label?: string }> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const canWork = can(ctx, "inventory");
  const { p, s } = await ctx.db(async (tx) => ({ p: await recoveryProgress(tx, { canFin: ctx.canFin }), s: await intakeSuggestions(tx) }));
  const label = sp.label ? normalizeItemCode(sp.label) : null;
  const started = p.inventoried > 0;

  return (
    <div className="space-y-4">
      <PageHeader title="Get Organized" back="/more"
        subtitle={started ? `${p.inventoried.toLocaleString()} ${p.inventoried === 1 ? "item is" : "items are"} accounted for so far. Every one you add makes the next thing easier to find.` : "Label it, shelve it, done. The paperwork can catch up later."} />

      <StepRow n={1} done={p.binCount > 0} title="Set up shelves and bins" href="/locations" cta={p.binCount > 0 ? "Add more" : "Start"}
        body={p.binCount > 0 ? `${p.binCount.toLocaleString()} ${p.binCount === 1 ? "place" : "places"} set up, each with its own label.` : "Name your shelves and bins and print a label for each one."} />
      <StepRow n={2} done={p.labelsUnused > 0 || started} title="Print item labels ahead of time" href="/labels" cta="Print"
        body={p.labelsUnused > 0 ? `${p.labelsUnused.toLocaleString()} printed ${p.labelsUnused === 1 ? "label is" : "labels are"} waiting to be used.` : "Print a sheet of numbered labels so you can stick and scan without stopping."} />

      <section aria-labelledby="loop-title">
        <div className="mb-2 mt-6 flex items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-blush-soft font-semibold text-blush-deep">3</span>
          <h2 id="loop-title" className="font-display text-xl">Label, describe, shelve</h2>
        </div>
        {canWork
          ? <RecoveryLoop initialLabel={label} brands={s.brands} categories={s.categories} labelsWaiting={p.labelsUnused} />
          : <Notice tone="blush" title="Your account can follow along">You can see the progress here, but adding and shelving items needs an inventory account. Ask the owner if you need access.</Notice>}
      </section>

      <SectionTitle>How it&apos;s going</SectionTitle>
      {!started ? (
        <Card><p className="text-charcoal-soft">Nothing is counted yet. The first item you label will show up here.</p></Card>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Items accounted for" value={p.inventoried.toLocaleString()} tone="sage" href="/inventory" />
            <Stat label="Labels printed, not used yet" value={p.labelsUnused.toLocaleString()} href="/labels" />
          </div>
          <Card className="space-y-4">
            <div><Progress label="On a shelf or in a bin" value={p.withShelf} max={p.onHand} /><Link href="/inventory?noshelf=1" className="mt-1 inline-block min-h-8 text-sm text-charcoal-soft underline">{Math.max(0, p.onHand - p.withShelf).toLocaleString()} still need a spot</Link></div>
            <div><Progress label="Have a photo" value={p.withPhotos} max={p.inventoried} tone="blush" /><Link href="/inventory?nophotos=1" className="mt-1 inline-block min-h-8 text-sm text-charcoal-soft underline">See the ones without</Link></div>
            <div><Progress label="Listed for sale right now" value={p.withListings} max={p.onHand} tone="amber" /></div>
            {p.verifiedCost !== null && (
              <div><Progress label="Cost backed by a receipt" value={p.verifiedCost} max={p.inventoried} /><Link href="/inventory?nocost=1" className="mt-1 inline-block min-h-8 text-sm text-charcoal-soft underline">See the ones with no cost yet</Link></div>
            )}
            {p.capacityTotal ? <div><Progress label="Shelf space used" value={p.capacityUsed ?? 0} max={p.capacityTotal} tone="amber" /><p className="mt-1 text-sm text-taupe-deep">Counts only shelves and bins that have a size set.</p></div> : null}
          </Card>
          {p.unmatchedReceipts !== null && (
            <Stat label="Receipts not matched to a purchase yet" value={p.unmatchedReceipts.toLocaleString()} href="/purchases" sub={p.unmatchedReceipts ? "No rush. Match them when you have a quiet moment." : "All caught up."} />
          )}
        </>
      )}

      <Card className="bg-ivory-deep">
        <h2 className="font-display text-lg">For later, not now</h2>
        <p className="mt-1 text-charcoal-soft">What things cost, old receipts and listings you already have up elsewhere all get matched afterward. Right now the only goal is that every item has a number and a place.</p>
      </Card>
    </div>
  );
}
