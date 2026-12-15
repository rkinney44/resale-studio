// Reading typed form values on the server. Money is parsed to integer cents; blank stays blank (null), never zero.
import { parseCents } from "@/lib/money";
import { UserError } from "@/server/core";

export const str = (fd: FormData, k: string): string | null => { const v = fd.get(k); return typeof v === "string" && v.trim() !== "" ? v.trim() : null; };
export const bool = (fd: FormData, k: string): boolean => { const v = fd.get(k); return v === "on" || v === "1" || v === "true" || v === "yes"; };

/** Money field. Blank is null. Something typed that isn't an amount is an error, not a silent zero. */
export function cents(fd: FormData, k: string, label: string): number | null {
  const raw = str(fd, k);
  if (raw === null) return null;
  const c = parseCents(raw);
  if (c === null) throw new UserError(`${label}: "${raw}" doesn't look like an amount. Use numbers like 12.50.`);
  return c;
}
export function int(fd: FormData, k: string, label: string): number | null {
  const raw = str(fd, k);
  if (raw === null) return null;
  if (!/^\d{1,7}$/.test(raw)) throw new UserError(`${label} should be a whole number.`);
  return Number(raw);
}
