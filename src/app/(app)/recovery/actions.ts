"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { classifyScan } from "@/lib/codes";
import * as inv from "@/server/inventory";

export type RecoveryScan =
  | { kind: "label"; state: "ready" | "in_use" | "unknown"; code: string; label?: string }
  | { kind: "bin"; bin: { id: string; code: string } }
  | { kind: "other" };

/** A scan in the Get Organized loop: a printed label starts an item, a bin label sets where things are going. */
export async function recoveryScanAction(raw: string) {
  const ctx = await requireUser();
  return run<RecoveryScan>(() => ctx.db(async (tx): Promise<RecoveryScan> => {
    const text = String(raw ?? "").slice(0, 120);
    const c = classifyScan(text);
    if (c.kind === "location") { const b = await inv.resolveBin(tx, text); return { kind: "bin", bin: { id: b.id, code: b.code } }; }
    const hit = await inv.recoveryCheckLabel(tx, text);
    if (hit.state === "not_item" || !hit.code) return { kind: "other" };
    return { kind: "label", state: hit.state, code: hit.code, label: hit.label };
  }));
}

export async function recoverySaveAction(a: { itemCode: string | null; name: string; brand: string; category: string; size: string; binCode: string | null }) {
  const ctx = await requireUser();
  const res = await run(() => ctx.db((tx) => inv.recoverySave(tx, { ...a, userId: ctx.userId })));
  if (res.ok) { revalidatePath("/recovery"); revalidatePath("/inventory"); }
  return res;
}
