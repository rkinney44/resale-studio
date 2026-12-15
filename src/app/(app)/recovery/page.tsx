import Link from "next/link";
import { Check, ChevronRight } from "lucide-react";
import { can, requireUser } from "@/lib/auth";
import { Card, LinkButton, Notice, PageHeader, Progress, SectionTitle, Stat } from "@/components/ui";
import { intakeSuggestions, normalizeItemCode, recoveryProgress, searchProducts } from "@/server/inventory";
import { backlog, missingCounts, welcomeState } from "@/server/intake";
import { labelsLeft } from "@/server/labels";
import { storageOverview } from "@/server/locations";
import { FloorFlow } from "../add/floor-flow";
import { EstimateForm } from "./estimate-form";
import { Trend } from "./trend";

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

/**
 * Get Organized. For the owner it is the start of everything: the setup steps, the scan loop and how the backlog is
 * shrinking. A helper (inventory assistant) lands straight in the scan loop and sees only what the job needs:
 * no setup, no receipts, no costs, nothing about money. None of this page reads a financial table for them.
 */
export default async function RecoveryPage({ searchParams }: { searchParams: Promise<{ label?: string }> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const canWork = can(ctx, "inventory");
  const helper = ctx.profile.role === "inventory_assistant";
  const d = await ctx.db(async (tx) => ({
    p: await recoveryProgress(tx, { canFin: ctx.canFin }), s: await intakeSuggestions(tx), recent: await searchProducts(tx, "", 5),
    left: await labelsLeft(tx), b: await backlog(tx, 14), missing: await missingCounts(tx),
    w: helper ? null : await welcomeState(tx), space: helper ? null : (await storageOverview(tx)).totals,
  }));
  const { p, s, b, left, missing, w, space } = d;
  const label = sp.label ? normalizeItemCode(sp.label) : null;
  const started = p.inventoried > 0;
  const toFix = missing.bin + missing.photos + missing.product + missing.size;
  const loop = canWork
    ? <FloorFlow mode="recovery" initialLabel={label} recent={d.recent} brands={s.brands} categories={s.categories} labelsWaiting={left.left} canPhoto={can(ctx, "photo")} />
    : <Notice tone="blush" title="Your account can follow along">You can see the progress here, but adding and shelving items needs an inventory account. Ask the owner if you need access.</Notice>;

  if (helper) {
    return (
      <div className="space-y-4">
        <PageHeader title="Get Organized" subtitle={`${b.today.toLocaleString()} done today · ${left.left.toLocaleString()} ${left.left === 1 ? "label" : "labels"} left on the roll`} />
        {loop}
        <div className="grid grid-cols-2 gap-3">
          <LinkButton href="/scan?mode=shelve" variant="secondary">Put things away</LinkButton>
          <LinkButton href="/add?mode=batch" variant="secondary">Many of the same</LinkButton>
          {toFix > 0 && <LinkButton href="/add/fix" variant="secondary" className="col-span-2">Fill in what&rsquo;s missing ({toFix.toLocaleString()})</LinkButton>}
          {left.left < 20 && <LinkButton href="/labels/blank" variant="secondary" className="col-span-2">{left.left === 0 ? "Print a roll of labels" : "The roll is running low: print more"}</LinkButton>}
        </div>
        <Card className="bg-ivory-deep">
          <h2 className="font-display text-lg">The whole job</h2>
          <p className="mt-1 text-charcoal-soft">Label it, scan it, say roughly what it is, scan the bin. Skip anything you&rsquo;re not sure about. If something looks wrong, tap Undo or tell the owner.</p>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Get Organized" back="/more"
        subtitle={started ? `${p.inventoried.toLocaleString()} ${p.inventoried === 1 ? "item is" : "items are"} accounted for so far. Every one you add makes the next thing easier to find.` : "Label it, shelve it, done. The paperwork can catch up later."} />

      {w && w.step < 5 && (
        <Notice tone="sage" title={w.step === 1 ? "Start here" : `Setup: step ${w.step} of 5`}>
          {w.step === 1 ? "A few minutes of setup first: shelves, bin labels and a roll of numbered labels. " : "You're partway through getting set up. "}
          <Link href="/welcome" className="font-semibold underline underline-offset-4">{w.step === 1 ? "Get set up" : "Carry on"}</Link>
        </Notice>
      )}
      <StepRow n={1} done={p.binCount > 0} title="Set up shelves and bins" href={p.binCount > 0 ? "/locations" : "/welcome"} cta={p.binCount > 0 ? "Add more" : "Start"}
        body={p.binCount > 0 ? `${p.binCount.toLocaleString()} ${p.binCount === 1 ? "place" : "places"} set up, each with its own label.` : "Name your shelves and bins and print a label for each one."} />
      <StepRow n={2} done={left.left > 0 || started} title="Print a roll of numbered labels" href="/labels/blank" cta="Print"
        body={left.left > 0 ? `${left.left.toLocaleString()} ${left.left === 1 ? "label" : "labels"} left on your roll${left.next ? `. Next is ${left.next}.` : "."}` : "Print numbers ahead of time so you can stick and scan without stopping."} />

      <section aria-labelledby="loop-title">
        <div className="mb-2 mt-6 flex items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-blush-soft font-semibold text-blush-deep">3</span>
          <h2 id="loop-title" className="font-display text-xl">Label, describe, shelve</h2>
        </div>
        {loop}
      </section>

      <SectionTitle>Is the backlog getting smaller?</SectionTitle>
      {!started ? (
        <Card><p className="text-charcoal-soft">Nothing is counted yet. The first item you label will show up here.</p></Card>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Items accounted for" value={p.inventoried.toLocaleString()} tone="sage" href="/inventory" sub={`${b.today.toLocaleString()} today · ${b.thisWeek.toLocaleString()} in the last 7 days`} />
            {b.left !== null
              ? <Stat label="About this many left" value={b.left.toLocaleString()} sub={`from your estimate of ${b.estimate!.toLocaleString()}`} />
              : <Stat label="Labels left on your roll" value={left.left.toLocaleString()} href="/labels/blank" />}
          </div>
          <Card className="space-y-3">
            <h3 className="font-medium">Items inventoried each day</h3>
            <Trend days={b.days} />
            {b.estimate !== null && <Progress label="Of your estimated total" value={Math.min(p.inventoried, b.estimate)} max={b.estimate} />}
          </Card>
          <Card className="space-y-4">
            <div><Progress label="On a shelf or in a bin" value={p.withShelf} max={p.onHand} /><Link href="/add/fix?kind=bin" className="mt-1 inline-block min-h-8 text-sm text-charcoal-soft underline">{Math.max(0, p.onHand - p.withShelf).toLocaleString()} still need a spot</Link></div>
            <div><Progress label="Have a photo" value={p.withPhotos} max={p.inventoried} tone="blush" /><Link href="/add/fix?kind=photos" className="mt-1 inline-block min-h-8 text-sm text-charcoal-soft underline">Add photos one at a time</Link></div>
            <div><Progress label="Listed for sale right now" value={p.withListings} max={p.onHand} tone="amber" /></div>
            {p.verifiedCost !== null && (
              <div><Progress label="Cost backed by a receipt" value={p.verifiedCost} max={p.inventoried} /><Link href="/inventory?nocost=1" className="mt-1 inline-block min-h-8 text-sm text-charcoal-soft underline">See the ones with no cost yet</Link></div>
            )}
            {space && space.capacity > 0 ? <div><Progress label="Shelf space used" value={space.occupied} max={space.capacity} tone="amber" /><p className="mt-1 text-sm text-taupe-deep">Room for about {space.available.toLocaleString()} more. Counts only shelves and bins that have a size set, each one once.</p></div> : null}
          </Card>
          {toFix > 0 && <Stat label="Details still to fill in" value={toFix.toLocaleString()} href="/add/fix" sub={`${missing.bin.toLocaleString()} no shelf · ${missing.photos.toLocaleString()} no photo · ${missing.product.toLocaleString()} no product · ${missing.size.toLocaleString()} no size. One at a time, whenever suits.`} />}
          {p.unmatchedReceipts !== null && (
            <Stat label="Receipts not matched to a purchase yet" value={p.unmatchedReceipts.toLocaleString()} href="/purchases" sub={p.unmatchedReceipts ? "No rush. Match them when you have a quiet moment." : "All caught up."} />
          )}
        </>
      )}
      {ctx.isAdmin && <Card><EstimateForm current={b.estimate} /></Card>}

      {ctx.isAdmin && (
        <Card className="space-y-2">
          <h2 className="font-display text-lg">Bring in a helper</h2>
          <p className="text-charcoal-soft">An inventory assistant signs in and lands right here in the scan loop. They can label, describe, photograph and shelve. They never see costs, purchases, sales or profit.</p>
          <LinkButton href="/team" variant="secondary">Add a helper under Team</LinkButton>
        </Card>
      )}
      <Card className="bg-ivory-deep">
        <h2 className="font-display text-lg">For later, not now</h2>
        <p className="mt-1 text-charcoal-soft">What things cost, old receipts and listings you already have up elsewhere all get matched afterward. Right now the only goal is that every item has a number and a place.</p>
      </Card>
    </div>
  );
}
