import Link from "next/link";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { fmtDate, todayISO } from "@/lib/time";
import { Badge, Card, CardTitle, EmptyState, Notice, PageHeader, SectionTitle, Thumb } from "@/components/ui";
import { listHeld, recentlyLifted } from "@/server/orders";
import { releaseItemAction } from "../actions";
import { ActionButton } from "../_components/client";
import { HoldScanner } from "./hold-client";

export const metadata = { title: "Holds" };

export default async function HoldPage() {
  const ctx = await requireUser();
  const { held, lifted } = await ctx.db(async (tx) => ({ held: await listHeld(tx), lifted: await recentlyLifted(tx) }));
  const urls = await fileUrls(held.map((h) => h.photo_path));
  const allowed = can(ctx, "fulfill") || can(ctx, "inventory");
  const today = todayISO();
  return (
    <div>
      <PageHeader title="Holds" subtitle="Set an item aside so it isn't promised to anyone else." back="/orders" />
      {allowed
        ? <Card><CardTitle>Put an item on hold</CardTitle><div className="mt-3"><HoldScanner today={today} /></div>
            <p className="mt-3 text-xs text-taupe-deep">While an item is on hold, this app refuses to record a sale of it unless the owner chooses “Sell it anyway” and says why. A hold can&apos;t pause a marketplace listing for you: if the item is listed somewhere, you get an urgent to-do to pause or remove that listing yourself.</p></Card>
        : <Notice tone="blush">Your account can see holds but not change them.</Notice>}
      <SectionTitle>On hold now</SectionTitle>
      {held.length === 0 ? <EmptyState title="Nothing on hold" body="Say why above, then scan an item to set it aside for a buyer or a show." /> : (
        <ul className="space-y-2">
          {held.map((h, n) => {
            const lapsed = h.until !== null && h.until < today;
            return (
              <li key={h.id} className="flex flex-wrap items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3">
                <Thumb src={urls[n]} alt={h.display_name} className="h-14 w-14 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{h.display_name}</div>
                  <div className="text-sm text-charcoal-soft"><Link href={`/inventory/${h.item_code}`} className="underline">{h.item_code}</Link>{h.location_code ? ` · shelf/bin ${h.location_code}` : ""}</div>
                  <div className="mt-1 text-sm"><span className="font-medium">Why:</span> {h.reason}</div>
                  <div className="text-sm text-charcoal-soft">
                    {h.until ? `Until ${fmtDate(h.until)}` : "No end date"}{h.placed_at ? ` · placed ${fmtDate(h.placed_at)}` : ""}{h.placed_by_name ? ` by ${h.placed_by_name}` : ""}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {lapsed && <Badge tone="amber">Past its end date. It lifts at the next daily check, or release it now.</Badge>}
                    {h.listed_on && <Badge tone="rose">Still listed on {h.listed_on}</Badge>}
                  </div>
                </div>
                {allowed && <ActionButton action={releaseItemAction.bind(null, h.id)} variant="secondary">Release</ActionButton>}
              </li>
            );
          })}
        </ul>
      )}
      {lifted.length > 0 && (
        <>
          <SectionTitle>Holds that ended</SectionTitle>
          <ul className="space-y-1.5 text-sm">
            {lifted.map((h) => (
              <li key={h.id} className="rounded-xl bg-ivory-deep px-3 py-2">
                <Link href={`/inventory/${h.item_code}`} className="font-medium underline">{h.item_code}</Link> · {h.display_name}
                <div className="text-charcoal-soft">Held for: {h.reason}</div>
                <div className="text-charcoal-soft">{h.release_reason === "expired" ? "Lifted by itself after its end date" : h.release_reason === "released" ? "Released" : h.release_reason ?? "Ended"} · {fmtDate(h.released_at)}</div>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="mt-6 text-center text-sm"><Link href="/stock?show=on_hold" className="underline">See held items by product</Link></p>
    </div>
  );
}
