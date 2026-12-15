import { cn } from "@/lib/cn";
import { fmtWeekday, todayISO } from "@/lib/time";

export type Urgency = "overdue" | "today" | "tomorrow" | "later" | "none";
export type DeadlineInfo = { text: string; urgency: Urgency };

/**
 * How soon a ship-by time is, by calendar day in the business time zone. Work this out on the server (in a page) and
 * pass the result down: the browser doesn't know the owner's time zone setting.
 */
export function deadlineOf(shipBy: Date | string | null | undefined, now: Date = new Date()): DeadlineInfo {
  if (!shipBy) return { text: "No ship-by date", urgency: "none" };
  const d = new Date(shipBy), date = fmtWeekday(d);
  if (d.getTime() < now.getTime()) return { text: `Overdue. Was due ${date}`, urgency: "overdue" };
  const day = (iso: string) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));
  const diff = Math.round((day(todayISO(d)) - day(todayISO(now))) / 86400000);
  return diff === 0 ? { text: "Ship today", urgency: "today" } : diff === 1 ? { text: "Ship tomorrow", urgency: "tomorrow" } : { text: `Ship by ${date}`, urgency: "later" };
}

const urgencyStyle: Record<Urgency, string> = {
  overdue: "bg-rose text-white", today: "bg-amber-soft text-[#8a6420]", tomorrow: "bg-blush-soft text-blush-deep", later: "bg-taupe-soft text-charcoal", none: "bg-taupe-soft text-charcoal-soft",
};

/** Ship-by date with urgency in words (never color alone). */
export function DeadlineChip({ info, className }: { info: DeadlineInfo; className?: string }) {
  return <span className={cn("inline-flex rounded-full px-3 py-1 text-sm", info.urgency === "none" ? "font-medium" : "font-semibold", urgencyStyle[info.urgency], className)}>{info.text}</span>;
}
