"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { classifyScan } from "@/lib/codes";
import { UserError, resolveScan } from "@/server/core";
import { reserveLabelRun, saveLabelSettings } from "@/server/labels";

export async function saveDefaultLabel(format: string, symbology: string) {
  const ctx = await requireAdmin();
  const r = await run(() => ctx.db((tx) => saveLabelSettings(tx, { format, symbology })));
  revalidatePath("/labels", "layout");
  return r;
}

/** Set aside the next N item numbers, then show the page that prints them. Reloading that page does not reserve again. */
export async function reserveRoll(_prev: { error: string } | null, form: FormData): Promise<{ error: string } | null> {
  const ctx = await requireUser();
  const count = Number(String(form.get("count") ?? "").trim());
  const r = await run(() => ctx.db((tx) => reserveLabelRun(tx, count, ctx.userId)));
  if (!r.ok) return { error: r.error };
  revalidatePath("/labels", "layout");
  redirect(`/labels/blank?from=${r.data.from}&to=${r.data.to}&made=${r.data.count}`);
}

/** Reprint: work out what was scanned or typed. Only item and shelf/bin labels can be reprinted here. */
export async function lookupForReprint(raw: string) {
  const ctx = await requireUser();
  return run(() => ctx.db(async (tx) => {
    const kind = classifyScan(raw).kind;
    if (kind !== "item" && kind !== "location") throw new UserError("Scan or type an item number (like ITM-000123) or a shelf or bin (like A-03-02).");
    const hit = await resolveScan(tx, raw);
    if (hit.kind === "unknown") throw new UserError(hit.label);
    return { kind: hit.kind as "item" | "location", code: hit.code, label: hit.label };
  }));
}
