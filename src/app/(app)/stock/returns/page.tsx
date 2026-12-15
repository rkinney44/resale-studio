import Link from "next/link";
import { can, requireUser } from "@/lib/auth";
import { cn } from "@/lib/cn";
import { fileUrls } from "@/lib/storage";
import { fmtDate } from "@/lib/time";
import { EmptyState, LinkButton, Notice, PageHeader, Thumb } from "@/components/ui";
import { CONDITION_LABEL, listToInspect } from "@/server/listings";
import { Pager } from "../../listings/_pager";
import { Inspect } from "./inspect-client";

export const metadata = { title: "Returns to check" };

export default async function ReturnsPage({ searchParams }: { searchParams: Promise<{ show?: string; page?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const status = sp.show === "damaged" ? "damaged" : "returned";
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const list = await ctx.db((tx) => listToInspect(tx, { status, page, pageSize: 20 }));
  const urls = await fileUrls(list.rows.map((r) => r.photo_path));
  const allowed = can(ctx, "inventory");
  const tab = (key: "returned" | "damaged", label: string, n: number) => (
    <Link href={key === "returned" ? "/stock/returns" : "/stock/returns?show=damaged"} aria-current={status === key ? "page" : undefined}
      className={cn("flex h-11 shrink-0 items-center rounded-full px-4 text-sm font-medium transition", status === key ? "bg-charcoal text-ivory" : "border border-taupe-soft bg-paper hover:bg-ivory-deep")}>
      {label}<span className="ml-2 tabular-nums opacity-80">{n}</span>
    </Link>
  );
  return (
    <div>
      <PageHeader title="Returns to check" subtitle="Look each one over before it goes back on the shelf." back="/stock" />
      <nav aria-label="Show" className="flex gap-2">{tab("returned", "Returned", list.counts.returned)}{tab("damaged", "Damaged", list.counts.damaged)}</nav>
      {!allowed && <div className="mt-3"><Notice tone="blush">Your account can see these but can&apos;t check them in. The owner, a partner or an inventory assistant does that.</Notice></div>}
      <p className="mt-3 text-sm text-charcoal-soft">{status === "returned"
        ? "A returned item can't be sold or listed again until someone has looked at it. Put it back in stock, note what changed, or mark it damaged."
        : "Damaged items are kept out of the available count and the listing queue. If one gets mended, put it back in stock here."}</p>
      {list.rows.length === 0
        ? <div className="mt-4"><EmptyState title={status === "returned" ? "No returns waiting" : "Nothing marked damaged"} body={status === "returned" ? "When a buyer sends something back and the return is recorded, it shows up here to be checked." : "Items marked damaged during a check show up here."} action={<LinkButton href="/stock" variant="secondary">Back to What&apos;s available</LinkButton>} /></div>
        : (
          <ul className="mt-3 space-y-3">
            {list.rows.map((r, n) => (
              <li key={r.id} className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4">
                <div className="flex items-center gap-3">
                  <Thumb src={urls[n]} alt={r.display_name} className="h-20 w-20 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{r.display_name}</div>
                    <div className="text-sm text-charcoal-soft"><Link href={`/inventory/${r.item_code}`} className="underline">{r.item_code}</Link>{r.location_code ? ` · shelf/bin ${r.location_code}` : ""}</div>
                    <div className="text-sm text-charcoal-soft">Was: {r.condition ? CONDITION_LABEL[r.condition] ?? r.condition : "condition not set"} · {status === "returned" ? "came back" : "marked damaged"} {fmtDate(r.updated_at)}</div>
                    {r.defects && <div className="text-sm"><span className="text-taupe-deep">Flaws on file:</span> {r.defects}</div>}
                  </div>
                </div>
                {allowed && <Inspect key={`${r.id}:${r.status}`} itemId={r.id} itemCode={r.item_code} status={status} condition={r.condition} defects={r.defects} canFin={ctx.canFin} />}
              </li>
            ))}
          </ul>
        )}
      <Pager page={list.page} pages={list.pages} total={list.total} noun={list.total === 1 ? "item" : "items"} href={(p) => `/stock/returns?${new URLSearchParams({ ...(status === "damaged" ? { show: "damaged" } : {}), ...(p > 1 ? { page: String(p) } : {}) })}`} />
    </div>
  );
}
