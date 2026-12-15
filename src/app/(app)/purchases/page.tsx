import Link from "next/link";
import { requireFin, can } from "@/lib/auth";
import { Badge, EmptyState, Input, LinkButton, Money, Notice, PageHeader, Row, Select } from "@/components/ui";
import { costProgress, listPurchasesPage, listUnmatchedDocumentsPage } from "@/server/purchases";
import { CostBadge, Pager } from "../money/_ui/bits";
import { fmtDay } from "../money/_ui/format";

export const metadata = { title: "Purchases" };

function ReturnNote({ eligible, days, deadline }: { eligible: boolean; days: number | null; deadline: string | null }) {
  if (!eligible || days === null || !deadline) return null;
  if (days < 0) return <Badge tone="neutral">Return window closed</Badge>;
  if (days <= 7) return <Badge tone="rose">{days === 0 ? "Last day to return" : `Return by ${fmtDay(deadline)} (${days} ${days === 1 ? "day" : "days"})`}</Badge>;
  if (days <= 21) return <Badge tone="amber">Return by {fmtDay(deadline)}</Badge>;
  return null;
}

export default async function PurchasesPage({ searchParams }: { searchParams: Promise<{ q?: string; show?: string; page?: string; deleted?: string }> }) {
  const ctx = await requireFin();
  const sp = await searchParams; const q = sp.q;
  const { list, progress, loose } = await ctx.db(async (tx) => ({ list: await listPurchasesPage(tx, { q, show: sp.show, page: sp.page }), progress: await costProgress(tx), loose: (await listUnmatchedDocumentsPage(tx, { pageSize: 1 })).total }));
  const rows = list.rows;
  const write = can(ctx, "finance");
  const closing = rows.filter((r) => r.return_eligible && r.return_days_left !== null && r.return_days_left >= 0 && r.return_days_left <= 7);
  return (
    <div>
      <PageHeader title="Purchases" subtitle="Hauls, receipts and what things cost" action={write ? <LinkButton href="/purchases/new">New purchase</LinkButton> : undefined} />

      {sp.deleted && <div className="mb-4 animate-pop"><Notice tone="sage">Purchase deleted. The change history keeps what it was and why.</Notice></div>}
      {closing.length > 0 && (
        <div className="mb-4"><Notice tone="amber" title={`${closing.length === 1 ? "A return window is" : `${closing.length} return windows are`} closing soon`}>
          {closing.map((c) => <div key={c.id}><Link className="underline" href={`/purchases/${c.id}`}>{c.supplier_name ?? c.lot_code}</Link>: return by {fmtDay(c.return_deadline)}</div>)}
        </Notice></div>
      )}

      <div className="mb-4 grid grid-cols-2 gap-3">
        <Link href="/purchases/receipts" className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4 shadow-[var(--shadow-soft)] hover:border-taupe">
          <div className="font-medium">Add a receipt</div>
          <div className="text-sm text-charcoal-soft">{loose ? `${loose} waiting to be checked` : "Photo, PDF or invoice"}</div>
        </Link>
        <Link href="/purchases/costs" className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4 shadow-[var(--shadow-soft)] hover:border-taupe">
          <div className="font-medium">Costs to sort out</div>
          <div className="text-sm text-charcoal-soft">{progress.unknown ? `${progress.unknown.toLocaleString()} ${progress.unknown === 1 ? "item has" : "items have"} no cost yet` : "Every item has a cost"}</div>
        </Link>
      </div>

      <form method="get" className="mb-4 flex flex-wrap gap-2" role="search">
        <Input name="q" defaultValue={q ?? ""} placeholder="Search by supplier or note" aria-label="Search purchases" className="min-w-40 flex-1" />
        <Select name="show" defaultValue={sp.show ?? ""} aria-label="Which purchases" className="w-auto min-w-40 flex-1 sm:flex-none"><option value="">Every purchase</option><option value="unknown">Cost unknown</option><option value="estimated">Cost is a best guess</option><option value="no_receipt">No receipt attached</option><option value="returnable">Can still be returned</option></Select>
        <button type="submit" className="h-12 shrink-0 rounded-full border border-taupe-soft bg-paper px-5 font-medium">Search</button>
      </form>

      {rows.length === 0 ? (
        q || sp.show ? <EmptyState title="Nothing matches that search" body="Try a supplier name, or clear the search to see everything." action={<LinkButton variant="secondary" href="/purchases">Show all purchases</LinkButton>} />
          : <EmptyState title="No purchases yet" body="Record a haul so each item can carry its real cost. If you don't know what you paid, that's fine: you can say so." action={write ? <LinkButton href="/purchases/new">Record a purchase</LinkButton> : undefined} />
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => (
            <li key={r.id}>
              <Row href={`/purchases/${r.id}`} className="items-start">
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="truncate font-medium">{r.supplier_name ?? "No supplier recorded"}</span>
                    <Money cents={r.total_landed_cents} className="shrink-0 font-medium" />
                  </div>
                  <div className="text-sm text-charcoal-soft">
                    {fmtDay(r.purchase_date)} · {r.items_count.toLocaleString()}{r.qty_purchased != null ? ` of ${r.qty_purchased.toLocaleString()}` : ""} {r.items_count === 1 && r.qty_purchased == null ? "item" : "items"} added · {r.lot_code}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    <CostBadge status={r.cost_basis} />
                    {r.cost_basis !== "unknown" && r.items_unknown > 0 && <Badge tone="amber">{r.items_unknown} {r.items_unknown === 1 ? "item needs" : "items need"} a cost</Badge>}
                    {r.receipts === 0 ? <Badge tone="neutral">No receipt</Badge> : <Badge tone="sage">{r.receipts === 1 ? "Receipt attached" : `${r.receipts} receipts`}</Badge>}
                    <ReturnNote eligible={r.return_eligible} days={r.return_days_left} deadline={r.return_deadline} />
                  </div>
                </div>
              </Row>
            </li>
          ))}
        </ul>
      )}
      <Pager base="/purchases" page={list.page} pages={list.pages} total={list.total} pageSize={list.pageSize} noun="purchase" params={{ q, show: sp.show }} />
    </div>
  );
}
