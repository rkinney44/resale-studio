// All money is integer cents. No floats touch a stored amount.

/** Parse user-typed money ("$1,234.50", "12", "12.5") into integer cents. Returns null for blank or invalid input. */
export function parseCents(input: string | number | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  const s = String(input).trim().replace(/[$,\s]/g, "");
  if (s === "") return null;
  const neg = /^\(.*\)$/.test(s) || s.startsWith("-");
  const body = s.replace(/[()\-]/g, "");
  if (!/^\d*(\.\d{0,2})?$/.test(body) || body === "" || body === ".") return null;
  const [whole, frac = ""] = body.split(".");
  const cents = Number(whole || "0") * 100 + Number((frac + "00").slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return neg ? -cents : cents;
}

/** Format cents for display. Unknown stays unknown: null renders as a dash, never $0.00. */
export function fmtCents(cents: number | null | undefined, opts: { blank?: string; whole?: boolean } = {}): string {
  if (cents === null || cents === undefined) return opts.blank ?? "—";
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString("en-US");
  const out = opts.whole ? `$${Math.round(abs / 100).toLocaleString("en-US")}` : `$${dollars}.${String(abs % 100).padStart(2, "0")}`;
  return neg ? `-${out}` : out;
}

/** cents * basis points / 10000, rounded half up, in integer math. */
export function bp(cents: number, basisPoints: number): number {
  const n = BigInt(cents) * BigInt(basisPoints);
  const q = n / 10000n;
  const r = n % 10000n;
  return Number(r * 2n >= 10000n ? q + 1n : q);
}

/**
 * Split a total across weights so the parts sum exactly to the total (largest remainder method).
 * Used for landed cost allocation: no cent is lost or invented.
 */
export function allocate(totalCents: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  if (weights.some((w) => w < 0 || !Number.isFinite(w))) throw new Error("weights must be non-negative");
  const scaled = weights.map((w) => BigInt(Math.round(w * 1000)));
  let sum = scaled.reduce((a, b) => a + b, 0n);
  const use = sum === 0n ? weights.map(() => 1n) : scaled;
  if (sum === 0n) sum = BigInt(weights.length);
  const total = BigInt(totalCents);
  const base = use.map((w) => (total * w) / sum);
  let left = Number(total - base.reduce((a, b) => a + b, 0n));
  const order = use.map((w, i) => ({ i, rem: (total * w) % sum })).sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  const out = base.map(Number);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k].i] += 1;
  return out;
}
