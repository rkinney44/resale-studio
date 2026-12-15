import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { Card, CardTitle, EmptyState, Notice, PageHeader, SectionTitle, Thumb } from "@/components/ui";
import { listHeld } from "@/server/orders";
import { releaseItemAction } from "../actions";
import { ActionButton } from "../_components/client";
import { HoldScanner } from "./hold-client";

export const metadata = { title: "Holds" };

export default async function HoldPage() {
  const ctx = await requireUser();
  const held = await ctx.db((tx) => listHeld(tx));
  const urls = await fileUrls(held.map((h) => h.photo_path));
  const allowed = can(ctx, "fulfill") || can(ctx, "inventory");
  return (
    <div>
      <PageHeader title="Holds" subtitle="Set an item aside so it isn't promised to anyone else." back="/orders" />
      {allowed
        ? <Card><CardTitle>Put an item on hold</CardTitle><div className="mt-3"><HoldScanner /></div>
            <p className="mt-3 text-xs text-taupe-deep">A hold is a note inside this app. It doesn&apos;t change or pause any listing on a marketplace, so if the item is listed somewhere, it can still sell there.</p></Card>
        : <Notice tone="blush">Your account can see holds but not change them.</Notice>}
      <SectionTitle>On hold now</SectionTitle>
      {held.length === 0 ? <EmptyState title="Nothing on hold" body="Scan an item above to set it aside for a buyer or a show." /> : (
        <ul className="space-y-2">
          {held.map((h, n) => (
            <li key={h.id} className="flex flex-wrap items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <Thumb src={urls[n]} alt={h.display_name} className="h-14 w-14 shrink-0" />
              <div className="min-w-0 flex-1"><div className="truncate font-medium">{h.display_name}</div><div className="text-sm text-charcoal-soft">{h.item_code}{h.location_code ? ` · shelf/bin ${h.location_code}` : ""}</div></div>
              {allowed && <ActionButton action={releaseItemAction.bind(null, h.id)} variant="secondary">Release</ActionButton>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
