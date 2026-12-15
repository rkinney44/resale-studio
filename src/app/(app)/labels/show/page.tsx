import { requireUser } from "@/lib/auth";
import { UserError } from "@/server/core";
import { Badge, Card, EmptyState, LinkButton, Notice, PageHeader, Row, SectionTitle } from "@/components/ui";
import { STICKER_FORMATS, getLabelSettings, loadShowLabels, showsForLabels, type ShowLabel } from "@/server/labels";
import { PrintPanel } from "../print-panel";
import { formatOptions } from "../formats";

export const metadata = { title: "Show labels" };
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function ShowLabelsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const showId = one(sp.show);
  const { settings, shows, s, error } = await ctx.db(async (tx) => {
    let s: { title: string; labels: ShowLabel[] } | null = null, error: string | null = null;
    if (showId) { try { s = await loadShowLabels(tx, showId); } catch (e) { if (e instanceof UserError) error = e.message; else throw e; } }
    return { settings: await getLabelSettings(tx), shows: showId ? [] : await showsForLabels(tx), s, error };
  });

  if (showId) {
    return (
      <div>
        <PageHeader title="Show labels" back="/labels/show" subtitle={s ? s.title : undefined} />
        {error && <Notice tone="rose">{error}</Notice>}
        {s && s.labels.length === 0 && <EmptyState title="This show has no items yet" body="Add items to the show's lineup, then print their numbers." action={<LinkButton href="/live">Go to Live Shows</LinkButton>} />}
        {s && s.labels.length > 0 && (
          <>
            <Card><PrintPanel path="/api/labels/show" params={{ show: showId }} formats={formatOptions(STICKER_FORMATS)} defaults={settings} count={s.labels.length} noun="show label" /></Card>
            <SectionTitle>What will print</SectionTitle>
            <p className="-mt-1 mb-2 text-sm text-charcoal-soft">A big number for the camera, plus the item&rsquo;s own code so it still scans.</p>
            <div className="space-y-2">
              {s.labels.slice(0, 10).map((l) => (
                <Row key={l.code}><span className="w-12 shrink-0 text-center font-display text-2xl tabular-nums">{l.number}</span>
                  <div className="min-w-0 flex-1"><div className="truncate font-medium">{l.name ?? "No name yet"}</div><div className="text-sm tabular-nums text-charcoal-soft">{l.code}</div></div></Row>
              ))}
              {s.labels.length > 10 && <p className="px-1 text-sm text-charcoal-soft">and {s.labels.length - 10} more.</p>}
            </div>
          </>
        )}
      </div>
    );
  }
  return (
    <div>
      <PageHeader title="Show labels" back="/labels" subtitle="Which show?" />
      {shows.length === 0
        ? <EmptyState title="No upcoming shows" body="Plan a show and add items to it. Then print big numbers for them here." action={<LinkButton href="/live">Plan a show</LinkButton>} />
        : <div className="space-y-2">{shows.map((x) => (
            <Row key={x.id} href={`/labels/show?show=${x.id}`}>
              <div className="min-w-0 flex-1"><div className="truncate font-medium">{x.title}</div>
                <div className="text-sm text-charcoal-soft">{x.items} {x.items === 1 ? "item" : "items"}{x.scheduled_at ? ` · ${x.scheduled_at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : ""}</div></div>
              <Badge tone={x.status === "live" ? "rose" : x.status === "ready" ? "sage" : "neutral"}>{x.status === "planning" ? "Planning" : x.status === "ready" ? "Ready" : "Live now"}</Badge>
            </Row>))}</div>}
    </div>
  );
}
