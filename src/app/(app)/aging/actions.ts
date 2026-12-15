"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import * as aging from "@/server/aging";
import type { FormResult } from "../_home/action-form";

const s = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** Every button under the item list comes here. Each one either adds a to-do or makes a safe change inside the app. */
export async function bulkAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireUser();
  const r = await run(async () => {
    const ids = fd.getAll("item").map(String).filter(Boolean);
    const op = String(fd.get("op") ?? "");
    if (!ids.length) throw new UserError("Tick at least one item first.");
    return ctx.db(async (tx) => {
      if (op === "show") {
        const x = await aging.addToShow(tx, ids, String(fd.get("show") ?? ""));
        return `Added ${s(x.added, "item")} to the show line-up.${x.alreadyThere ? ` ${x.alreadyThere} already there.` : ""}${x.notAvailable ? ` ${x.notAvailable} not available.` : ""}`;
      }
      if (op === "markdown") {
        const x = await aging.proposeMarkdown(tx, ids, Math.round(Number(fd.get("percent") ?? 0) * 100));
        const parts = [x.proposals ? `${s(x.proposals, "price suggestion")} waiting for your approval below` : "", x.marketplaceTasks ? `${s(x.marketplaceTasks, "to-do")} to change a live price on the marketplace` : "",
          x.noListing ? `${s(x.noListing, "item")} skipped (no listing yet)` : "", x.noPrice ? `${s(x.noPrice, "item")} skipped (no price, or already at your lowest)` : ""].filter(Boolean);
        return `${parts.join(". ") || "Nothing to suggest"}. No price has changed.`;
      }
      if (op === "bundle") { const x = await aging.createBundleTask(tx, ids); return `Added a to-do to bundle ${s(x.items, "item")}.`; }
      if (op === "donated" || op === "disposed") {
        const x = await aging.markGone(tx, ids, op, ctx.userId);
        return `Marked ${s(x.changed, "item")} ${op}. They stay in your records.${x.delistTasks ? ` ${s(x.delistTasks, "live listing")} to take down: see your to-dos.` : ""}${x.notAvailable ? ` ${x.notAvailable} skipped (sold or reserved).` : ""}`;
      }
      if (op.startsWith("task:")) {
        const key = op.slice(5) as aging.ActionKey;
        if (!aging.ACTIONS.some((a) => a.key === key)) throw new UserError("Choose what to do first.");
        const x = await aging.createActionTask(tx, ids, key);
        return `Added a to-do: ${aging.actionLabel(key).toLowerCase()} for ${s(x.items, "item")}.`;
      }
      throw new UserError("Choose what to do first.");
    });
  });
  revalidatePath("/aging"); revalidatePath("/work"); revalidatePath("/");
  return r;
}

export async function proposalAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireUser();
  const r = await run(async () => {
    const x = await ctx.db((tx) => aging.resolveProposal(tx, String(fd.get("id")), fd.get("op") === "approve" ? "approve" : "decline", ctx.userId));
    return x.applied ? "Price updated." : "Left as it was.";
  });
  revalidatePath("/aging"); revalidatePath("/work");
  return r;
}

export async function saveConfigAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireAdmin();
  const r = await run(async () => {
    const edgesRaw = String(fd.get("edges") ?? "").trim();
    const edges = edgesRaw ? edgesRaw.split(/[\s,]+/).filter(Boolean).map(Number) : undefined;
    if (edges && edges.some((n) => !Number.isInteger(n))) throw new UserError("Enter day counts like 30, 60, 90.");
    const actions: Record<string, string> = {};
    for (const [k, v] of fd.entries()) if (k.startsWith("action:")) actions[k.slice(7)] = String(v);
    await ctx.db((tx) => aging.saveAgingConfig(tx, { edges, actions: edges ? undefined : actions }));
    return edges ? "Saved the day ranges. Check the idea for each range below." : "Saved.";
  });
  revalidatePath("/aging"); revalidatePath("/aging/settings"); revalidatePath("/");
  return r;
}
