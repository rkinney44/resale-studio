"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { inspectItem } from "@/server/listings";

/** The outcome of looking over a returned or damaged item. */
export async function inspectItemAction(itemId: string, a: { outcome: "restock" | "damaged"; condition: string; defects: string }) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => inspectItem(tx, itemId, { outcome: a.outcome, condition: a.condition || null, defects: a.defects })));
  revalidatePath("/stock"); revalidatePath("/stock/returns"); revalidatePath("/listings"); revalidatePath("/listings/tasks"); revalidatePath("/orders");
  return r;
}
