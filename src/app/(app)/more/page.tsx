import Link from "next/link";
import { redirect } from "next/navigation";
import * as Icons from "lucide-react";
import { requireUser, signOut } from "@/lib/auth";
import { MODES, MORE } from "@/lib/nav";
import { Button, PageHeader } from "@/components/ui";
import { needsReviewCount } from "@/server/whatnot";

export const metadata = { title: "More" };

export default async function MorePage() {
  const ctx = await requireUser();
  async function out() { "use server"; await signOut(); redirect("/login"); }
  const items = MORE.filter((i) => (!i.fin || ctx.canFin) && (!i.admin || ctx.isAdmin));
  const groups = [...new Set(items.map((i) => i.group))];
  const modes = MODES.filter((m) => m.roles.includes(ctx.profile.role));
  // "waiting for you" counts on two entries: Whatnot rows to review (owner and partners) and the money review list (financial access)
  const counts: Record<string, number> = {};
  try {
    await ctx.db(async (tx) => {
      if (ctx.isAdmin) counts["/whatnot"] = await needsReviewCount(tx, { fin: ctx.canFin });
      if (ctx.canFin) counts["/money/exceptions"] = (await tx`select count(*)::int as n from finance_exceptions where status = 'open'`)[0].n as number;
    });
  } catch (e) { console.error("more: counts skipped", e); }
  return (
    <div>
      <PageHeader title="More" subtitle={`Signed in as ${ctx.profile.display_name || ctx.profile.email}`} />
      <h2 className="mb-2 font-display text-xl">Jump into a mode</h2>
      <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-2">
        {modes.map((m) => (
          <Link key={m.key} href={m.href} className="shrink-0 rounded-2xl border border-taupe-soft bg-paper px-4 py-3 hover:border-taupe">
            <div className="font-medium">{m.label}</div><div className="text-sm text-charcoal-soft">{m.blurb}</div>
          </Link>
        ))}
      </div>
      {groups.map((g) => (
        <section key={g} className="mt-6">
          <h2 className="mb-2 font-display text-xl">{g}</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {items.filter((i) => i.group === g).map((i) => {
              const Icon = (Icons as unknown as Record<string, Icons.LucideIcon>)[i.icon] ?? Icons.Circle;
              return (
                <Link key={i.href} href={i.href} className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4 shadow-[var(--shadow-soft)] transition hover:border-taupe active:scale-[0.99]">
                  <Icon className="h-6 w-6 text-sage-deep" strokeWidth={1.75} />
                  <div className="mt-2 flex items-center gap-2 font-medium">{i.label}
                    {!!counts[i.href] && <span className="rounded-full bg-amber-soft px-2 text-xs font-semibold text-charcoal" aria-label={`${counts[i.href]} waiting for review`}>{counts[i.href]}</span>}</div>
                  {i.blurb && <div className="text-sm text-charcoal-soft">{i.blurb}</div>}
                </Link>
              );
            })}
          </div>
        </section>
      ))}
      <form action={out} className="mt-8"><Button variant="secondary">Sign out</Button></form>
    </div>
  );
}
