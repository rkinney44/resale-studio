"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { can, requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { classifyScan } from "@/lib/codes";
import { UserError, resolveScan } from "@/server/core";
import {
  ITEM_PARAM_KEYS, confirmLabelJob, createLabelJob, itemQueryFromParams, markAlreadyLabeled, printHistory, reserveLabelRun, saveLabelSettings, voidLabel,
  type ItemParams, type JobRequest,
} from "@/server/labels";

export async function saveDefaultLabel(format: string, symbology: string) {
  const ctx = await requireAdmin();
  const r = await run(() => ctx.db((tx) => saveLabelSettings(tx, { format, symbology })));
  revalidatePath("/labels", "layout");
  return r;
}

/** Set aside the next N item numbers as one roll, then show that roll ready to print. Reloading that page does not reserve again. */
export async function reserveRoll(_prev: { error: string } | null, form: FormData): Promise<{ error: string } | null> {
  const ctx = await requireUser();
  const count = Number(String(form.get("count") ?? "").trim());
  const note = String(form.get("note") ?? "").slice(0, 200);
  const next = String(form.get("next") ?? "");
  const r = await run(async () => {
    if (!can(ctx, "inventory")) throw new UserError("Setting aside new numbers is for the owner, a partner or an inventory assistant.");
    return ctx.db((tx) => reserveLabelRun(tx, count, ctx.userId, note));
  });
  if (!r.ok) return { error: r.error };
  revalidatePath("/labels", "layout");
  redirect(next === "welcome" ? `/welcome?roll=${r.data.batchCode}` : `/labels/blank?roll=${r.data.batchCode}`);
}

export type PrintRequest =
  | { kind: "item" | "hangtag"; params: Record<string, string> }
  | { kind: "location"; codes: string[] }
  | { kind: "lot"; lots: string[]; copies?: number }
  | { kind: "show"; showId: string };

/**
 * "Get these labels ready": freeze exactly which labels are in this print run and hand back its id.
 * The PDF is made from that list. Nothing is recorded as printed until she answers "Did these print?".
 */
export async function startLabelJob(req: PrintRequest, format: string, symbology: string, opts: { reprint?: boolean; reason?: string | null; source?: string | null } = {}) {
  const ctx = await requireUser();
  return run(async () => {
    let job: JobRequest;
    if (ctx.profile.role === "accountant") throw new UserError("Your account can look at labels but doesn't print them.");
    if (req.kind === "item" || req.kind === "hangtag") {
      const p: ItemParams = {};
      for (const k of ITEM_PARAM_KEYS) p[k] = req.params?.[k] ?? null;
      job = { kind: req.kind, items: itemQueryFromParams(p) };
    } else if (req.kind === "location") job = { kind: "location", codes: (req.codes ?? []).slice(0, 5000).map(String) };
    else if (req.kind === "lot") job = { kind: "lot", lots: (req.lots ?? []).slice(0, 200).map(String), copies: Number(req.copies) || 1 };
    else if (req.kind === "show") job = { kind: "show", showId: String(req.showId ?? "") };
    else throw new UserError("Choose what to print.");
    const made = await ctx.db((tx) => createLabelJob(tx, { ...job, format, symbology, reprint: !!opts.reprint, reason: opts.reason ?? null, source: opts.source ?? null, userId: ctx.userId }));
    return { id: made.id, count: made.label_count };
  });
}

/** The answer to "Did these print?". Yes records the prints; No records nothing, so they stay "not printed yet". */
export async function answerPrinted(jobId: string, printed: boolean) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => confirmLabelJob(tx, String(jobId), !!printed, ctx.userId)));
  if (r.ok) revalidatePath("/labels", "layout");
  return r;
}

/** These already have labels from before the app kept track: take them off the "not printed yet" list. */
export async function markLabeled(params: Record<string, string>) {
  const ctx = await requireUser();
  const r = await run(async () => {
    if (!can(ctx, "inventory")) throw new UserError("Only the owner, a partner or an inventory assistant can do that.");
    const p: ItemParams = {};
    for (const k of ITEM_PARAM_KEYS) p[k] = params?.[k] ?? null;
    return ctx.db((tx) => markAlreadyLabeled(tx, itemQueryFromParams(p)));
  });
  if (r.ok) revalidatePath("/labels", "layout");
  return r;
}

/** Throw away an unused preprinted label. Its number is retired and never given out again. */
export async function throwAwayLabel(_prev: { error?: string; done?: string } | null, form: FormData): Promise<{ error?: string; done?: string }> {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => voidLabel(tx, String(form.get("code") ?? ""), String(form.get("reason") ?? ""))));
  if (!r.ok) return { error: r.error };
  revalidatePath("/labels", "layout");
  return { done: r.data.code };
}

/** Reprint: work out what was scanned or typed. Only item and shelf/bin labels can be reprinted here. For an item, also when it was printed before. */
export async function lookupForReprint(raw: string) {
  const ctx = await requireUser();
  return run(() => ctx.db(async (tx) => {
    const kind = classifyScan(raw).kind;
    if (kind !== "item" && kind !== "location") throw new UserError("Scan or type an item number (like ITM-000123) or a shelf or bin (like A-03-02).");
    const hit = await resolveScan(tx, raw);
    if (hit.kind === "unknown") throw new UserError(hit.label);
    const history = hit.kind === "item" ? await printHistory(tx, hit.code) : [];
    return { kind: hit.kind as "item" | "location", code: hit.code, label: hit.label, blank: hit.status === "reserved_label", prints: history.length, lastPrinted: history[0]?.printed_at?.toISOString() ?? null };
  }));
}
