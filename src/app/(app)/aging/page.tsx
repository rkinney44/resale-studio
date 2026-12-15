import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { fileUrls } from "@/lib/storage";
import { Badge, Button, Card, CardTitle, EmptyState, LinkButton, Money, Notice, PageHeader, SectionTitle, Select, Thumb } from "@/components/ui";
import { ConfirmButton } from "@/components/form";
import { ACTIONS, actionLabel, AGED_PAGE, agedItemsPage, agingSummary, openProposals, openProposalsTotal, planningShows, PROPOSAL_PAGE } from "@/server/aging";
import { ActionForm } from "../_home/action-form";
import { bulkAction, proposalAction } from "./actions";

export const metadata = { title: "Move It Along" };

export default async function AgingPage({ searchParams }: { searchParams: Promise<{ bucket?: string; show?: string; after?: string; suggestions?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const allProposals = sp.suggestions === "all";
  const { summary, page, proposals, proposalsTotal, shows } = await ctx.db(async (tx) => {
    const summary = await agingSummary(tx, ctx.canFin);
    const bucket = summary.find((b) => b.key === sp.bucket) ?? null;
    return {
      summary, page: bucket ? await agedItemsPage(tx, { bucket, limit: AGED_PAGE, after: sp.after }, ctx.canFin) : { items: [], total: 0, next: null },
      proposals: await openProposals(tx, allProposals ? 500 : PROPOSAL_PAGE), proposalsTotal: await openProposalsTotal(tx), shows: await planningShows(tx),
    };
  });
  const items = page.items;
  const bucket = summary.find((b) => b.key === sp.bucket) ?? null;
  const pageHref = (after?: string | null) => `/aging?bucket=${bucket?.key ?? ""}${sp.show ? `&show=${sp.show}` : ""}${after ? `&after=${after}` : ""}#items`;
  const total = summary.reduce((s, b) => s + b.count, 0);
  const thumbs = await fileUrls(items.map((i) => i.photo_path));
  const hint = bucket ? ACTIONS.find((a) => a.key === bucket.action)?.hint : null;
  const anyReturnable = items.some((i) => i.return_ok);

  return (
    <div>
      <PageHeader title="Move It Along" subtitle="What's been here a while, with an idea for each age. Nothing is discounted, published or removed unless you say so." back="/more"
        action={ctx.isAdmin ? <LinkButton href="/aging/settings" variant="secondary" size="sm">Change ideas</LinkButton> : undefined} />

      {proposals.length > 0 && (
        <section id="suggestions" className="mb-5 scroll-mt-4" aria-label="Price suggestions waiting for you">
          <h2 className="mb-2 font-display text-xl">Waiting for your yes or no</h2>
          {proposalsTotal > proposals.length && <p className="mb-2 text-sm text-taupe-deep">Showing the newest {proposals.length} of {proposalsTotal.toLocaleString("en-US")}. <Link href="/aging?suggestions=all#suggestions" className="underline">Show more</Link></p>}
          <div className="space-y-2">
            {proposals.map((p) => (
              <Card key={p.id} className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium">{p.item_code ? <Link href={`/inventory/${p.item_code}`} className="underline-offset-2 hover:underline">{p.item_code}</Link> : "Item"} · {p.display_name ?? ""}</div>
                    <div className="mt-0.5 text-charcoal-soft"><span className="tabular-nums">{fmtCents(p.from_cents)}</span> → <span className="font-medium tabular-nums text-charcoal">{fmtCents(p.to_cents)}</span>
                      {p.kind === "update_price" ? <> · live on {p.channel_name ?? "a marketplace"}</> : <> · not live yet</>}</div>
                    {p.kind === "update_price" && <p className="mt-1 text-sm text-charcoal-soft">This one is live, so the app won&apos;t touch it. Change the price on {p.channel_name ?? "the marketplace"} yourself, then tap &quot;I changed it&quot;.</p>}
                  </div>
                  <Badge tone="amber">Suggestion</Badge>
                </div>
                {ctx.isAdmin ? (
                  <ActionForm action={proposalAction} className="mt-3">
                    <input type="hidden" name="id" value={p.id} />
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" name="op" value="approve">{p.kind === "update_price" ? "I changed it" : "Approve new price"}</Button>
                      <Button type="submit" name="op" value="decline" variant="ghost">No thanks</Button>
                    </div>
                  </ActionForm>
                ) : <p className="mt-2 text-sm text-taupe-deep">Only the owner can approve a price change.</p>}
              </Card>
            ))}
          </div>
        </section>
      )}

      {total === 0 ? (
        <EmptyState title="Nothing on hand yet" body="Once items are in the system, this page shows how long each has been waiting and what might help it sell." action={<LinkButton href="/recovery">Open Get Organized</LinkButton>} />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {summary.map((b) => (
            <Link key={b.key} href={`/aging?bucket=${b.key}${sp.show ? `&show=${sp.show}` : ""}#items`} aria-current={bucket?.key === b.key ? "true" : undefined}
              className={`rounded-[var(--radius-card)] border p-4 shadow-[var(--shadow-soft)] transition hover:border-taupe ${bucket?.key === b.key ? "border-charcoal bg-blush-soft" : "border-taupe-soft/70 bg-paper"}`}>
              <div className="text-sm text-charcoal-soft">{b.label}</div>
              <div className="mt-0.5 font-display text-2xl tabular-nums">{b.count.toLocaleString()} <span className="text-base text-charcoal-soft">{b.count === 1 ? "item" : "items"}</span></div>
              {b.cost && <div className="text-sm text-charcoal-soft">{b.cost.knownCents > 0 || b.cost.unknownUnits === 0 ? `${fmtCents(b.cost.knownCents, { whole: true })} paid` : "cost unknown"}{b.cost.unknownUnits > 0 && b.cost.knownCents > 0 ? `, plus ${b.cost.unknownUnits} unknown` : ""}</div>}
              <div className="mt-2 text-sm"><span className="text-taupe-deep">Idea: </span>{actionLabel(b.action)}</div>
            </Link>
          ))}
        </div>
      )}

      {ctx.canFin && total > 0 && (
        <div className="mt-4"><LinkButton href={`/aging/liquidation${bucket ? `?bucket=${bucket.key}` : ""}`} variant="secondary">Compare ways to clear {bucket ? "these" : "inventory"}</LinkButton></div>
      )}

      {bucket && (
        <section id="items" className="scroll-mt-4">
          <SectionTitle>{bucket.label}</SectionTitle>
          {hint && <div className="mb-3"><Notice tone="sage" title={`Idea: ${actionLabel(bucket.action)}`}>{hint}</Notice></div>}
          {items.length === 0 ? <p className="text-charcoal-soft">{sp.after ? <>No more in this range. <Link href={pageHref()} className="underline">Back to the longest-waiting</Link></> : "Nothing in this range right now."}</p> : (
            <ActionForm action={bulkAction}>
              <p className="mb-2 text-sm text-charcoal-soft">
                Tick the ones you want, then choose what to do at the bottom.{" "}
                {page.total > items.length ? `Showing ${items.length} of the ${page.total.toLocaleString("en-US")} in this range, longest-waiting first. The buttons act on the ticked ones on this page.` : `All ${page.total.toLocaleString("en-US")} in this range.`}
              </p>
              <ul className="space-y-2">
                {items.map((it, i) => (
                  <li key={it.id}>
                    <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3 has-[:checked]:border-charcoal has-[:checked]:bg-blush-soft/60">
                      <input type="checkbox" name="item" value={it.id} className="h-6 w-6 shrink-0 accent-[#33302d]" aria-label={`Select ${it.item_code}`} />
                      <Thumb src={thumbs[i]} alt={it.display_name} className="w-14 shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{it.display_name}</span>
                        <span className="block truncate text-sm text-charcoal-soft">{it.item_code}{it.size ? ` · ${it.size}` : ""}{it.color ? ` · ${it.color}` : ""} · {it.location_code ?? "no shelf"}</span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                          <span className="tabular-nums">{it.age_days} days</span>
                          <span className="text-charcoal-soft">price <Money cents={it.price_cents} unknown="not set" /></span>
                          {ctx.canFin && <span className="text-charcoal-soft">cost <Money cents={it.cost_cents} /></span>}
                          {it.has_active_listing && <Badge tone="sage">Live</Badge>}
                          {it.status === "reserved" && <Badge>On hold</Badge>}
                          {it.return_ok && <Badge tone="blush">Can go back</Badge>}
                        </span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              {(page.next || sp.after) && (
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  {sp.after && <Link href={pageHref()} className="text-sm underline">Back to the longest-waiting</Link>}
                  {page.next && <Link href={pageHref(page.next)} className="inline-flex min-h-11 items-center rounded-full border border-taupe-soft bg-paper px-4 font-medium hover:bg-ivory-deep">Show the next {Math.min(AGED_PAGE, page.total - items.length)}</Link>}
                </div>
              )}

              <Card className="mt-4">
                <CardTitle>With the ticked items</CardTitle>
                <div className="mt-3 space-y-4">
                  <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
                    <label className="block"><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Suggest a markdown</span>
                      <Select name="percent" defaultValue="20">{[10, 15, 20, 25, 30, 40, 50].map((p) => <option key={p} value={p}>{p}% off</option>)}</Select></label>
                    <Button type="submit" name="op" value="markdown" variant="secondary">Suggest new prices</Button>
                    <p className="text-xs text-taupe-deep sm:col-span-2">Makes suggestions only. Prices that aren&apos;t live wait for your approval; live ones become a to-do for you to change on the marketplace.</p>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
                    {shows.length ? (
                      <>
                        <label className="block"><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Add to a live show line-up</span>
                          <Select name="show" defaultValue={shows.some((s) => s.id === sp.show) ? sp.show : shows[0].id}>{shows.map((s) => <option key={s.id} value={s.id}>{s.title} ({s.queued} in line-up)</option>)}</Select></label>
                        <Button type="submit" name="op" value="show" variant="secondary" disabled={!ctx.isAdmin}>Add to show</Button>
                      </>
                    ) : <p className="text-sm text-charcoal-soft sm:col-span-2">No show is being planned. <Link href="/live" className="underline">Plan one in Live Shows</Link> and you can add pieces to it from here.</p>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button type="submit" name="op" value="bundle" variant="secondary">Bundle these</Button>
                    <Button type="submit" name="op" value="task:update_description" variant="secondary">Refresh descriptions</Button>
                    <Button type="submit" name="op" value="task:review_price" variant="secondary">Review prices</Button>
                    <Button type="submit" name="op" value="task:wholesale" variant="secondary">Sell wholesale</Button>
                    {ctx.canFin && anyReturnable && <Button type="submit" name="op" value="task:return_supplier" variant="secondary">Return to supplier</Button>}
                  </div>
                  <p className="-mt-2 text-xs text-taupe-deep">These add a to-do to your list. Nothing else changes.</p>
                  {ctx.canFin && (
                    <div>
                      <button type="submit" formAction="/aging/liquidation" formMethod="get" className="inline-flex h-12 items-center justify-center rounded-full border border-taupe-soft bg-paper px-5 font-medium hover:bg-ivory-deep">Compare ways to clear the ticked items</button>
                    </div>
                  )}
                  {ctx.isAdmin && (
                    <div className="border-t border-taupe-soft pt-4">
                      <div className="flex flex-wrap gap-2">
                        <ConfirmButton name="op" value="donated" variant="ghost" message="Mark the ticked items as donated? They leave your on-hand inventory but stay in your records.">Mark donated</ConfirmButton>
                        <ConfirmButton name="op" value="disposed" variant="ghost" message="Mark the ticked items as disposed? They leave your on-hand inventory but stay in your records.">Mark disposed</ConfirmButton>
                      </div>
                      <p className="mt-1 text-xs text-taupe-deep">Asks you to confirm first. The item, its cost and its history are kept.</p>
                    </div>
                  )}
                </div>
              </Card>
            </ActionForm>
          )}
        </section>
      )}
    </div>
  );
}
