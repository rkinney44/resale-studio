import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { fmtDateTime } from "@/lib/time";
import { listProblems } from "@/server/errors";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { ActionForm } from "../../data/_ui/action-form";
import { clearProblemsAction } from "../actions";

export const metadata = { title: "Problems" };

export default async function ProblemsPage() {
  const ctx = await requireUser();
  if (ctx.profile.role !== "owner") redirect("/settings"); // the database also only shows this list to the owner
  const problems = await ctx.db((tx) => listProblems(tx, { days: 14, limit: 50 }));
  return (
    <div>
      <PageHeader title="Problems" subtitle="Anything that failed in the last two weeks, newest first." back="/settings" />
      {problems.length === 0 ? (
        <EmptyState title="No problems recorded" body="If a screen ever fails, it shows up here with what happened and how often. Nothing for you to do right now." />
      ) : (
        <>
          <div className="space-y-3">
            {problems.map((p) => (
              <Card key={p.digest}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 font-medium">{p.title}</div>
                  <Badge tone={p.times >= 10 ? "rose" : "amber"}>{p.times === 1 ? "Once" : `${p.times} times`}</Badge>
                </div>
                <p className="mt-1 text-sm text-charcoal-soft">Last happened {fmtDateTime(p.last_at)}{p.times > 1 ? `, first ${fmtDateTime(p.first_at)}` : ""}{p.people > 1 ? ` · ${p.people} people saw it` : ""}</p>
                <p className="mt-2">{p.advice}</p>
                <details className="mt-2 text-sm text-charcoal-soft">
                  <summary className="min-h-8 cursor-pointer">Details for whoever looks after the site</summary>
                  <p className="mt-1 break-words">{p.message}</p>
                  <p className="mt-1 break-all">Where: {p.route ?? "unknown"} · Reference: {p.digest}{p.release ? ` · Build ${p.release.slice(0, 7)}` : ""}</p>
                </details>
              </Card>
            ))}
          </div>
          <div className="mt-4">
            <ActionForm action={clearProblemsAction} submit="Clear this list" variant="secondary" confirm="Clear the list of problems? New ones will still be recorded." />
          </div>
        </>
      )}
      <p className="mt-4 text-sm text-charcoal-soft">Nothing here contains passwords or keys: those are blanked out before a problem is written down. The list keeps about three months.</p>
    </div>
  );
}
