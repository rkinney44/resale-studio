"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import { setRecoveryEstimate } from "@/server/intake";

/** Her own rough count of everything she owns. Only used to show "about N left"; the app never guesses it. */
export async function saveEstimate(_prev: { error?: string; saved?: boolean } | null, form: FormData): Promise<{ error?: string; saved?: boolean }> {
  const ctx = await requireAdmin();
  const raw = String(form.get("total") ?? "").replace(/[,\s]/g, "");
  const r = await run(async () => {
    if (raw !== "" && !/^\d{1,7}$/.test(raw)) throw new UserError("Type a whole number of pieces, like 3000. A rough guess is fine.");
    await ctx.db((tx) => setRecoveryEstimate(tx, raw === "" ? null : Number(raw)));
  });
  if (!r.ok) return { error: r.error };
  revalidatePath("/recovery");
  return { saved: true };
}
