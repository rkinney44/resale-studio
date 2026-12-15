"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import * as notify from "@/server/notify";
import type { FormResult } from "../_home/action-form";

const SAFE_LINK = /^\/[A-Za-z0-9\-._~/?#=&%]*$/;

export async function readAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireUser();
  const r = await run(async () => {
    if (fd.get("op") === "all") { await ctx.db((tx) => notify.markAllRead(tx)); return; }
    await ctx.db((tx) => notify.markRead(tx, String(fd.get("id"))));
    const link = String(fd.get("link") ?? "");
    revalidatePath("/notifications"); revalidatePath("/");
    if (fd.get("op") === "open" && SAFE_LINK.test(link) && !link.startsWith("//")) redirect(link);
  });
  revalidatePath("/notifications"); revalidatePath("/");
  return r;
}

export async function prefsAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireAdmin();
  const r = await run(async () => {
    await ctx.db((tx) => notify.savePrefs(tx, Object.fromEntries(notify.PREF_KEYS.map((k) => [k, fd.get(k) === "on"]))));
    return "Saved.";
  });
  revalidatePath("/notifications/settings");
  return r;
}

export async function supplyAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireUser();
  const r = await run(async () => {
    const op = String(fd.get("op") ?? "save"), id = String(fd.get("id") ?? "") || null;
    return ctx.db(async (tx) => {
      if (op === "remove" && id) { await notify.removeSupply(tx, id); return "Removed."; }
      if ((op === "minus" || op === "plus") && id) { await notify.adjustSupply(tx, id, op === "plus" ? 1 : -1); return; }
      const onHand = Number(String(fd.get("on_hand") ?? "").trim()), lowAt = Number(String(fd.get("low_at") ?? "").trim() || "0");
      if (!Number.isInteger(onHand) || !Number.isInteger(lowAt)) throw new UserError("Use whole numbers for how many you have and the running-low number.");
      await notify.saveSupply(tx, { id, name: String(fd.get("name") ?? ""), onHand, lowAt, unit: String(fd.get("unit") ?? "") });
      return id ? "Saved." : "Added.";
    });
  });
  revalidatePath("/notifications/supplies");
  return r;
}
