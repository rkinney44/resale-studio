import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { Badge, Button, Card, CardTitle, EmptyState, Field, Input, LinkButton, PageHeader, Row, SectionTitle, Select } from "@/components/ui";
import { fmtWeekday } from "@/lib/time";
import { buildQueue, CATEGORIES, CATEGORY_LABEL, fitQueue, openSession, openTodos, openTodosTotal, sessionHistory, summarize, TODO_PAGE } from "@/server/tasks";
import { ActionForm } from "../_home/action-form";
import { addTodoAction, startAction, todoAction } from "./actions";

export const metadata = { title: "Work Session" };

const HISTORY_PAGE = 10, SHOWN = 30;
const duration = (minutes: number) => (minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`);

export default async function WorkPage({ searchParams }: { searchParams: Promise<{ before?: string; todos?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const allTodos = sp.todos === "all";
  const { queue, session, history, todos, todosTotal } = await ctx.db(async (tx) => ({
    queue: await buildQueue(tx, { canFin: ctx.canFin }),
    session: await openSession(tx, ctx.userId),
    history: await sessionHistory(tx, ctx.userId, HISTORY_PAGE, sp.before),
    todos: await openTodos(tx, allTodos ? 500 : TODO_PAGE),
    todosTotal: await openTodosTotal(tx),
  }));
  const fits = (m: number) => { const q = fitQueue(queue.entries, m); return `${q.length} to-do${q.length === 1 ? "" : "s"}`; };
  const canAdd = ["owner", "partner", "inventory_assistant"].includes(ctx.profile.role);

  return (
    <div>
      <PageHeader title="Work Session" subtitle="Tell me how much time you have. I'll line up what matters most and what fits." back="/"
        action={ctx.isAdmin ? <LinkButton href="/work/minutes" variant="secondary" size="sm">Minutes</LinkButton> : undefined} />

      {session && (
        <Card className="mb-4 bg-sage-soft">
          <CardTitle>You have a session going</CardTitle>
          <p className="mt-1 text-charcoal-soft">{session.data.entries.filter((e) => e.state === "pending").length} to-dos left in it.</p>
          <div className="mt-3"><LinkButton href={`/work/run?s=${session.id}`} size="lg" className="w-full sm:w-auto">Continue Working</LinkButton></div>
        </Card>
      )}

      {queue.entries.length === 0 ? (
        <EmptyState title="You're all caught up" body="There's nothing waiting right now. New orders, purchases and to-dos will show up here on their own." action={<LinkButton href="/add" variant="secondary">Add an item</LinkButton>} />
      ) : (
        <Card>
          <CardTitle>{session ? "Or start fresh" : "How much time do you have?"}</CardTitle>
          <ActionForm action={startAction} className="mt-3">
            <fieldset>
              <legend className="sr-only">Session length</legend>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[15, 30, 60].map((m) => (
                  <label key={m} className="flex min-h-16 cursor-pointer flex-col justify-center rounded-2xl border border-taupe-soft bg-paper px-4 py-2 has-[:checked]:border-charcoal has-[:checked]:bg-blush-soft">
                    <span className="flex items-center gap-2 font-medium"><input type="radio" name="minutes" value={m} defaultChecked={m === 30} className="h-4 w-4 accent-[#33302d]" />{m} minutes</span>
                    <span className="pl-6 text-sm text-charcoal-soft">{fits(m)}</span>
                  </label>
                ))}
                <label className="flex min-h-16 cursor-pointer flex-col justify-center rounded-2xl border border-taupe-soft bg-paper px-4 py-2 has-[:checked]:border-charcoal has-[:checked]:bg-blush-soft">
                  <span className="flex items-center gap-2 font-medium"><input type="radio" name="minutes" value="custom" className="h-4 w-4 accent-[#33302d]" />Other</span>
                  <span className="pl-6"><input name="custom" inputMode="numeric" pattern="[0-9]*" placeholder="minutes" aria-label="Other number of minutes" className="h-9 w-24 rounded-xl border border-taupe-soft bg-paper px-2" /></span>
                </label>
              </div>
            </fieldset>
            <Button type="submit" size="lg" className="mt-4 w-full sm:w-auto">Start Working</Button>
          </ActionForm>
        </Card>
      )}

      {queue.entries.length > 0 && (
        <>
          <SectionTitle>Everything waiting</SectionTitle>
          <p className="mb-2 text-sm text-charcoal-soft">{queue.totalEntries.toLocaleString("en-US")} {queue.totalEntries === 1 ? "to-do" : "to-dos"} in all, about {duration(queue.totalMinutes)} of work. These totals cover the whole pile, not just the rows listed below.</p>
          <div className="mb-3 flex flex-wrap gap-2">
            {CATEGORIES.filter((c) => queue.counts[c] > 0).map((c) => <Badge key={c}>{CATEGORY_LABEL[c]}: {queue.counts[c].toLocaleString("en-US")} · {duration(queue.minutesByCategory[c])}</Badge>)}
          </div>
          <div className="space-y-2">
            {queue.entries.slice(0, SHOWN).map((e) => (
              <Row key={e.key} href={e.href}>
                <div className="min-w-0 flex-1"><div className="truncate font-medium">{e.title}</div><div className="truncate text-sm text-charcoal-soft">{e.why}</div></div>
                {e.urgent && <Badge tone="amber">Time-sensitive</Badge>}
                <span className="shrink-0 text-sm tabular-nums text-taupe-deep">{e.minutes} min</span>
              </Row>
            ))}
            {queue.totalEntries > Math.min(SHOWN, queue.entries.length) && <p className="px-1 text-sm text-taupe-deep">Showing the first {Math.min(SHOWN, queue.entries.length)} of {queue.totalEntries.toLocaleString("en-US")}, most important first. The rest come up as these get done.</p>}
          </div>
        </>
      )}

      <div id="todos" className="scroll-mt-4">
        <SectionTitle>My own to-dos</SectionTitle>
        {canAdd && (
          <Card className="mb-3">
            <ActionForm action={addTodoAction} className="">
              <div className="grid gap-3 sm:grid-cols-[1fr_10rem_auto] sm:items-end">
                <Field label="Something to remember"><Input name="title" placeholder="Order more poly mailers" maxLength={200} required /></Field>
                <Field label="How soon"><Select name="urgency" defaultValue="normal"><option value="urgent">Soon</option><option value="normal">Whenever</option><option value="low">Someday</option></Select></Field>
                <Button type="submit" variant="secondary">Add</Button>
              </div>
            </ActionForm>
          </Card>
        )}
        {todos.length === 0 ? <p className="text-charcoal-soft">Nothing on your own list. {canAdd ? "Add anything you don't want to forget." : ""}</p> : (
          <div className="space-y-2">
            {todosTotal > todos.length && <p className="px-1 text-sm text-taupe-deep">Showing the first {todos.length} of {todosTotal.toLocaleString("en-US")}. <Link href="/work?todos=all#todos" className="underline">Show more</Link></p>}
            {todos.map((t) => (
              <Row key={t.id}>
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{t.item_code ? <Link href={`/inventory/${t.item_code}`} className="underline-offset-2 hover:underline">{t.title}</Link> : t.title}</div>
                  {t.detail && <div className="text-sm text-charcoal-soft">{t.detail}</div>}
                </div>
                <ActionForm action={todoAction} className="shrink-0">
                  <input type="hidden" name="id" value={t.id} />
                  <div className="flex gap-1">
                    <Button type="submit" name="op" value="done" size="sm" variant="secondary">Done</Button>
                    <Button type="submit" name="op" value="dismiss" size="sm" variant="ghost" aria-label={`Remove "${t.title}" from the list`}>Remove</Button>
                  </div>
                </ActionForm>
              </Row>
            ))}
          </div>
        )}
      </div>

      <div id="history" className="scroll-mt-4" />
      <SectionTitle>Past sessions</SectionTitle>
      {history.sessions.length === 0 && sp.before ? <p className="text-charcoal-soft">No older sessions. <Link href="/work#history" className="underline">Back to the newest</Link></p> : history.sessions.length === 0 ? <p className="text-charcoal-soft">Your finished sessions will be listed here, just as a record.</p> : (
        <>
          <p className="mb-2 text-sm text-charcoal-soft">{history.totals.sessions} {history.totals.sessions === 1 ? "session" : "sessions"} so far · {history.totals.completed} to-dos finished · about {history.totals.minutes >= 120 ? `${Math.round(history.totals.minutes / 60)} hours` : `${history.totals.minutes} minutes`} in all</p>
          <div className="space-y-2">
            {history.sessions.map((s) => {
              const sum = summarize(s);
              return (
                <Row key={s.id} href={`/work/${s.id}`}>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{fmtWeekday(s.started_at)}</div>
                    <div className="text-sm text-charcoal-soft">{sum.done.length} finished · {sum.minutesWorked} min</div>
                  </div>
                  <span className="text-sm text-taupe-deep">Details</span>
                </Row>
              );
            })}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
            {sp.before && <Link href="/work#history" className="underline">Back to the newest</Link>}
            {history.next && <Link href={`/work?before=${encodeURIComponent(history.next)}#history`} className="inline-flex min-h-11 items-center rounded-full border border-taupe-soft bg-paper px-4 font-medium hover:bg-ivory-deep">Older sessions</Link>}
            <span className="text-taupe-deep">Showing {history.sessions.length} of {history.totals.sessions.toLocaleString("en-US")}</span>
          </div>
        </>
      )}
    </div>
  );
}
