// Dates on the money, sales and purchases screens. Everything goes through src/lib/time.ts, so every date and
// every "today" is in the business time zone the owner chose, wherever the server runs.
import { fmtDate, fmtTime, todayISO } from "@/lib/time";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-03-05" to "Mar 5, 2026" without any time zone shifting. */
export function fmtDay(s: string | null | undefined, blank = "No date"): string {
  if (!s) return blank;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : s;
}
/** A moment as a date in the business time zone: "Mar 5, 2026". */
export function fmtMoment(d: Date | string | null | undefined): string {
  return fmtDate(d);
}
/** A moment with its time in the business time zone: "Mar 5, 2026, 2:30 PM". */
export function fmtMomentTime(d: Date | string | null | undefined): string {
  if (!d) return "";
  return `${fmtDate(d)}, ${fmtTime(d)}`;
}
/** Today in the business time zone, as YYYY-MM-DD for date inputs. */
export function today(): string {
  return todayISO();
}
/** The calendar day a moment falls on in the business time zone, as YYYY-MM-DD. */
export function dayOf(d: Date | string): string {
  return todayISO(new Date(d));
}
export const COST_WORDS: Record<string, { label: string; tone: "sage" | "amber" | "neutral" }> = {
  verified: { label: "Exact cost", tone: "sage" },
  estimated: { label: "Best guess", tone: "amber" },
  unknown: { label: "Cost unknown", tone: "neutral" },
};
/** Whole cents as a plain typed-in style amount ("1234.50") for prefilling inputs. Integer math only. */
export function plainAmount(cents: number): string {
  const a = Math.abs(Math.trunc(cents));
  return `${cents < 0 ? "-" : ""}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}
