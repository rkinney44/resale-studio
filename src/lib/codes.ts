// What a scanned or typed code means. Pure functions, shared by browser and server.
export type ScanKind = "item" | "lot" | "product" | "location" | "upc" | "unknown";

const ITEM = /^ITM-?(\d{1,12})$/i;
const LOT = /^LOT-?(\d{1,12})$/i;
const PRD = /^PRD-?(\d{1,12})$/i;
const LOC = /^LOC:(.+)$/i;                       // location labels encode "LOC:A-03-02" so they never collide with other codes
const LOC_BARE = /^[A-Z]{1,3}-\d{1,3}(-\d{1,3})?$/i; // a hand-typed bin like A-03-02

export function fmtCode(prefix: "ITM" | "LOT" | "PRD", n: number): string {
  return `${prefix}-${n < 1_000_000 ? String(n).padStart(6, "0") : String(n)}`;
}

export function classifyScan(raw: string): { kind: ScanKind; value: string } {
  const s = raw.trim().replace(/\s+/g, "");
  let m: RegExpMatchArray | null;
  if ((m = s.match(ITEM))) return { kind: "item", value: fmtCode("ITM", Number(m[1])) };
  if ((m = s.match(LOT))) return { kind: "lot", value: fmtCode("LOT", Number(m[1])) };
  if ((m = s.match(PRD))) return { kind: "product", value: fmtCode("PRD", Number(m[1])) };
  if ((m = raw.trim().match(LOC))) return { kind: "location", value: m[1].trim().toUpperCase() };
  if (/^\d{8}$|^\d{12,14}$/.test(s)) return { kind: "upc", value: s };
  if (LOC_BARE.test(s)) return { kind: "location", value: s.toUpperCase() };
  return { kind: "unknown", value: raw.trim() };
}

export const locationPayload = (code: string) => `LOC:${code.toUpperCase()}`;

/** Build a bin code like A-03-02 from its parts. */
export function binCode(unit: string, shelf: number, bin?: number): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return bin === undefined ? `${unit.toUpperCase()}-${p(shelf)}` : `${unit.toUpperCase()}-${p(shelf)}-${p(bin)}`;
}
