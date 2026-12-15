import Link from "next/link";
import { Camera } from "lucide-react";
import { requireUser, can } from "@/lib/auth";
import { Badge, EmptyState, Notice, PageHeader, Row, SectionTitle } from "@/components/ui";
import { photoQueue } from "@/server/photos";
import { InstallHelp } from "@/components/offline/install-help";
import { PendingWork } from "@/components/offline/pending-work";
import { PhotoStart } from "./photo-start";

export const metadata = { title: "Photos" };

export default async function PhotoPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const allowed = can(ctx, "photo");
  const queue = await ctx.db((tx) => photoQueue(tx, 40));
  const doneCode = typeof sp.done === "string" ? sp.done : null;
  return (
    <div>
      <PageHeader title="Photos" subtitle="Scan an item's label and the app walks you through its photos." />
      {doneCode && <div className="mb-4 animate-rise"><Notice tone="sage" title={`${doneCode} is done`}>Nice. Scan the next one when you&rsquo;re ready.</Notice></div>}
      <PendingWork />
      {!allowed
        ? <Notice tone="amber">Your account isn&rsquo;t set up for photos. Ask the owner if you need access.</Notice>
        : <PhotoStart />}

      <SectionTitle action={ctx.isAdmin ? <Link href="/photo/templates" className="min-h-11 px-1 text-sm font-medium text-sage-deep underline underline-offset-4">Edit photo lists</Link> : undefined}>Waiting for photos</SectionTitle>
      {queue.items.length === 0
        ? <EmptyState title="Everything on hand has photos" body="When you add new items, they show up here until they're photographed." />
        : (
          <div className="space-y-2">
            <p className="-mt-1 text-sm text-charcoal-soft">{queue.total.toLocaleString()} {queue.total === 1 ? "item has" : "items have"} no photos yet. Oldest first.</p>
            {queue.items.map((i) => (
              <Row key={i.id} href={allowed ? `/photo/${i.item_code}` : undefined}>
                <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-ivory-deep text-taupe-deep"><Camera className="h-5 w-5" aria-hidden /></span>
                <div className="min-w-0 flex-1"><div className="truncate font-medium">{i.display_name}</div>
                  <div className="truncate text-sm tabular-nums text-charcoal-soft">{i.item_code}{i.size ? ` · ${i.size}` : ""}{i.color ? ` · ${i.color}` : ""}</div></div>
                {i.location_code ? <Badge>{i.location_code}</Badge> : <Badge tone="amber">No shelf</Badge>}
              </Row>
            ))}
            {queue.total > queue.items.length && <p className="px-1 text-sm text-charcoal-soft">Showing the first {queue.items.length}.</p>}
          </div>
        )}
      <InstallHelp className="mt-6" />
    </div>
  );
}
