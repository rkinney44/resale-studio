// One business time zone for the whole app. The owner sets it in Settings (stored in the database as
// settings.business.timezone); every "today", week boundary and on-screen date follows it, wherever the server runs.
// The app serves a single business, so a process-wide value refreshed on each request is safe.

const DEFAULT_TZ = process.env.BUSINESS_TZ || "America/Chicago";
const g = globalThis as unknown as { __rsTz?: string };

export function tz(): string { return g.__rsTz || DEFAULT_TZ; }

/** Called once per request with the value from the database (app.tz()). Invalid names are ignored. */
export function setTz(value: string | null | undefined): void {
  if (!value) return;
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); g.__rsTz = value; } catch { /* keep the previous zone */ }
}

type D = Date | string | number | null | undefined;
const fmt = (d: D, o: Intl.DateTimeFormatOptions, blank = "") => (d === null || d === undefined || d === "" ? blank : new Intl.DateTimeFormat("en-US", { timeZone: tz(), ...o }).format(new Date(d)));

/** A calendar date stored without a time (YYYY-MM-DD) must not shift across zones: format it as plain text. */
function plainDate(d: D): Date | null {
  if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) { const [y, m, day] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, day, 12)); }
  return null;
}

/** "Dec 15, 2026" */
export function fmtDate(d: D, blank = ""): string {
  const p = plainDate(d);
  if (p) return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(p);
  return fmt(d, { month: "short", day: "numeric", year: "numeric" }, blank);
}
/** "Dec 15" */
export function fmtDay(d: D, blank = ""): string {
  const p = plainDate(d);
  if (p) return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(p);
  return fmt(d, { month: "short", day: "numeric" }, blank);
}
/** "Dec 15, 2:30 PM" */
export function fmtDateTime(d: D, blank = ""): string { return fmt(d, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }, blank); }
/** "Tue, Dec 15" */
export function fmtWeekday(d: D, blank = ""): string { return fmt(d, { weekday: "short", month: "short", day: "numeric" }, blank); }
/** "2:30 PM" */
export function fmtTime(d: D, blank = ""): string { return fmt(d, { hour: "numeric", minute: "2-digit" }, blank); }

/** Today's date in the business time zone as YYYY-MM-DD (for date inputs and comparisons). */
export function todayISO(now: Date = new Date()): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz(), year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
