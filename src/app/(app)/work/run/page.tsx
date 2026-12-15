import Link from "next/link";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { Badge, Button, buttonClass, Card, Progress } from "@/components/ui";
import { CATEGORY_LABEL, refreshSession } from "@/server/tasks";
import { ActionForm } from "../../_home/action-form";
import { entryAction } from "../actions";
import { GentleTimer } from "../timer";

export const metadata = { title: "Working" };

/** One to-do at a time. Opening this page re-checks the real data, so anything finished on another screen is already ticked off. */
export default async function RunPage({ searchParams }: { searchParams: Promise<{ s?: string }> }) {
  const ctx = await requireUser();
  const { s: id } = await searchParams;
  if (!id) redirect("/work");
  let session;
  try { session = await ctx.db((tx) => refreshSession(tx, { id, userId: ctx.userId, canFin: ctx.canFin })); } catch { redirect("/work"); }
  if (session.ended_at) redirect(`/work/${id}`);
  const entries = session.data.entries;
  const current = entries.find((e) => e.state === "pending");
  const done = entries.filter((e) => e.state === "done").length;
  const autoDone = entries.filter((e) => e.state === "done" && e.auto);
  const upNext = entries.filter((e) => e.state === "pending").slice(1, 4);

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col px-4 pb-10 pt-5">
      <div className="flex items-center justify-between">
        <Link href="/work" className="rounded-full px-3 py-2 text-sm text-charcoal-soft hover:bg-taupe-soft/60">← Step away</Link>
        <GentleTimer startedAt={new Date(session.started_at).toISOString()} plannedMinutes={session.planned_minutes} />
      </div>
      <div className="mt-3"><Progress value={entries.filter((e) => e.state !== "pending").length} max={entries.length} label="This session" /></div>
      {autoDone.length > 0 && <p className="mt-2 text-sm text-sage-deep">Noticed you finished: {autoDone.slice(-2).map((e) => e.title).join(", ")}. Nice.</p>}

      {current ? (
        <Card className="mt-6 animate-rise p-6">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="blush">{CATEGORY_LABEL[current.category]}</Badge>
            {current.urgent && <Badge tone="amber">Time-sensitive</Badge>}
            <span className="ml-auto text-sm tabular-nums text-taupe-deep">about {current.minutes} min</span>
          </div>
          <h1 className="mt-4 font-display text-2xl leading-snug">{current.title}</h1>
          <p className="mt-1 text-charcoal-soft">{current.why}</p>
          <Link href={current.href} className={buttonClass("primary", "lg", "mt-6 w-full")}>Do it</Link>
          <p className="mt-2 text-center text-xs text-taupe-deep">Opens the right screen. Come back here when you&apos;re done.</p>
          <ActionForm action={entryAction} className="mt-4">
            <input type="hidden" name="session" value={session.id} />
            <input type="hidden" name="key" value={current.key} />
            <div className="grid grid-cols-2 gap-3">
              <Button type="submit" name="op" value="done" variant="secondary" size="lg">Done</Button>
              <Button type="submit" name="op" value="skip" variant="ghost" size="lg">Skip for now</Button>
            </div>
          </ActionForm>
        </Card>
      ) : (
        <Card className="mt-6 animate-pop p-6 text-center">
          <h1 className="font-display text-2xl">That&apos;s the whole list</h1>
          <p className="mt-1 text-charcoal-soft">{done > 0 ? `You finished ${done} ${done === 1 ? "thing" : "things"}.` : "Nothing left in this session."}</p>
        </Card>
      )}

      {upNext.length > 0 && (
        <div className="mt-6">
          <p className="mb-2 text-sm font-medium uppercase tracking-wide text-taupe-deep">After this</p>
          <ul className="space-y-1 text-charcoal-soft">{upNext.map((e) => <li key={e.key} className="truncate">{e.title} <span className="text-sm text-taupe-deep">· {e.minutes} min</span></li>)}</ul>
        </div>
      )}

      <ActionForm action={entryAction} className="mt-auto pt-8">
        <input type="hidden" name="session" value={session.id} />
        <input type="hidden" name="key" value="" />
        <Button type="submit" name="op" value="finish" variant={current ? "secondary" : "primary"} size="lg" className="w-full">{current ? "Finish for now" : "See what you got done"}</Button>
      </ActionForm>
    </main>
  );
}
