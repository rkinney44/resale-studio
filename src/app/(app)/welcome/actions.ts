"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { run } from "@/lib/action";
import { WELCOME_FLAGS, setWelcomeFlag, type WelcomeFlag } from "@/server/intake";

/** Skip a setup step, or leave setup for later. Owner or partner only. */
export async function welcomeChoice(form: FormData) {
  const ctx = await requireAdmin();
  const flag = String(form.get("flag") ?? "") as WelcomeFlag;
  if (!(WELCOME_FLAGS as readonly string[]).includes(flag)) redirect("/welcome");
  await run(() => ctx.db((tx) => setWelcomeFlag(tx, flag, form.get("off") !== "1")));
  revalidatePath("/welcome"); revalidatePath("/recovery"); revalidatePath("/");
  redirect(flag === "dismissed" && form.get("off") !== "1" ? "/" : "/welcome");
}
