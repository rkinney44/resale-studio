import { can, requireFin } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { Badge, EmptyState, Input, LinkButton, Money, PageHeader, Row, Select, Thumb } from "@/components/ui";
import { channelOptions, listSales } from "@/server/accounting";
import { fmtMoment } from "../money/_ui/format";

export const metadata = { title: "Sales" };

export default async function SalesPage({ searchParams }: { searchParams: Promise<{ q?: string; where?: string; from?: string; to?: string }> }) {
  const ctx = await requireFin();
  const sp = await searchParams;
  const { rows, channels } = await ctx.db(async (tx) => ({ rows: await listSales(tx, { q: sp.q, channelId: sp.where || null, from: sp.from, to: sp.to, limit: 300 }), channels: await channelOptions(tx) }));
  const photos = await fileUrls(rows.map((r) => r.photo_path));
  const write = can(ctx, "finance");
  const filtered = !!(sp.q || sp.where || sp.from || sp.to);
  const unknown = rows.filter((r) => !r.cogs_known).length;
  return (
    <div>
      <PageHeader title="Sales" subtitle="Everything sold, with what you actually made" action={write ? <LinkButton href="/sales/new">Record a sale</LinkButton> : undefined} />
      <form method="get" role="search" className="mb-4 space-y-2 rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-3">
        <Input name="q" defaultValue={sp.q ?? ""} placeholder="Search item, item number, buyer or order number" aria-label="Search sales" />
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="col-span-2 text-sm sm:col-span-1">Where sold
            <Select name="where" defaultValue={sp.where ?? ""} className="mt-1"><option value="">Anywhere</option>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}<option value="none">Not recorded</option></Select></label>
          <label className="text-sm">From<Input type="date" name="from" defaultValue={sp.from ?? ""} className="mt-1" /></label>
          <label className="text-sm">To<Input type="date" name="to" defaultValue={sp.to ?? ""} className="mt-1" /></label>
          <div className="col-span-2 flex items-end gap-2 sm:col-span-1">
            <button type="submit" className="h-12 flex-1 rounded-full bg-charcoal px-5 font-medium text-ivory">Show</button>
            {filtered && <LinkButton variant="ghost" href="/sales">Clear</LinkButton>}
          </div>
        </div>
      </form>

      {rows.length === 0 ? (
        filtered ? <EmptyState title="No sales match" body="Try a different search or clear the filters." action={<LinkButton variant="secondary" href="/sales">Show all sales</LinkButton>} />
          : <EmptyState title="No sales yet" body="When something sells, scan it and enter the price. Profit is worked out for you." action={write ? <LinkButton href="/sales/new">Record your first sale</LinkButton> : undefined} />
      ) : (
        <>
          <p className="mb-2 text-sm text-charcoal-soft">{rows.length.toLocaleString()} {rows.length === 1 ? "sale" : "sales"}{rows.length === 300 ? " (showing the most recent 300)" : ""}{unknown ? ` · ${unknown} with cost unknown, so no profit shown for ${unknown === 1 ? "it" : "them"}` : ""}</p>
          <ul className="space-y-2">
            {rows.map((r, k) => (
              <li key={r.sale_id}>
                <Row href={`/sales/${r.sale_id}`}>
                  <Thumb src={photos[k]} alt={r.display_name} className="h-16 w-16 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{r.display_name}</div>
                    <div className="truncate text-sm text-charcoal-soft">{r.item_code} · {r.channel_name ?? "Where sold not recorded"} · {fmtMoment(r.sold_at)}</div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {r.status === "refunded" && <Badge tone="rose">Refunded</Badge>}
                      {r.status === "partially_refunded" && <Badge tone="amber">Partly refunded</Badge>}
                      {r.fees_estimated && <Badge tone="neutral">Fees estimated</Badge>}
                      {r.cogs_known && r.cogs_status === "estimated" && <Badge tone="neutral">Cost is a best guess</Badge>}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="text-sm text-charcoal-soft">Sold <Money cents={Number(r.gross_cents) - Number(r.discount_cents)} /></div>
                    {r.profit_cents === null ? <Badge tone="neutral">Cost unknown</Badge>
                      : <div className={Number(r.profit_cents) < 0 ? "font-semibold text-rose" : "font-semibold text-sage-deep"}>{Number(r.profit_cents) < 0 ? "Loss " : "Profit "}<Money cents={Math.abs(Number(r.profit_cents))} /></div>}
                  </div>
                </Row>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
