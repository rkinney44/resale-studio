import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { Card, CardTitle, LinkButton, PageHeader } from "@/components/ui";
import { getSession, summarize } from "@/server/tasks";

export const metadata = { title: "Session summary" };

export default async function SessionSummaryPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  let session;
  try { session = await ctx.db((tx) => getSession(tx, id, ctx.userId)); } catch { notFound(); }
  const sum = summarize(session);
  const shrunk = sum.backlog.filter((b) => b.after < b.before);
  const headline = sum.done.length === 0 ? "Showing up counts" : sum.done.length === 1 ? "One thing off your plate" : `${sum.done.length} things off your plate`;

  return (
    <div>
      <PageHeader title={headline} back="/work"
        subtitle={`${new Date(session.started_at).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "America/Chicago" })} · ${sum.minutesWorked} minutes${session.ended_at ? "" : " so far"}`} />

      <Card className="animate-rise">
        <CardTitle>What got done</CardTitle>
        {sum.done.length === 0 ? <p className="mt-2 text-charcoal-soft">Nothing was marked done this time, and that&apos;s fine. The list will be here when you&apos;re ready.</p> : (
          <ul className="mt-2 space-y-1.5">
            {sum.done.map((e) => <li key={e.key} className="flex gap-2"><span aria-hidden className="text-sage-deep">✓</span><span className="min-w-0 flex-1">{e.title}{e.auto && <span className="text-sm text-taupe-deep"> · noticed automatically</span>}</span></li>)}
          </ul>
        )}
        {sum.skipped.length + sum.left.length > 0 && <p className="mt-3 text-sm text-charcoal-soft">{sum.skipped.length + sum.left.length} saved for another day. Nothing is lost.</p>}
      </Card>

      {sum.backlog.length > 0 && (
        <Card className="mt-3">
          <CardTitle>What&apos;s waiting now</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">Counted when the session started and again when it ended.{shrunk.length ? "" : " New things can arrive while you work, so these don't always go down."}</p>
          <ul className="mt-3 divide-y divide-taupe-soft/70">
            {sum.backlog.map((b) => (
              <li key={b.category} className="flex items-baseline justify-between gap-3 py-2">
                <span>{b.label}</span>
                <span className="tabular-nums text-charcoal-soft">{b.before.toLocaleString()} → <span className="font-medium text-charcoal">{b.after.toLocaleString()}</span>{b.after < b.before ? <span className="text-sage-deep"> ({(b.before - b.after).toLocaleString()} fewer)</span> : null}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="mt-5 flex flex-wrap gap-3">
        <LinkButton href="/" size="lg">Back to Home</LinkButton>
        <LinkButton href="/work" variant="secondary" size="lg">Another session</LinkButton>
      </div>
    </div>
  );
}
