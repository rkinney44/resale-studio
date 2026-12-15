"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { saveLabelSettings } from "@/server/labels";
import { changeOwnPassword, saveAccountingReview, saveBusiness, saveTimeZone } from "@/server/team";
import { UserError } from "@/server/core";
import { saveDeliveryPrefs, sendTest, type Kinds } from "@/server/deliver";
import { clearProblems } from "@/server/errors";
import { PREF_KEYS } from "@/server/notify";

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

/** Owner only: the business's home time zone. Every date, "today" and report boundary follows it from the next page load. */
export async function saveTimeZoneAction(fd: FormData) {
  const ctx = await requireAdmin();
  const res = await run(async () => { await ctx.db((tx) => saveTimeZone(tx, str(fd, "timezone"))); return "Saved. Dates and times now follow this time zone."; });
  revalidatePath("/", "layout");
  return res;
}

/** Which notices also go out by email or to a phone. Owner or partner. */
export async function saveAlertsAction(fd: FormData) {
  const ctx = await requireAdmin();
  const res = await run(async () => {
    const kinds = (prefix: string) => Object.fromEntries(PREF_KEYS.map((k) => [k, fd.get(`${prefix}:${k}`) === "on"])) as Kinds;
    const saved = await ctx.db((tx) => saveDeliveryPrefs(tx, { emailTo: str(fd, "email_to"), email: kinds("email"), push: kinds("push") }));
    return saved.email.to ? `Saved. Email alerts go to ${saved.email.to}.` : "Saved. No email address is set, so nothing is emailed.";
  });
  revalidatePath("/settings/alerts");
  return res;
}
export async function sendTestAction(fd: FormData) {
  const ctx = await requireAdmin();
  const channel = str(fd, "channel") === "push" ? "push" : "email";
  const res = await run(() => ctx.db((tx) => sendTest(tx, ctx.userId, channel)));
  revalidatePath("/settings/alerts");
  return res;
}
/** Owner only (the database refuses anyone else). */
export async function clearProblemsAction() {
  const ctx = await requireAdmin();
  const res = await run(async () => {
    if (ctx.profile.role !== "owner") throw new UserError("Only the owner can clear this list.");
    const n = await ctx.db((tx) => clearProblems(tx));
    return n ? "Cleared." : "Nothing to clear.";
  });
  revalidatePath("/settings/problems");
  return res;
}
