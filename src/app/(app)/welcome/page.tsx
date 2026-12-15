import Link from "next/link";
import { redirect } from "next/navigation";
import { Check } from "lucide-react";
import { can, requireUser } from "@/lib/auth";
import { Button, Card, LinkButton, Notice, PageHeader } from "@/components/ui";
import { welcomeState } from "@/server/intake";
import { STICKER_FORMATS, getBatch, getLabelSettings, labelsLeft } from "@/server/labels";
import { buildMap, holdingSpots, storageOverview } from "@/server/locations";
import { UnitForm } from "../locations/new/new-forms";
import { ReserveForm } from "../labels/blank/reserve-form";
import { TrackedPrint } from "../labels/print-panel";
import { formatOptions } from "../labels/formats";
import { welcomeChoice } from "./actions";

export const metadata = { title: "Welcome" };
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

function StepCard({ n, title, state, children }: { n: number; title: string; state: "done" | "now" | "later"; children?: React.ReactNode }) {
  return (
    <Card className={state === "now" ? "border-charcoal" : state === "done" ? "bg-sage-soft/50" : "opacity-80"} aria-current={state === "now" ? "step" : undefined}>
      <div className="flex items-center gap-3">
        <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full font-semibold ${state === "done" ? "bg-sage text-white" : state === "now" ? "bg-charcoal text-ivory" : "bg-blush-soft text-blush-deep"}`}>
          {state === "done" ? <Check className="h-5 w-5" aria-label="Done" /> : n}
        </span>
        <h2 className="font-display text-xl">{title}</h2>
      </div>
      {children && <div className="mt-3 space-y-3">{children}</div>}
    </Card>
  );
}
function Skip({ flag, children }: { flag: string; children: React.ReactNode }) {
  return <form action={welcomeChoice}><input type="hidden" name="flag" value={flag} /><Button type="submit" variant="ghost" size="sm">{children}</Button></form>;
}

/**
 * The first thing a new owner sees: organizing what she already owns, in five steps, before any receipts or numbers.
 * 1 shelves and bins, 2 bin labels, 3 a roll of numbered labels, 4 a helper, 5 the scan loop.
 * Every step can be skipped, and "not now" leaves setup for later without losing anything.
 */
export default async function WelcomePage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  if (!can(ctx, "inventory")) redirect("/");
  if (ctx.profile.role === "inventory_assistant") redirect("/recovery"); // a helper's work starts in the scan loop
  const d = await ctx.db(async (tx) => {
    const w = await welcomeState(tx);
    const overview = await storageOverview(tx);
    return {
      w, settings: await getLabelSettings(tx), left: await labelsLeft(tx), spots: await holdingSpots(tx), map: buildMap(overview.locations),
      roll: one(sp.roll) ? await getBatch(tx, one(sp.roll)) : null,
    };
  });
  const { w, settings, left, spots, map, roll } = d;
  const at = (n: number): "done" | "now" | "later" => {
    const done = [w.done.shelves, w.done.binLabels, w.done.itemLabels, w.done.helper, w.done.scanning][n - 1];
    return done ? "done" : w.step === n ? "now" : "later";
  };
  const formats = formatOptions(STICKER_FORMATS);
  const binCodes = [...map.units.flatMap((u) => [...u.rows].reverse().flatMap((r) => r.spots)), ...map.racks.flatMap((r) => (r.spots.length ? r.spots : [r.rack])), ...map.loose].map((s) => s.code);
  const areas = spots.filter((s) => s.kind === "room" || s.kind === "zone").map((s) => ({ id: s.id, label: s.name ? `${s.name} (${s.code})` : s.code }));
  const made = one(sp.made);

  return (
    <div className="space-y-4">
      <PageHeader title="Let's get you organized" subtitle="Start with what you already own. Every item gets a number and a place. Costs, receipts and listings come later, and nothing here needs them." />
      {w.step === 6 && <Notice tone="sage" title="You're set up">Everything below is done or skipped. Keep going in Get Organized. <Link href="/recovery" className="font-semibold underline underline-offset-4">Open the scan loop</Link></Notice>}
      {made && <Notice tone="sage" title={`${made} is set up`}>{Number(one(sp.n)) > 0 ? `${one(sp.n)} new ${Number(one(sp.n)) === 1 ? "spot" : "spots"} added. ` : ""}Add another unit the same way, or move on to printing the bin labels.</Notice>}

      <StepCard n={1} title="Set up your shelves and bins" state={at(1)}>
        {w.done.shelves && <p className="text-charcoal-soft">{w.locations.toLocaleString()} {w.locations === 1 ? "place is" : "places are"} set up. <Link href="/locations" className="font-medium text-sage-deep underline underline-offset-4">See the map</Link></p>}
        {(at(1) === "now" || made) && (
          <>
            <p className="text-charcoal-soft">Give each shelving unit a letter and say how many shelves and bins it has. The app names every spot, like A-03-02, and makes the labels.</p>
            <UnitForm areas={areas} taken={spots.map((s) => s.code)} next="welcome" />
            <p className="text-sm text-charcoal-soft">Garment racks, single totes and stations are added under <Link href="/locations/new" className="font-medium underline underline-offset-4">Shelves &amp; Bins</Link>. A &ldquo;holding&rdquo; bin for things you can&rsquo;t place yet is worth having.</p>
          </>
        )}
        {w.done.shelves && !made && at(1) === "done" && <LinkButton href="/locations/new" variant="secondary" size="sm">Add another unit, rack or bin</LinkButton>}
      </StepCard>

      <StepCard n={2} title="Print the bin labels" state={at(2)}>
        {at(2) === "now" && (
          binCodes.length === 0 ? <p className="text-charcoal-soft">Set up at least one shelf or bin first.</p> : (
            <>
              <p className="text-charcoal-soft">One big label for each of your {binCodes.length.toLocaleString()} spots. Stick each one where you can scan it without moving anything.</p>
              <TrackedPrint request={{ kind: "location", codes: binCodes }} formats={formats} defaults={settings} count={binCodes.length} noun="shelf and bin label" source="Welcome" />
              <div className="flex flex-wrap gap-2">
                <LinkButton href="/labels/bins" variant="ghost" size="sm">Choose only some</LinkButton>
                <Skip flag="bin_labels_done">I&rsquo;ll label the bins another way</Skip>
              </div>
            </>
          )
        )}
        {at(2) === "done" && <p className="text-charcoal-soft">Done. Reprint any of them under <Link href="/labels/bins" className="font-medium text-sage-deep underline underline-offset-4">Labels, Shelf and bin labels</Link>.</p>}
      </StepCard>

      <StepCard n={3} title="Print a roll of numbered labels" state={at(3)}>
        {roll && roll.kind === "label_roll" ? (
          <>
            <Notice tone="sage" title={`${roll.item_count.toLocaleString()} numbers set aside as roll ${roll.batch_code}`}>They are yours now. Print them once and keep the roll in number order.</Notice>
            <TrackedPrint request={{ kind: "item", params: { batch: roll.batch_code } }} formats={formats} defaults={settings} count={roll.item_count} source={`Roll ${roll.batch_code}`} />
          </>
        ) : at(3) === "now" ? (
          <>
            <p className="text-charcoal-soft">These are blank labels with a number and a barcode. You stick one on each item and scan it, so you never stop to print one label at a time.</p>
            <ReserveForm next="welcome" />
            <Skip flag="labels_skipped">Skip: I&rsquo;ll let the app make a number for each item</Skip>
          </>
        ) : at(3) === "done" ? (
          <p className="text-charcoal-soft">{left.left > 0 ? `${left.left.toLocaleString()} ${left.left === 1 ? "label" : "labels"} left on your roll.` : "No preprinted labels waiting."} <Link href="/labels/blank" className="font-medium text-sage-deep underline underline-offset-4">Rolls and reprints</Link></p>
        ) : null}
      </StepCard>

      <StepCard n={4} title="Add a helper, if you have one" state={at(4)}>
        {at(4) === "now" && (
          <>
            <p className="text-charcoal-soft">A second pair of hands roughly doubles the pace. Add them under Team with the role <strong className="font-semibold text-charcoal">Inventory assistant</strong>:</p>
            <ul className="list-disc space-y-1 pl-5 text-charcoal-soft">
              <li>They can label, describe, photograph, shelve and count.</li>
              <li>They cannot see what anything cost, purchases, sales, profit, receipts or the team. The database enforces this, not just the screens.</li>
              <li>Set an end date and their access stops by itself the day after.</li>
              <li>When they sign in, they land straight in the scan loop.</li>
            </ul>
            <div className="flex flex-wrap gap-2">
              {ctx.profile.role === "owner" ? <LinkButton href="/team">Add a helper under Team</LinkButton> : <p className="text-sm text-charcoal-soft">Only the owner can add people.</p>}
              <Skip flag="helper_skipped">It&rsquo;s just me for now</Skip>
            </div>
          </>
        )}
        {at(4) === "done" && <p className="text-charcoal-soft">{w.helpers > 0 ? `${w.helpers} inventory ${w.helpers === 1 ? "assistant is" : "assistants are"} on the team.` : "Working solo for now. You can add someone under Team any time."}</p>}
      </StepCard>

      <StepCard n={5} title="Start scanning" state={at(5)}>
        {(at(5) === "now" || at(5) === "done") && (
          <>
            <p className="text-charcoal-soft">Stick a label on an item, scan it, say roughly what it is, scan the bin. That&rsquo;s the whole loop. Don&rsquo;t sort first: label things in the order they come to hand.</p>
            <LinkButton href="/recovery" size="lg" className="w-full">{w.hasItems ? "Carry on in Get Organized" : "Scan the first item"}</LinkButton>
          </>
        )}
      </StepCard>

      {ctx.isAdmin && w.step < 6 && !w.dismissed && (
        <div className="flex justify-center"><Skip flag="dismissed">Not now. Take me to Home.</Skip></div>
      )}
      <p className="text-center text-sm text-taupe-deep">Before the big push, try all of this on a small batch first. The owner&rsquo;s guide has a 100-item trial.</p>
    </div>
  );
}
