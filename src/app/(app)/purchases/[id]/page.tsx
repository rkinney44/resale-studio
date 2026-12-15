import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { Badge, Card, CardTitle, EmptyState, Field, Input, LinkButton, Money, Notice, PageHeader, SectionTitle, Thumb } from "@/components/ui";
import { getPurchase, previewAllocation, type AllocationMethod } from "@/server/purchases";
import { applyAllocationAction, attachItemsAction, overrideItemCostAction, uploadReceiptAction, deletePurchaseAction } from "../actions";
import { AttachItems } from "../_ui/attach-items";
import { UploadReceipt } from "../_ui/upload-receipt";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import { CostBadge, Line } from "../../money/_ui/bits";
import { fmtDay, fmtMoment, plainAmount } from "../../money/_ui/format";

export const metadata = { title: "Purchase" };

const METHODS: { key: AllocationMethod; title: string; sub: string }[] = [
  { key: "equal", title: "Evenly", sub: "Every item gets the same share" },
  { key: "by_retail", title: "By retail price", sub: "Pricier items carry more of the cost" },
  { key: "manual", title: "By hand", sub: "I'll set each item's cost myself" },
];
const METHOD_WORDS: Record<string, string> = { equal: "split evenly", by_retail: "split by retail price", manual: "set by hand", estimate: "estimate" };

