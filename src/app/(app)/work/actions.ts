"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAdmin, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import * as tasks from "@/server/tasks";
import type { FormResult } from "../_home/action-form";

export async function startAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireUser();
  return run(async () => {
    const choice = String(fd.get("minutes") ?? "30");
    const minutes = choice === "custom" ? Number(String(fd.get("custom") ?? "").trim()) : Number(choice);
    if (!Number.isInteger(minutes)) throw new UserError("Type the number of minutes you have, like 45.");
    const s = await ctx.db((tx) => tasks.startSession(tx, { userId: ctx.userId, minutes, canFin: ctx.canFin }));
    revalidatePath("/work"); revalidatePath("/");
    redirect(`/work/run?s=${s.id}`);
  });
}

export async function entryAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireUser();
  return run(async () => {
    const id = String(fd.get("session")), key = String(fd.get("key")), op = String(fd.get("op"));
    if (op === "finish") {
      await ctx.db((tx) => tasks.endSession(tx, { id, userId: ctx.userId, canFin: ctx.canFin }));
      revalidatePath("/work"); revalidatePath("/");
      redirect(`/work/${id}`);
    }
    await ctx.db((tx) => tasks.markEntry(tx, { id, userId: ctx.userId, key, state: op === "done" ? "done" : "skipped" }));
    revalidatePath("/work/run");
  });
}

/** The owner's own minutes per kind of work. Blank goes back to the default. */
export async function saveMinutesAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireAdmin();
  const r = await run(async () => {
    const raw = Object.fromEntries(Object.keys(tasks.DEFAULT_MINUTES).map((k) => [k, fd.get("op") === "reset" ? "" : String(fd.get(k) ?? "")]));
    await ctx.db((tx) => tasks.saveMinutes(tx, raw));
    return fd.get("op") === "reset" ? "Back to the starting minutes." : "Saved. Time estimates everywhere use these now.";
  });
  revalidatePath("/work"); revalidatePath("/work/minutes"); revalidatePath("/");
  return r;
}

export async function addTodoAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireUser();
  const r = await run(async () => {
    const u = String(fd.get("urgency") ?? "normal");
    await ctx.db((tx) => tasks.addTodo(tx, String(fd.get("title") ?? ""), u === "urgent" || u === "low" ? u : "normal"));
    return "Added to your list.";
  });
  revalidatePath("/work");
  return r;
}

export async function todoAction(_prev: FormResult | null, fd: FormData): Promise<FormResult> {
  const ctx = await requireUser();
  const r = await run(async () => {
    const ok = await ctx.db((tx) => tasks.completeTask(tx, String(fd.get("id")), ctx.userId, fd.get("op") === "dismiss" ? "dismissed" : "done"));
    if (!ok) throw new UserError("That one was already taken care of.");
  });
  revalidatePath("/work"); revalidatePath("/");
  return r;
}
