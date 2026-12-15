import { requireAdmin } from "@/lib/auth";
import { Badge, Card, CardTitle, EmptyState, LinkButton, PageHeader, Row, SectionTitle } from "@/components/ui";
import { listShows } from "@/server/live";
import { STATUS, fmtWhen } from "./shared";
import { NewShowForm } from "./new-show";

export const metadata = { title: "Live Shows" };

export default async function LivePage() {
  const ctx = await requireAdmin();
  const { shows, channelName } = await ctx.db(async (tx) => ({ shows: await listShows(tx), channelName: ((await tx`select name from channels where key = 'whatnot'`)[0]?.name as string) ?? "Whatnot" }));
  const open = shows.filter((s) => s.status !== "reconciled"), done = shows.filter((s) => s.status === "reconciled");
  return (
    <div>
      <PageHeader title="Live Shows" subtitle="Plan the lineup, run the show, wrap it up" back="/more" action={<LinkButton href="/whatnot" variant="secondary" size="sm">Whatnot files</LinkButton>} />
      {open.length === 0 ? (
        <EmptyState title="No shows planned" body="Create your first show below, then add the pieces you want to sell." />
      ) : (
        <div className="space-y-2">
          {open.map((s) => (
            <Row key={s.id} href={s.status === "live" ? `/live/${s.id}/run` : `/live/${s.id}`}>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{s.title}</div>
                <div className="text-sm text-charcoal-soft">{fmtWhen(s.scheduled_at)} · {s.item_count} {s.item_count === 1 ? "item" : "items"}{s.sold_count ? ` · ${s.sold_count} sold` : ""}</div>
              </div>
              <Badge tone={STATUS[s.status].tone}>{STATUS[s.status].label}</Badge>
            </Row>
          ))}
        </div>
      )}

      <SectionTitle>New show</SectionTitle>
      <Card><CardTitle className="sr-only">New show</CardTitle><NewShowForm channelName={channelName} /></Card>

      {done.length > 0 && (
        <>
          <SectionTitle>Finished shows</SectionTitle>
          <div className="space-y-2">
            {done.map((s) => (
              <Row key={s.id} href={`/live/${s.id}`}>
                <div className="min-w-0 flex-1"><div className="truncate font-medium">{s.title}</div><div className="text-sm text-charcoal-soft">{fmtWhen(s.ended_at ?? s.scheduled_at)} · {s.sold_count} of {s.item_count} sold</div></div>
              </Row>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
