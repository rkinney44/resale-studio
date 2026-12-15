import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { Notice, PageHeader } from "@/components/ui";
import { todayISO } from "@/lib/time";
import { ACCOUNT_STATUS, feesSet, fmtPercent, getChannel, listingBlockReason, listingSync, policyReview, restrictionReason } from "@/server/channels";
import type { ChannelForm } from "../actions";
import { ChannelFormView } from "./channel-form";

export const metadata = { title: "Where I Sell" };

export default async function ChannelPage({ params }: { params: Promise<{ key: string }> }) {
  const ctx = await requireUser();
  const { key } = await params;
  const c = await ctx.db((tx) => getChannel(tx, decodeURIComponent(key)));
  if (!c) notFound();
  const today = todayISO(), sync = listingSync(c);
  const set = feesSet(c), review = policyReview(c.last_policy_review, new Date(`${today}T12:00:00`)), hard = restrictionReason(c), soft = hard ? null : listingBlockReason(c);
  // Unset fees show as blank ("not set"), never as 0. Zero only appears once she has confirmed the fees.
  const pct = (bp: number) => (set && (bp > 0 || c.fees_verified) ? fmtPercent(bp) : "");
  const initial: ChannelForm = {
    name: c.name, enabled: c.enabled, account_status: c.account_status, commercial_eligible: c.commercial_eligible,
    supported_categories: c.supported_categories ?? "", quantity_rules: c.quantity_rules ?? "", quantity_listings: c.quantity_listings,
    photo_requirements: c.photo_requirements ?? "", requires_individual_photos: c.requires_individual_photos, listing_restrictions: c.listing_restrictions ?? "",
    fee_percent: pct(c.fee_percent_bp), processing_percent: pct(c.processing_percent_bp),
    processing_fixed: set && (c.processing_fixed_cents > 0 || c.fees_verified) ? (c.processing_fixed_cents / 100).toFixed(2) : "",
    fee_notes: c.fee_notes ?? "", fees_verified: c.fees_verified, api_available: c.api_available, integration_mode: c.integration_mode,
    reporting_notes: c.reporting_notes ?? "", crosslist_allowed: c.crosslist_allowed, last_policy_review: c.last_policy_review ?? "",
  };
  return (
    <div className="space-y-4">
      <PageHeader title={c.name} subtitle={ACCOUNT_STATUS[c.account_status]} back="/channels" />
      {hard && <Notice tone="rose" title="Listing here is paused">{hard}</Notice>}
      {soft && <Notice tone="blush">{soft}</Notice>}
      {!set && <Notice tone="amber" title="Fees not set">Until you enter this place&apos;s fees, fee and profit estimates for it will say “not set” instead of guessing.</Notice>}
      {set && !c.fees_verified && <Notice tone="amber">These fees haven&apos;t been marked as checked against the marketplace&apos;s fee page yet.</Notice>}
      {review.state === "never" && <Notice tone="blush">You haven&apos;t recorded reading through this place&apos;s rules yet. No rush. When you do, add the date at the bottom.</Notice>}
      {review.state === "stale" && <Notice tone="blush">It&apos;s been {review.days} days since you last checked this place&apos;s rules. Marketplaces change them now and then, so a quick look is worthwhile when you have time.</Notice>}
      <Notice tone={sync.automatic ? "sage" : "blush"} title={sync.label}>{sync.detail}</Notice>
      <ChannelFormView channelKey={c.key} initial={initial} canEdit={ctx.isAdmin} today={today} />
    </div>
  );
}
