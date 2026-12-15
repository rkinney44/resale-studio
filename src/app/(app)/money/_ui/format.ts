const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-03-05" to "Mar 5, 2026" without any time zone shifting. */
export function fmtDay(s: string | null | undefined, blank = "No date"): string {
  if (!s) return blank;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : s;
}
export function fmtMoment(d: Date | string | null | undefined): string {
  if (!d) return "";
  return new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}
export function fmtMomentTime(d: Date | string | null | undefined): string {
  if (!d) return "";
  return new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}
export function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
export function dayOf(d: Date | string): string {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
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
