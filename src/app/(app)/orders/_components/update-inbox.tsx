import Link from "next/link";
import { Badge, Thumb } from "@/components/ui";
import { UPDATE_KIND_LABEL, type UpdateGroup, type UpdateTask } from "@/server/listings";
import { completeUpdateTaskAction } from "../actions";
import { ActionButton } from "./client";

const waited = (m: number) => (m < 60 ? "just now" : m < 120 ? "an hour ago" : m < 60 * 48 ? `${Math.floor(m / 60)} hours ago` : `${Math.floor(m / 1440)} days ago`);
const DONE_LABEL: Record<UpdateTask["kind"], string> = {
  delist: "Done, I removed it", update_quantity: "Done, I changed it", update_price: "Done, I changed it", pause_listing: "Done, it's paused", resume_listing: "Done, it's back on",
};

/**
 * "Listings to update now": every change she has to make on a marketplace by hand, one marketplace at a time.
 * Each row says where, what to change it to, links to the listing if she saved a link, and has a one-tap Done.
 */
export function UpdateInbox({ groups, photos, canFulfill, isAdmin, compact = false }: {
  groups: UpdateGroup[]; photos: Record<string, string | null>; canFulfill: boolean; isAdmin: boolean; compact?: boolean;
}) {
  if (!groups.length) return null;
  const urgent = groups.reduce((s, g) => s + g.urgent, 0), overdue = groups.reduce((s, g) => s + g.overdue, 0);
  return (
    <section aria-labelledby="to-update" className={`rounded-[var(--radius-card)] border-2 p-4 ${urgent ? "border-rose bg-rose-soft" : "border-taupe-soft bg-paper"}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="to-update" className={`font-display text-xl ${urgent ? "text-rose" : ""}`}>Listings to update now</h2>
        {compact && <Link href="/listings/tasks" className="text-sm underline">Open on its own page</Link>}
      </div>
      <p className="mt-1 text-sm">
        These need changing on the marketplace itself. This app doesn&apos;t change any marketplace for you, so each one stays here until you tap Done.
        {urgent > 0 && <> <span className="font-semibold">{urgent} urgent</span>: an item could sell twice until these are done.</>}
      </p>
      {overdue > 0 && (
        <p role="alert" className="mt-3 rounded-2xl bg-rose px-4 py-3 font-semibold text-white">
          ⚠ {overdue === 1 ? "1 urgent change has" : `${overdue} urgent changes have`} been waiting more than an hour.
        </p>
      )}
      <div className="mt-3 space-y-4">
        {groups.map((g) => (
          <div key={g.channelId ?? "none"}>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h3 className="font-display text-lg">{g.channelName}</h3>
              <Badge tone="neutral">{g.tasks.length === 1 ? "1 change" : `${g.tasks.length} changes`}</Badge>
              <Badge tone="neutral">You update this one by hand</Badge>
            </div>
            <ul className="space-y-2">
              {g.tasks.map((t) => {
                const mayDo = t.kind === "update_price" ? isAdmin : canFulfill;
                return (
                  <li key={t.id} className={`flex flex-wrap items-center gap-3 rounded-2xl bg-paper p-3 ${t.overdue ? "border-4 border-rose" : "border border-taupe-soft/70"}`}>
                    <Thumb src={photos[t.id]} alt={t.display_name ?? "Item"} className="h-14 w-14 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {t.overdue && <Badge tone="rose">Overdue</Badge>}
                        {t.urgency === "urgent" && !t.overdue && <Badge tone="rose">Urgent</Badge>}
                        <Badge tone={t.kind === "delist" ? "rose" : "amber"}>{UPDATE_KIND_LABEL[t.kind]}</Badge>
                      </div>
                      <div className="mt-1 font-medium">{[t.item_code, t.display_name].filter(Boolean).join(" · ") || t.title}</div>
                      <div className="text-base font-semibold">{t.change_to}</div>
                      <div className="text-sm text-charcoal-soft">
                        {t.external_id ? `Listing ${t.external_id} · ` : ""}Raised {waited(t.waiting_minutes)}
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                        {t.external_url && /^https:\/\//i.test(t.external_url)
                          ? <a href={t.external_url} target="_blank" rel="noreferrer noopener" className="font-medium underline">Open the listing on {g.channelName}</a>
                          : <span className="text-charcoal-soft">No link saved for this listing</span>}
                        {t.listing_id && <Link href={`/listings/${t.listing_id}`} className="underline">Details here</Link>}
                      </div>
                    </div>
                    {mayDo
                      ? <ActionButton action={completeUpdateTaskAction.bind(null, t.id)} variant={t.urgency === "urgent" ? "danger" : "primary"} wrapClassName="w-full sm:w-auto" className="w-full">{DONE_LABEL[t.kind]}</ActionButton>
                      : <span className="w-full text-sm text-charcoal-soft sm:w-auto">{t.kind === "update_price" ? "The owner confirms price changes." : "Your account can't mark this done."}</span>}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
