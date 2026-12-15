// Plain constants shared by the Live Show screens (server and browser). No imports with side effects.
import type { ShowStatus } from "@/server/live";
import { fmtTime, fmtWeekday } from "@/lib/time";

export const STATUS: Record<ShowStatus, { label: string; tone: "neutral" | "sage" | "blush" | "amber" | "rose" }> = {
  planning: { label: "Planning", tone: "neutral" }, ready: { label: "Ready", tone: "sage" }, live: { label: "Live now", tone: "rose" }, ended: { label: "Needs wrap-up", tone: "amber" }, reconciled: { label: "Finished", tone: "neutral" },
};
export const CONDITION: Record<string, string> = { new_with_tags: "New with tags", new_without_tags: "New, no tags", like_new: "Like new", good: "Good", fair: "Fair", poor: "Poor", for_parts: "For parts" };
export const conditionLabel = (c: string | null | undefined) => (c ? CONDITION[c] ?? c : null);
/** In the business time zone (src/lib/time.ts). */
export const fmtWhen = (d: Date | string | null) => (d ? `${fmtWeekday(d)}, ${fmtTime(d)}` : "No date yet");

/** What the browser gets for one line of the show. Private numbers are only present for people who see money. */
export type Line = {
  showItemId: string; itemId: string; code: string; name: string; size: string | null; color: string | null; condition: string | null; defects: string | null; description: string | null;
  photo: string | null; lot: number | null; position: number; startBidCents: number | null; plannedPriceCents: number | null;
  result: "queued" | "current" | "sold" | "unsold" | "skipped"; soldPriceCents: number | null; buyer: string | null; orderRef: string | null; itemStatus: string;
  money: null | { costCents: number | null; breakEvenCents: number | null; feesSet: boolean; ruleName: string | null; ruleStartBidCents: number | null; rulePriceCents: number | null; expectedProfitCents: number | null; feesEstimated: boolean | null };
};
