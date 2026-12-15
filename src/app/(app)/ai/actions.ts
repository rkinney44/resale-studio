"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { UserError } from "@/server/core";
import { aiStatus, testAi, type AiTestResult } from "@/server/ai";
import { saveAiSettings } from "@/server/ai-usage";

/** "Test AI now": sends one tiny request and reports exactly what came back. Counts toward the limits. */
export async function testAiAction(): Promise<AiTestResult> {
  const ctx = await requireAdmin();
  const r = await testAi({ userId: ctx.userId });
  revalidatePath("/ai");
  return r;
}

const whole = (v: FormDataEntryValue | null, name: string): number | null => {
  const s = String(v ?? "").trim().replace(/,/g, "");
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new UserError(`${name} needs to be a whole number.`);
  return Number(s);
};
const dollars = (v: FormDataEntryValue | null, name: string): number | null => {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const c = parseCents(s);
  if (c === null || c < 0) throw new UserError(`${name} needs to be an amount like 3.00.`);
  return c;
};

export async function saveAiLimitsAction(_prev: { error?: string; saved?: boolean } | null, form: FormData): Promise<{ error?: string; saved?: boolean }> {
  const ctx = await requireAdmin();
  const r = await run(() => ctx.db((tx) => {
    const input = dollars(form.get("input_price"), "The input price"), output = dollars(form.get("output_price"), "The output price");
    return saveAiSettings(tx, {
      daily_requests: whole(form.get("daily_requests"), "The daily limit"), monthly_requests: whole(form.get("monthly_requests"), "The monthly limit"),
      monthly_spend_cents: dollars(form.get("monthly_spend"), "The monthly spending limit"),
      input_cents_per_mtok: input, output_cents_per_mtok: output,
      prices_for_model: input !== null ? aiStatus().model : null,
    });
  }));
  revalidatePath("/ai");
  return r.ok ? { saved: true } : { error: r.error };
}
