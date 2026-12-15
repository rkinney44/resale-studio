import { requireUser, can } from "@/lib/auth";
import { fmtDate } from "@/lib/time";
import { Badge, Card, LinkButton, Notice, PageHeader, Progress, SectionTitle } from "@/components/ui";
import { STICKER_FORMATS, getBatch, getLabelSettings, labelsLeft, listRolls } from "@/server/labels";
import { TrackedPrint } from "../print-panel";
import { formatOptions } from "../formats";
import { ReserveForm } from "./reserve-form";
import { VoidForm } from "./void-form";

export const metadata = { title: "Blank numbered labels" };
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function BlankLabelsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const { settings, left, rolls, made } = await ctx.db(async (tx) => ({
    settings: await getLabelSettings(tx), left: await labelsLeft(tx), rolls: await listRolls(tx),
    made: one(sp.roll) ? await getBatch(tx, one(sp.roll)) : null,
  }));
  const formats = formatOptions(STICKER_FORMATS);
  const canReserve = can(ctx, "inventory");
  const madeRoll = made && made.kind === "label_roll" ? rolls.find((r) => r.id === made.id) ?? null : null;
  const loose = left.left - left.onRolls; // set aside before rolls were tracked

  return (
    <div>
      <PageHeader title="Blank numbered labels" back="/labels" subtitle="Print a roll of numbers ahead of time. Stick one on each item as you go, then scan it to add the item." />

      {madeRoll ? (
        <Card className="animate-rise space-y-4">
          <Notice tone="sage" title={`${madeRoll.total.toLocaleString()} numbers set aside as roll ${madeRoll.batch_code}`}>
            {madeRoll.first} to {madeRoll.last}. These numbers are yours now and won&rsquo;t be given to anything else. They were set aside once: printing in parts, or printing again, never makes new numbers.
          </Notice>
          <TrackedPrint request={{ kind: "item", params: { batch: madeRoll.batch_code } }} formats={formats} defaults={settings} count={madeRoll.total} csvParams={{ batch: madeRoll.batch_code }} source={`Roll ${madeRoll.batch_code}`} />
          <LinkButton href="/labels/blank" variant="ghost" className="w-full">Not now</LinkButton>
        </Card>
      ) : (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3">
            <Card className="text-center"><div className="font-display text-4xl tabular-nums">{left.left.toLocaleString()}</div><div className="text-sm text-charcoal-soft">labels left on your roll</div></Card>
            <Card className="text-center"><div className="font-display text-2xl tabular-nums leading-10">{left.next ?? "None"}</div><div className="text-sm text-charcoal-soft">next number to use</div></Card>
          </div>
          <Card>
            {canReserve
              ? <ReserveForm />
              : <Notice tone="amber">Your account can print labels, but setting aside new numbers is for the owner, a partner or an inventory assistant.</Notice>}
          </Card>
          <p className="mt-3 text-sm text-charcoal-soft">Each label shows the item number, a scannable code and a blank line to write on. Nothing else.</p>
        </>
      )}

      {rolls.length > 0 && !madeRoll && (
        <>
          <SectionTitle>Your rolls</SectionTitle>
          <div className="space-y-3">
            {rolls.map((r) => (
              <Card key={r.id} className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-medium">Roll {r.batch_code}{r.note ? ` · ${r.note}` : ""}</div>
                    <div className="text-sm tabular-nums text-charcoal-soft">{r.first} to {r.last} · set aside {fmtDate(r.created_at)}</div>
                  </div>
                  {r.unused === 0 ? <Badge tone="sage">Used up</Badge> : !r.printed ? <Badge tone="amber">Not printed yet</Badge> : <Badge>{r.unused.toLocaleString()} left</Badge>}
                </div>
                <Progress value={r.used} max={Math.max(1, r.total - r.voided)} label={`${r.used.toLocaleString()} used of ${(r.total - r.voided).toLocaleString()}`} />
                <p className="text-sm text-charcoal-soft">
                  {r.unused > 0 ? <>Next unused: <span className="font-medium tabular-nums text-charcoal">{r.next_unused}</span>. </> : null}
                  {r.voided > 0 ? `${r.voided.toLocaleString()} thrown away. ` : ""}
                </p>
                {r.unused > 0 && (
                  <div className="flex flex-wrap gap-2">
                    <LinkButton href={`/labels/items?batch=${r.batch_code}&unused=1${r.printed ? "" : "&unprinted=1"}`} variant={r.printed ? "secondary" : "primary"} size="sm">
                      {r.printed ? `Print the ${r.unused.toLocaleString()} unused again` : `Print this roll (${r.unused.toLocaleString()})`}
                    </LinkButton>
                  </div>
                )}
              </Card>
            ))}
          </div>
        </>
      )}

      {loose > 0 && !madeRoll && (
        <div className="mt-4"><Notice tone="amber" title={`${loose.toLocaleString()} older numbers aren't part of a roll`}>
          They were set aside before rolls were tracked and still work. Print them from &ldquo;Labels for new items&rdquo; using From and To.
        </Notice></div>
      )}

      {left.left > 0 && canReserve && !madeRoll && (
        <>
          <SectionTitle>A label got damaged or lost?</SectionTitle>
          <Card><VoidForm /></Card>
        </>
      )}
    </div>
  );
}
