"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { saveLabelSettings } from "@/server/labels";
import { changeOwnPassword, saveAccountingReview, saveBusiness } from "@/server/team";
import { UserError } from "@/server/core";

const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

export async function saveBusinessAction(fd: FormData) {
  const ctx = await requireAdmin();
  const res = await run(async () => { await ctx.db((tx) => saveBusiness(tx, { name: str(fd, "name"), ownerName: str(fd, "owner_name") })); return "Saved."; });
  revalidatePath("/", "layout");
  return res;
}
export async function saveLabelAction(fd: FormData) {
  const ctx = await requireAdmin();
  const res = await run(async () => { await ctx.db((tx) => saveLabelSettings(tx, { format: str(fd, "format"), symbology: str(fd, "symbology") })); return "Saved. New labels will use this."; });
  revalidatePath("/settings");
  return res;
}
export async function saveAccountingAction(fd: FormData) {
  const ctx = await requireAdmin();
  const res = await run(async () => {
    const reviewed = fd.get("reviewed") === "on";
    await ctx.db((tx) => saveAccountingReview(tx, { reviewed, reviewedOn: str(fd, "reviewed_on") || null }));
    return "Saved.";
  });
  revalidatePath("/settings");
  return res;
}
/** Everyone can change their own password, after typing the current one. */
export async function changePasswordAction(fd: FormData) {
  const ctx = await requireUser();
  return run(async () => {
    const next = String(fd.get("next") ?? ""), again = String(fd.get("again") ?? "");
    if (next !== again) throw new UserError("The two new passwords don't match.");
    await changeOwnPassword({ userId: ctx.userId, email: ctx.profile.email, current: String(fd.get("current") ?? ""), next });
    return "Your password is changed. Use the new one next time you sign in.";
  });
}
