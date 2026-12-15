"use server";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import type { Result } from "@/lib/action";
import { searchItems } from "@/server/inventory";
import { statusLabel } from "../inventory/shared";

export type Found = { code: string; name: string; details: string; status: string; statusKey: string; bin: string | null };
export type FindResult = { q: string; total: number; items: Found[] };

/** Home's "find an item" box: the first few matches with their bin, straight away. Reads only; no money. */
export async function findItemAction(q: string): Promise<Result<FindResult>> {
  const ctx = await requireUser();
  return run(async () => {
    const text = String(q ?? "").trim().slice(0, 200);
    if (!text) return { q: "", total: 0, items: [] };
    const r = await ctx.db((tx) => searchItems(tx, { q: text, limit: 5 }, { canFin: false }));
    const all = r.exact && !r.items.some((i) => i.id === r.exact!.id) ? [r.exact, ...r.items] : r.items;
    const items = all.filter((i) => i.status !== "reserved_label").slice(0, 5).map((i) => ({
      code: i.item_code, name: i.display_name, details: [i.brand, i.size, i.color].filter(Boolean).join(" · "),
      status: statusLabel(i.status), statusKey: i.status, bin: i.location_code,
    }));
    return { q: text, total: Math.max(r.total ?? items.length, items.length), items };
  });
}