export default async function PurchasePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ method?: string; saved?: string }> }) {
  const ctx = await requireFin();
  const { id } = await params; const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const want = (["equal", "by_retail", "manual"] as const).find((m) => m === sp.method) ?? null;
  const got = await ctx.db(async (tx) => { const data = await getPurchase(tx, id); return data ? { data, preview: await previewAllocation(tx, id, want) } : null; });
  if (!got) notFound();
  const { data: { lot, items, documents, check }, preview } = got;
  const write = can(ctx, "finance");
  const urls = await fileUrls([...items.map((i) => i.photo_path), ...documents.map((d) => d.storage_path)]);
  const photo = (k: number) => urls[k]; const docUrl = (k: number) => urls[items.length + k];
  const unknown = lot.total_landed_cents === null;
  const method = preview.requested;
  const days = lot.return_days_left as number | null;
  const newById = new Map(preview.rows.map((r) => [r.itemId, r]));
  const changes = preview.rows.some((r) => r.newCents !== r.currentCents);

  return (
    <div>
      <PageHeader title={lot.supplier_name ?? "Purchase"} subtitle={`${fmtDay(lot.purchase_date)} · ${lot.lot_code}`} back="/purchases"
        action={write ? <LinkButton variant="secondary" size="sm" href={`/purchases/${id}/edit`}>Edit</LinkButton> : undefined} />
      {sp.saved && <div className="mb-4 animate-pop"><Notice tone="sage">Saved.</Notice></div>}
      {lot.return_eligible && days !== null && days >= 0 && days <= 21 && (
        <div className="mb-4"><Notice tone={days <= 7 ? "rose" : "amber"} title={days === 0 ? "Today is the last day to return these" : `Return window closes in ${days} ${days === 1 ? "day" : "days"}`}>Return by {fmtDay(lot.return_deadline)}.</Notice></div>
      )}

      <Card>
        <div className="mb-2 flex items-center justify-between"><CardTitle>What it cost</CardTitle><CostBadge status={lot.cost_basis} /></div>
        {unknown ? (
          <p className="text-charcoal-soft">You said you don&apos;t know what you paid. The cost of this purchase and its items shows as <em>Unknown</em>. It is not counted as $0 anywhere.{write && <> When you find out, <Link className="underline" href={`/purchases/${id}/edit`}>add the amount</Link>.</>}</p>
        ) : (
          <div>
            <Line label="Items"><Money cents={lot.merchandise_cents} /></Line>
            <Line label="Shipping"><Money cents={lot.shipping_cents} /></Line>
            <Line label="Tax"><Money cents={lot.tax_cents} /></Line>
            <Line label="Discounts">{Number(lot.discount_cents) > 0 ? <>-<Money cents={lot.discount_cents} /></> : <Money cents={0} />}</Line>
            <Line label={lot.cost_basis === "estimated" ? "Total paid (best guess)" : "Total paid"} strong><Money cents={lot.total_landed_cents} /></Line>
          </div>
        )}
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-sm text-charcoal-soft">
          <div><dt className="inline">Bought: </dt><dd className="inline text-charcoal">{lot.qty_purchased ?? "not recorded"}</dd></div>
          <div><dt className="inline">Added here: </dt><dd className="inline text-charcoal">{items.length}</dd></div>
          {lot.payment_method && <div><dt className="inline">Paid with: </dt><dd className="inline text-charcoal">{lot.payment_method}</dd></div>}
          {lot.return_eligible && <div><dt className="inline">Return by: </dt><dd className="inline text-charcoal">{fmtDay(lot.return_deadline, "no date set")}</dd></div>}
        </dl>
        {lot.notes && <p className="mt-3 whitespace-pre-wrap rounded-2xl bg-ivory-deep px-3 py-2 text-sm">{lot.notes}</p>}
      </Card>

      {/* does it add up */}
      {items.length > 0 && !unknown && (
        <div className="mt-4">
          {check.exact ? (
            <Notice tone="sage" title="Everything adds up exactly">The cost on {check.items} {check.items === 1 ? "item" : "items"} comes to <Money cents={check.allocatedCents} />, the same as the purchase total, to the cent.</Notice>
          ) : (
            <Notice tone="amber" title="The item costs don't match the purchase total yet">
              Purchase total <Money cents={check.totalCents} />. Item costs so far <Money cents={check.allocatedCents} />
              {check.unknownItems > 0 && <> ({check.unknownItems} {check.unknownItems === 1 ? "item has" : "items have"} no cost yet)</>}.
              {check.differenceCents !== null && check.differenceCents !== 0 && <> {check.differenceCents > 0 ? <><Money cents={check.differenceCents} /> still to assign.</> : <>Over by <Money cents={-check.differenceCents} />.</>}</>}
              {" "}Use &quot;Split the cost&quot; below to fix it.
            </Notice>
          )}
        </div>
      )}

      {/* split method + preview */}
      {items.length > 0 && !unknown && (
        <section>
          <SectionTitle>Split the cost across items</SectionTitle>
          <div className="grid gap-2 sm:grid-cols-3" role="tablist" aria-label="How to split the cost">
            {METHODS.map((m) => (
              <Link key={m.key} href={`/purchases/${id}?method=${m.key}`} scroll={false} role="tab" aria-selected={method === m.key}
                className={cn("rounded-2xl border p-3 transition", method === m.key ? "border-charcoal bg-blush-soft" : "border-taupe-soft bg-paper hover:border-taupe")}>
                <div className="font-medium">{m.title}{lot.allocation_method === m.key && <span className="ml-2 text-xs font-normal text-charcoal-soft">(current)</span>}</div>
                <div className="text-sm text-charcoal-soft">{m.sub}</div>
              </Link>
            ))}
          </div>
          {preview.fellBack && <div className="mt-3"><Notice tone="amber">Some items here have no retail price on their product, so a split by retail price isn&apos;t possible yet. This preview shows an even split instead.</Notice></div>}
          {preview.problem && <div className="mt-3"><Notice tone="rose">{preview.problem}</Notice></div>}
          <Card className="mt-3">
            <CardTitle>{method === "manual" ? "Costs as they stand" : "Preview"}</CardTitle>
            <p className="mb-2 text-sm text-charcoal-soft">{method === "manual" ? "With \"By hand\", nothing is spread automatically. Set each item's cost in the list below." : "Nothing is saved until you tap the button."}</p>
            <div className="max-h-80 overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs uppercase tracking-wide text-taupe-deep"><tr><th className="py-1 font-medium">Item</th><th className="py-1 text-right font-medium">Now</th><th className="py-1 text-right font-medium">After</th></tr></thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.itemId} className="border-t border-taupe-soft/60">
                      <td className="py-1.5 pr-2"><span className="tabular-nums">{r.item_code}</span> <span className="text-charcoal-soft">{r.display_name}</span>{r.byHand && <Badge className="ml-1" tone="blush">set by hand</Badge>}
                        {method === "by_retail" && !preview.fellBack && r.retailCents !== null && !r.byHand && <span className="text-taupe-deep"> · retail <Money cents={r.retailCents} /></span>}</td>
                      <td className="py-1.5 text-right"><Money cents={r.currentCents} /></td>
                      <td className={cn("py-1.5 text-right", r.newCents !== r.currentCents && "font-semibold")}><Money cents={r.newCents} /></td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr className="border-t border-taupe font-semibold"><td className="py-2">Adds up to</td><td /><td className="py-2 text-right"><Money cents={preview.sumCents} /></td></tr>
                  <tr><td className="text-charcoal-soft">Purchase total</td><td /><td className="text-right"><Money cents={preview.totalCents} /></td></tr></tfoot>
              </table>
            </div>
            <p className={cn("mt-2 text-sm", preview.exact ? "text-sage-deep" : "text-[#8a6420]")}>{preview.exact ? "✓ The parts add up to the purchase total exactly. No cent is lost or made up." : method === "manual" ? "The by-hand costs don't add up to the purchase total yet." : "This won't add up yet. See the note above."}</p>
            {write && !preview.problem && (
              <ActionForm action={applyAllocationAction.bind(null, id)} className="mt-3">
                <input type="hidden" name="method" value={method} />
                <Submit className="w-full" variant={changes || lot.allocation_method !== method ? "primary" : "secondary"}>{method === "manual" ? "Use \"By hand\" for this purchase" : `Split the cost ${method === "equal" || preview.fellBack ? "evenly" : "by retail price"}`}</Submit>
              </ActionForm>
            )}
          </Card>
        </section>
      )}

      {/* items */}
      <SectionTitle>Items in this purchase</SectionTitle>
      {items.length === 0 ? (
        <EmptyState title="No items linked yet" body={write ? "Scan or type the item numbers below to link items you've already labeled to this purchase." : "No items have been linked to this purchase."} />
      ) : (
        <ul className="space-y-2">
          {items.map((it, k) => {
            const pv = newById.get(it.id);
            return (
              <li key={it.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
                <div className="flex items-center gap-3">
                  <Thumb src={photo(k)} alt={it.display_name} className="h-14 w-14 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <Link href={`/inventory/${it.item_code}`} className="block truncate font-medium hover:underline">{it.display_name}</Link>
                    <div className="text-sm text-charcoal-soft">{it.item_code}{it.size ? ` · ${it.size}` : ""}{it.color ? ` · ${it.color}` : ""} · {it.status.replace(/_/g, " ")}</div>
                  </div>
                  <div className="shrink-0 text-right">
                    <Money cents={it.cost_cents} className="font-medium" />
                    <div className="text-xs text-taupe-deep">{it.cost_status === "unknown" ? "no cost yet" : `${it.cost_status === "estimated" ? "best guess, " : ""}${METHOD_WORDS[it.method ?? ""] ?? "cost set"}`}</div>
                  </div>
                </div>
                {write && (
                  <details className="mt-2">
                    <summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft underline-offset-2 hover:underline">Change this item&apos;s cost</summary>
                    <ActionForm action={overrideItemCostAction.bind(null, id, it.id)} className="mt-1">
                      <div className="flex flex-wrap items-end gap-2">
                        <Field label="Cost for this item" className="min-w-32 flex-1"><Input name="cost" inputMode="decimal" placeholder="0.00" defaultValue={pv?.byHand && it.cost_cents !== null ? plainAmount(Number(it.cost_cents)) : ""} /></Field>
                        <label className="flex h-12 items-center gap-2 text-sm"><input type="checkbox" name="estimated" className="h-5 w-5 accent-[#33302d]" defaultChecked={it.cost_status === "estimated"} />Best guess</label>
                        <Submit name="intent" value="set" variant="secondary">Save</Submit>
                      </div>
                      <p className="mt-1 text-xs text-taupe-deep">{unknown ? "This sets a cost on just this item." : lot.allocation_method === "manual" ? "Only this item changes." : "The rest of the purchase cost is re-spread across the other items so the total still matches."}</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {it.method === "manual" && <Submit name="intent" value="clear" variant="ghost" size="sm">Undo my by-hand cost</Submit>}
                        <Submit name="intent" value="detach" variant="ghost" size="sm" confirm={`Remove ${it.item_code} from this purchase? The item itself stays in your inventory.`}>Remove from this purchase</Submit>
                      </div>
                    </ActionForm>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {write && (
        <section>
          <SectionTitle>Add items you&apos;ve already labeled</SectionTitle>
          <Card><AttachItems action={attachItemsAction.bind(null, id)} /></Card>
        </section>
      )}

      {/* receipts */}
      <SectionTitle>Receipts</SectionTitle>
      {documents.length === 0 && <p className="mb-3 text-charcoal-soft">No receipt attached yet.{write ? " Add a photo or PDF so the paperwork lives with the purchase." : ""}</p>}
      <ul className="space-y-2">
        {documents.map((d, k) => {
          const lines = ((d.extracted as { verified?: { lines?: { description: string; quantity: number | null; unit_price_cents: number | null }[] } } | null)?.verified?.lines) ?? [];
          return (
            <li key={d.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0"><div className="truncate font-medium">{d.filename ?? "Receipt"}</div><div className="text-sm text-charcoal-soft">{d.kind.replace(/_/g, " ")} · added {fmtMoment(d.created_at)}</div></div>
                {docUrl(k) && <a href={docUrl(k)!} target="_blank" rel="noreferrer" className="flex h-11 shrink-0 items-center rounded-full border border-taupe-soft px-4 text-sm font-medium hover:bg-ivory-deep">Open</a>}
              </div>
              {lines.length > 0 && (
                <details className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">What the receipt lists ({lines.length})</summary>
                  <ul className="text-sm">{lines.map((l, i) => <li key={i} className="flex justify-between gap-3 border-t border-taupe-soft/60 py-1"><span>{l.quantity != null ? `${l.quantity} × ` : ""}{l.description || "Item"}</span><Money cents={l.unit_price_cents} unknown="" /></li>)}</ul>
                </details>
              )}
            </li>
          );
        })}
      </ul>
      {write && (
        <Card className="mt-3"><UploadReceipt action={uploadReceiptAction.bind(null, id)} lotId={id} compact />
        </Card>
      )}
      {write && (
        <details className="mt-6 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Entered by mistake? Delete this purchase</summary>
          {items.length > 0 ? (
            <p className="pb-2 text-sm">This purchase still has {items.length} {items.length === 1 ? "item" : "items"} in it, so it can&apos;t be deleted yet. Use &quot;Remove from this purchase&quot; on each item above first (the items stay in your inventory), then come back here.</p>
          ) : (
            <ActionForm action={deletePurchaseAction.bind(null, id)} className="space-y-3 pb-2">
              <p className="text-sm">It has no items, so it can be deleted. Its receipts go back to the list of receipts to match, and any bank line matched to it goes back to waiting. The change history keeps the purchase and your reason.</p>
              <label className="block text-sm font-medium">Why are you deleting it?
                <input name="reason" required minLength={2} maxLength={500} className="mt-1 block h-12 w-full rounded-2xl border border-taupe-soft bg-paper px-3 font-normal" placeholder="For example: entered the same haul twice" /></label>
              <Submit variant="danger" className="w-full" confirm="Delete this purchase?">Delete this purchase</Submit>
            </ActionForm>
          )}
        </details>
      )}
    </div>
  );
}
