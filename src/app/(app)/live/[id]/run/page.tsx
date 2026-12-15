import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { LinkButton } from "@/components/ui";
import * as live from "@/server/live";
import { toLines } from "../../lines";
import { Runner } from "./runner";

export const metadata = { title: "Live Show" };

// Full-screen iPad view for during the show. The app shell hides its navigation for paths ending in /run.
export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireAdmin();
  const { id } = await params;
  const fin = ctx.canFin;
  const data = await ctx.db(async (tx) => {
    const show = await live.getShow(tx, id);
    if (!show) return null;
    return { show, queue: await live.getQueue(tx, id, { fin }), totals: fin ? await live.runTotals(tx, id) : null };
  });
  if (!data) notFound();
  const { show } = data;
  if (show.status === "ended" || show.status === "reconciled" || data.queue.length === 0) {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-ivory p-6 text-center">
        <h1 className="font-display text-3xl">{data.queue.length === 0 ? "This show has no items yet" : "This show is over"}</h1>
        <p className="max-w-md text-charcoal-soft">{data.queue.length === 0 ? "Add a few pieces to the lineup first, then come back to start." : "Head to the show's page to wrap it up: match Whatnot's numbers and pack the orders."}</p>
        <LinkButton href={`/live/${id}`} size="lg">{data.queue.length === 0 ? "Build the lineup" : "Wrap up the show"}</LinkButton>
        <Link href="/live" className="text-sm underline">All shows</Link>
      </main>
    );
  }
  // photo links are signed for eight hours so they outlast a long show
  const lines = await toLines(data.queue, { fin, photoSeconds: 8 * 3600 });
  return <Runner showId={id} title={show.title} initialLines={lines} canFin={fin} initialTotals={data.totals} />;
}
