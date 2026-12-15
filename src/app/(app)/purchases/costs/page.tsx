import Link from "next/link";
import { can, requireFin } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { Badge, Card, CardTitle, EmptyState, Field, Input, LinkButton, Notice, PageHeader, Row, SectionTitle, Select, Thumb } from "@/components/ui";
import { costProgress, costQueuePage, listUnmatchedDocumentsPage, purchaseCount, purchaseOptions, type CostGroupBy } from "@/server/purchases";
import { bringBackSkippedAction, costGroupAction } from "../actions";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import { fmtMoment } from "../../money/_ui/format";
import { Pager } from "../../money/_ui/bits";

export const metadata = { title: "Costs to sort out" };

const TABS: { key: CostGroupBy; label: string }[] = [{ key: "purchase", label: "By purchase" }, { key: "product", label: "By product" }, { key: "name", label: "By name" }];
const SHOW = 25;

export default async function CostsPage({ searchParams }: { searchParams: Promise<{ by?: string; page?: string; docs?: string }> }) {
  const ctx = await requireFin();
  const sp = await searchParams;
  const by = (TABS.find((t) => t.key === sp.by)?.key ?? "purchase") as CostGroupBy;
  const { progress, queue, docList, lots, lotCount } = await ctx.db(async (tx) => ({ progress: await costProgress(tx), queue: await costQueuePage(tx, by, { page: sp.page, pageSize: SHOW }), docList: await listUnmatchedDocumentsPage(tx, { page: sp.docs, pageSize: 20 }), lots: await purchaseOptions(tx), lotCount: await purchaseCount(tx) }));
  const groups = queue.rows, docs = docList.rows;
  const write = can(ctx, "finance");
  const shown = groups;
  const photos = await fileUrls(shown.map((g) => g.photo_path));
  const pct = (n: number) => (progress.total ? (n / progress.total) * 100 : 0);
  const waiting = progress.unknown - progress.setAside;

  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Costs to sort out" subtitle="Give older inventory a cost, a little at a time" back="/purchases" />

      <Card>
        <CardTitle>How far along you are</CardTitle>
        {progress.total === 0 ? <p className="mt-1 text-charcoal-soft">No items yet.</p> : (
          <>
            <div className="mt-3 flex h-3.5 w-full overflow-hidden rounded-full bg-taupe-soft" role="img"
              aria-label={`${progress.verified} items with an exact cost, ${progress.estimated} with a best guess, ${progress.unknown} unknown, out of ${progress.total}`}>
              <div className="h-full bg-sage-deep" style={{ width: `${pct(progress.verified)}%` }} />
              <div className="h-full bg-amber" style={{ width: `${pct(progress.estimated)}%` }} />
            </div>
            <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
              <div><dt className="text-xs uppercase tracking-wide text-taupe-deep"><span className="mr-1 inline-block h-2.5 w-2.5 rounded-full bg-sage-deep" aria-hidden />Exact</dt><dd className="font-display text-2xl tabular-nums">{progress.verified.toLocaleString()}</dd></div>
              <div><dt className="text-xs uppercase tracking-wide text-taupe-deep"><span className="mr-1 inline-block h-2.5 w-2.5 rounded-full bg-amber" aria-hidden />Best guess</dt><dd className="font-display text-2xl tabular-nums">{progress.estimated.toLocaleString()}</dd></div>
              <div><dt className="text-xs uppercase tracking-wide text-taupe-deep"><span className="mr-1 inline-block h-2.5 w-2.5 rounded-full bg-taupe" aria-hidden />Unknown</dt><dd className="font-display text-2xl tabular-nums">{progress.unknown.toLocaleString()}</dd></div>
            </dl>
            <p className="mt-2 text-sm text-charcoal-soft">{progress.unknown === 0 ? "Every item has a cost. Lovely." : `${(progress.total - progress.unknown).toLocaleString()} of ${progress.total.toLocaleString()} items have a cost. Unknown costs are never counted as $0; profit simply waits for them.`}</p>
          </>
        )}
      </Card>

      <SectionTitle>Items with no cost yet</SectionTitle>
      <nav aria-label="Group items" className="mb-3 flex gap-2">
        {TABS.map((t) => <Link key={t.key} href={`/purchases/costs?by=${t.key}`} aria-current={by === t.key ? "true" : undefined}
          className={cn("flex h-11 items-center rounded-full border px-4 text-sm", by === t.key ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper hover:border-taupe")}>{t.label}</Link>)}
      </nav>

      {queue.total > 0 && <p className="mb-2 text-sm text-charcoal-soft">{queue.items.toLocaleString("en-US")} {queue.items === 1 ? "item" : "items"} in {queue.total.toLocaleString("en-US")} {queue.total === 1 ? "group" : "groups"}. Groups with something already sold come first.</p>}
      {groups.length === 0 ? (
        <EmptyState title={progress.setAside ? "Nothing else waiting" : "All caught up"} body={progress.setAside ? "Everything left is set aside as still unknown." : "No items are waiting for a cost."} />
      ) : (
        <ul className="space-y-3">
          {shown.map((g, k) => (
            <li key={g.key} className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3 shadow-[var(--shadow-soft)]">
              <div className="flex items-center gap-3">
                <Thumb src={photos[k]} alt="" className="h-14 w-14 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{g.lotId ? <Link className="hover:underline" href={`/purchases/${g.lotId}`}>{g.label}</Link> : g.label}</div>
                  <div className="text-sm text-charcoal-soft">{g.count.toLocaleString()} {g.count === 1 ? "item" : "items"} · {g.sampleCodes.join(", ")}{g.count > g.sampleCodes.length ? "…" : ""}</div>
                  {g.sold > 0 && <Badge tone="amber" className="mt-1">{g.sold} already sold: profit is waiting on this</Badge>}
                </div>
              </div>
              {write && (
                <div className="mt-2 space-y-1">
                  <details>
                    <summary className="flex min-h-11 cursor-pointer items-center font-medium">Set a cost</summary>
                    <ActionForm action={costGroupAction.bind(null, by, g.key)} className="space-y-2 pb-2">
                      <div className="grid grid-cols-2 gap-2">
                        <Field label="Amount"><Input name="cost" inputMode="decimal" placeholder="0.00" required /></Field>
                        <Field label="That amount is"><Select name="mode" defaultValue="each"><option value="each">for each item</option><option value="total">for all {g.count} together</option></Select></Field>
                      </div>
                      <Field label="How sure are you?"><Select name="certainty" defaultValue="estimated"><option value="estimated">It&apos;s my best guess</option><option value="verified">I know this is right</option></Select></Field>
                      <Submit name="intent" value="cost" className="w-full">Save cost on {g.count === 1 ? "this item" : `these ${g.count} items`}</Submit>
                    </ActionForm>
                  </details>
                  {lots.length > 0 && (
                    <details>
                      <summary className="flex min-h-11 cursor-pointer items-center font-medium">They came from a purchase I recorded</summary>
                      <ActionForm action={costGroupAction.bind(null, by, g.key)} className="space-y-2 pb-2">
                        <Field label="Which purchase?" hint={`That purchase's cost is spread across all of its items.${lotCount > lots.length ? ` Your newest ${lots.length} purchases are listed. For an older one, open that purchase and add the items there.` : ""}`}><Select name="lot_id" defaultValue="" required><option value="" disabled>Choose a purchase…</option>
                          {lots.filter((l) => l.id !== g.lotId).map((l) => <option key={l.id} value={l.id}>{l.label}{l.cost_basis === "unknown" ? " (cost unknown)" : ""}</option>)}</Select></Field>
                        <Submit name="intent" value="assign" variant="secondary" className="w-full">Link to that purchase</Submit>
                      </ActionForm>
                    </details>
                  )}
                  <ActionForm action={costGroupAction.bind(null, by, g.key)}>
                    <Submit name="intent" value="skip" variant="ghost" size="sm">Still unknown. Set aside for now</Submit>
                  </ActionForm>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <Pager base="/purchases/costs" page={queue.page} pages={queue.pages} total={queue.total} pageSize={queue.pageSize} noun="group" params={{ by, docs: sp.docs }} />

      {progress.setAside > 0 && (
        <Card className="mt-4">
          <p>{progress.setAside.toLocaleString()} {progress.setAside === 1 ? "item is" : "items are"} set aside as still unknown.{waiting > 0 ? "" : " That's a fine place to leave them."}</p>
          {write && <ActionForm action={bringBackSkippedAction} className="mt-2"><Submit variant="secondary" size="sm">Bring them back into the list</Submit></ActionForm>}
        </Card>
      )}

      <SectionTitle action={write ? <LinkButton size="sm" variant="secondary" href="/purchases/receipts">Add a receipt</LinkButton> : undefined}>Receipts not matched to a purchase</SectionTitle>
      {docs.length === 0 ? <p className="text-charcoal-soft">None waiting. Found an old receipt? Add it and its purchase can give these items a real cost.</p> : (
        <ul className="space-y-2">{docs.map((d) => (
          <li key={d.id}><Row href={`/purchases/receipts/${d.id}`}><div className="min-w-0 flex-1"><div className="truncate font-medium">{d.filename ?? "Receipt"}</div><div className="text-sm text-charcoal-soft">Added {fmtMoment(d.created_at)}</div></div><span className="text-sm text-charcoal-soft">Check it →</span></Row></li>))}</ul>
      )}
      <Pager base="/purchases/costs" page={docList.page} pages={docList.pages} total={docList.total} pageSize={docList.pageSize} noun="receipt" name="docs" params={{ by, page: sp.page }} />
      {!write && <div className="mt-4"><Notice tone="blush">You can look at these, but only the owner can change costs.</Notice></div>}
    </div>
  );
}
