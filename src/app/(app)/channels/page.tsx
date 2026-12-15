import { requireUser } from "@/lib/auth";
import { Badge, Card, CardTitle, EmptyState, Notice, PageHeader, Row, SectionTitle } from "@/components/ui";
import { todayISO } from "@/lib/time";
import { ACCOUNT_STATUS, feesSet, INTEGRATION_MODE, listChannels, listingSync, policyReview, restrictionReason } from "@/server/channels";
import { AddPlace } from "./add-place";

export const metadata = { title: "Where I Sell" };

export default async function ChannelsPage() {
  const ctx = await requireUser();
  const channels = await ctx.db((tx) => listChannels(tx));
  const today = new Date(`${todayISO()}T12:00:00`); // the business's calendar day, wherever the server runs
  const needReview = channels.filter((c) => c.enabled && policyReview(c.last_policy_review, today).state !== "ok").length;
  return (
    <div>
      <PageHeader title="Where I Sell" subtitle="Each place you sell, with the rules and fees you've confirmed for it." />
      <Notice tone="blush">Your inventory lives here, not on any one marketplace. Nothing below is filled in for you: fees and rules stay blank until you check them on each marketplace&apos;s own pages and enter them.</Notice>
      {needReview > 0 && <div className="mt-3"><Notice tone="amber">{needReview === 1 ? "One place you sell hasn't" : `${needReview} places you sell haven't`} had its rules checked in the last 90 days. Whenever you have a moment.</Notice></div>}
      <div className="mt-3"><Notice tone="blush" title="Every place is updated by hand right now">When something sells, goes on hold or needs a new price, this app tells you exactly what to change and where, under Listings to update. It doesn&apos;t change any marketplace listing by itself. A place will only say “Updates automatically” once a real connection is doing that work.</Notice></div>
      <SectionTitle>Places</SectionTitle>
      {channels.length === 0 ? <EmptyState title="No places yet" body="Add the first place you sell below." /> : (
        <div className="space-y-2">
          {channels.map((c) => {
            const review = policyReview(c.last_policy_review, today), blocked = restrictionReason(c), sync = listingSync(c);
            return (
              <Row key={c.id} href={`/channels/${c.key}`}>
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{c.name}</div>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    <Badge tone={c.account_status === "active" ? "sage" : blocked ? "rose" : "neutral"}>{ACCOUNT_STATUS[c.account_status]}</Badge>
                    {c.account_status === "active" && <Badge tone={c.enabled ? "sage" : "neutral"}>{c.enabled ? "Listing here" : "Turned off"}</Badge>}
                    <Badge>{INTEGRATION_MODE[c.integration_mode]}</Badge>
                    <Badge tone={sync.automatic ? "sage" : "neutral"}>{sync.label}</Badge>
                    <Badge tone={feesSet(c) ? (c.fees_verified ? "sage" : "amber") : "neutral"}>{feesSet(c) ? (c.fees_verified ? "Fees checked" : "Fees entered, not checked") : "Fees not set"}</Badge>
                    {c.enabled && review.state !== "ok" && <Badge tone="amber">{review.state === "never" ? "Rules never reviewed" : `Rules last reviewed ${review.days} days ago`}</Badge>}
                  </div>
                </div>
                <span aria-hidden className="text-taupe">›</span>
              </Row>
            );
          })}
        </div>
      )}
      {ctx.isAdmin && (
        <Card className="mt-6">
          <CardTitle>Add a place</CardTitle>
          <p className="mb-3 mt-1 text-sm text-charcoal-soft">A local shop, a pop-up, another app. It starts blank for you to fill in.</p>
          <AddPlace />
        </Card>
      )}
      <p className="mt-6 text-xs text-taupe-deep">This app only works with marketplaces through their official connections or by hand. It has no scraping, bots or anything meant to get around a marketplace&apos;s rules or an account restriction.</p>
    </div>
  );
}
