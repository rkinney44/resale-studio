// Shared by the listing file preview (server action) and the download (route handler). Plain module, no "use server".
import { parseCents } from "@/lib/money";
import { UserError } from "@/server/core";
import type { ExportOptions, SaleType } from "@/server/whatnot";

export type ExportForm = {
  itemIds: string[]; showId: string | null; type: SaleType; mode: "individual" | "grouped";
  startBid: string; price: string; category: string; subCategory: string; shippingProfile: string; hazmat: string; offerable: boolean;
  /** JSON: { [sku]: { price?: "12.50", condition?: "Pre-owned - Good" } }, the per-row choices she made */
  overrides?: string;
  /** she chose to download with some required values still blank, to fill them in on Whatnot */
  anyway?: boolean;
};
/** Turn what was chosen on screen into export options. Throws a friendly error for a bad dollar amount. */
export function exportOptionsFromForm(f: ExportForm): ExportOptions {
  const startBid = f.startBid.trim() ? parseCents(f.startBid) : null, price = f.price.trim() ? parseCents(f.price) : null;
  if (f.startBid.trim() && (startBid === null || startBid < 0)) throw new UserError("The starting bid doesn't look like a dollar amount.");
  if (f.price.trim() && (price === null || price < 0)) throw new UserError("The price doesn't look like a dollar amount.");
  let raw: Record<string, { price?: string; condition?: string }> = {};
  try { raw = f.overrides ? JSON.parse(f.overrides) : {}; } catch { raw = {}; }
  const overrides: NonNullable<ExportOptions["overrides"]> = {};
  for (const [sku, v] of Object.entries(raw ?? {})) {
    const p = v?.price?.trim() ? parseCents(v.price) : null;
    if (v?.price?.trim() && (p === null || p < 0)) throw new UserError(`The price for ${sku} doesn't look like a dollar amount.`);
    overrides[sku] = { priceCents: p, condition: v?.condition?.trim() || null };
  }
  return { itemIds: f.showId ? undefined : f.itemIds, showId: f.showId || null, type: f.type === "buy_it_now" ? "buy_it_now" : "auction", mode: f.mode === "grouped" ? "grouped" : "individual",
    startBidCents: startBid, priceCents: price, category: f.category || null, subCategory: f.subCategory || null, shippingProfile: f.shippingProfile || null, hazmat: f.hazmat || null, offerable: !!f.offerable, overrides };
}
