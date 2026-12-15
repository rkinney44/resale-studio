"use server";
import { revalidatePath } from "next/cache";
import { requireFin } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { UserError } from "@/server/core";
import { savePurchasing } from "@/server/planning";
import type { FormResult } from "../_home/action-form";

/** Only the owner can change the budget, target or limit. The database function checks again. */
export async function saveBudgetAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireFin();
  const r = await run(async () => {
    if (ctx.profile.role !== "owner") throw new UserError("Only the owner sets the buying budget.");
    const budgetRaw = String(fd.get("budget") ?? "").trim(), marginRaw = String(fd.get("margin") ?? "").trim();
    const budget = budgetRaw === "" ? null : parseCents(budgetRaw);
    if (budgetRaw !== "" && (budget === null || budget < 0)) throw new UserError("Enter the monthly budget as an amount like 1500, or leave it blank.");
    const margin = marginRaw === "" ? null : Number(marginRaw);
    if (margin !== null && (!Number.isFinite(margin) || margin < 0 || margin > 99)) throw new UserError("Enter the target margin as a percent between 0 and 99, or leave it blank.");
    await ctx.db((tx) => savePurchasing(tx, { monthly_budget_cents: budget, target_margin_bp: margin === null ? null : Math.round(margin * 100), hard_limit: fd.get("hard") === "on" }));
    return "Saved.";
  });
  revalidatePath("/planning");
  return r;
}
