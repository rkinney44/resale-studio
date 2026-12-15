"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import { addMember, authAdmin, checkNewMember, checkPassword, logPasswordReset, updateMember } from "@/server/team";

const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

/** Add a person: create their sign-in with a temporary password, then put them on the team. Owner only. */
export async function addPerson(fd: FormData) {
  const ctx = await requireAdmin();
  const res = await run(async () => {
    if (ctx.profile.role !== "owner") throw new UserError("Only the owner can add people.");
    const role = str(fd, "role"), name = str(fd, "name"), expiresOn = str(fd, "expires_on") || null;
    const password = String(fd.get("password") ?? "");
    checkPassword(password);
    const email = await ctx.db((tx) => checkNewMember(tx, { email: str(fd, "email"), role, expiresOn }));
    const userId = await authAdmin.createUser(email, password);
    try {
      await ctx.db((tx) => addMember(tx, { userId, email, name, role, canViewFinancials: fd.get("fin") === "on", expiresOn }));
    } catch (e) {
      await authAdmin.deleteUser(userId).catch(() => undefined); // don't leave a sign-in that isn't on the team
      throw e;
    }
    return `${name || email} can now sign in with that email and the temporary password. Ask them to change it under Settings.`;
  });
  revalidatePath("/team");
  return res;
}

export async function saveMember(fd: FormData) {
  const ctx = await requireAdmin();
  const res = await run(async () => {
    await ctx.db((tx) => updateMember(tx, str(fd, "user_id"), {
      role: str(fd, "role") || undefined, canViewFinancials: fd.get("fin") === "on", expiresOn: str(fd, "expires_on") || null, name: str(fd, "name") || undefined,
    }));
    return "Saved.";
  });
  revalidatePath("/team");
  return res;
}

export async function setActive(fd: FormData) {
  const ctx = await requireAdmin();
  const on = str(fd, "active") === "1";
  const res = await run(async () => {
    await ctx.db((tx) => updateMember(tx, str(fd, "user_id"), { active: on }));
    return on ? "Access is back on." : "Access is off. They can't see or do anything now.";
  });
  revalidatePath("/team");
  return res;
}

export async function resetPassword(fd: FormData) {
  const ctx = await requireAdmin();
  return run(async () => {
    if (ctx.profile.role !== "owner") throw new UserError("Only the owner can reset passwords.");
    const userId = str(fd, "user_id"), password = String(fd.get("password") ?? "");
    checkPassword(password);
    const onTeam = await ctx.db((tx) => tx`select 1 from profiles where user_id = ${userId}`);
    if (!onTeam.length) throw new UserError("That person wasn't found.");
    await authAdmin.setPassword(userId, password);
    await ctx.db((tx) => logPasswordReset(tx, userId));
    return "Password changed. Tell them the new one in person, and ask them to change it under Settings.";
  });
}
