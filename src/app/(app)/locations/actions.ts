"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { classifyScan } from "@/lib/codes";
import { fileUrls } from "@/lib/storage";
import { UserError, findLocation } from "@/server/core";
import {
  archiveLocation, auditExpected, createPlace, createRack, createUnit, discardAuditDraft, markMissing, moveAll, moveHere, saveAudit, saveAuditDraft, scanInto,
  startAuditDraft, updateLocation,
  type AuditItem,
} from "@/server/locations";

type FormState = { error: string } | null;
const num = (v: FormDataEntryValue | null): number | null => { const s = String(v ?? "").trim(); return s === "" ? null : Number(s); };
const text = (v: FormDataEntryValue | null) => String(v ?? "").trim();
const parent = (v: FormDataEntryValue | null) => (/^[0-9a-f-]{36}$/i.test(text(v)) ? text(v) : null);

export async function addUnit(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => createUnit(tx, {
    unit: text(form.get("unit")), shelves: num(form.get("shelves")) ?? 0, binsPerShelf: num(form.get("bins")) ?? 0,
    capacity: num(form.get("capacity")), name: text(form.get("name")) || null, parentId: parent(form.get("parent")),
  })));
  if (!r.ok) return { error: r.error };
  revalidatePath("/locations", "layout");
  // the same form is shown on the first-run screen; it sends her back there
  if (text(form.get("next")) === "welcome") redirect(`/welcome?made=${encodeURIComponent(r.data.unit)}&n=${r.data.created}`);
  redirect(`/locations?made=${encodeURIComponent(r.data.unit)}&n=${r.data.created}`);
}

export async function addRack(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => createRack(tx, {
    code: text(form.get("code")), positions: num(form.get("positions")) ?? 0, capacity: num(form.get("capacity")), name: text(form.get("name")) || null, parentId: parent(form.get("parent")),
  })));
  if (!r.ok) return { error: r.error };
  revalidatePath("/locations", "layout");
  redirect(`/locations?made=${encodeURIComponent(r.data.rack)}&n=${r.data.created}`);
}

export async function addPlace(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await requireUser();
  const kind = text(form.get("kind"));
  const r = await run(() => ctx.db((tx) => createPlace(tx, {
    code: text(form.get("code")), name: text(form.get("name")) || null, kind: kind as "room" | "zone" | "station" | "bin",
    stationType: text(form.get("station_type")) || null, capacity: num(form.get("capacity")), parentId: parent(form.get("parent")),
  })));
  if (!r.ok) return { error: r.error };
  revalidatePath("/locations", "layout");
  redirect(kind === "bin" ? `/locations/${encodeURIComponent(r.data.code)}` : `/locations?made=${encodeURIComponent(r.data.code)}&n=1`);
}

export async function saveLocation(id: string, name: string, capacity: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => updateLocation(tx, id, { name: name.trim() || null, capacity: capacity.trim() === "" ? null : Number(capacity) })));
  revalidatePath("/locations", "layout");
  return r;
}

export async function archiveSpot(id: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => archiveLocation(tx, id)));
  if (!r.ok) return r;
  revalidatePath("/locations", "layout");
  redirect("/locations?archived=1");
}

export async function moveEverything(fromId: string, toCode: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => moveAll(tx, fromId, toCode)));
  revalidatePath("/locations", "layout");
  return r;
}

export async function scanItemInto(locationId: string, raw: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => scanInto(tx, locationId, raw)));
  revalidatePath("/locations", "layout");
  return r;
}

// ---------- counting a bin ----------

export type AuditRow = AuditItem & { photo: string | null };
async function withPhotos(rows: AuditItem[]): Promise<AuditRow[]> {
  const urls = await fileUrls(rows.map((r) => r.photo_path));
  return rows.map((r, i) => ({ ...r, photo: urls[i] }));
}

export async function startCount(raw: string) {
  const ctx = await requireUser();
  return run(async () => {
    const c = classifyScan(raw);
    if (c.kind === "item") throw new UserError("That's an item label. Scan the label on the shelf or bin first.");
    if (c.kind !== "location") throw new UserError("Scan the label on the shelf or bin, or type it like A-03-02.");
    const data = await ctx.db(async (tx) => {
      const loc = await findLocation(tx, c.value);
      if (!loc) throw new UserError(`${c.value} isn't in the system yet.`);
      // the count is kept on the server from the first moment, so a reload, a closed tab or another device carries on
      const draft = await startAuditDraft(tx, loc.id, ctx.userId);
      return { loc, draft, expected: await auditExpected(tx, loc.id) };
    });
    return {
      location: { id: data.loc.id, code: data.loc.code, name: data.loc.name }, expected: await withPhotos(data.expected),
      startedAt: data.draft.startedAt.toISOString(), auditId: data.draft.auditId, scanned: data.draft.scanned,
    };
  });
}

/** Keep what has been scanned so far. Called after each scan. */
export async function saveCountDraft(auditId: string, scanned: string[]) {
  const ctx = await requireUser();
  return run(() => ctx.db((tx) => saveAuditDraft(tx, String(auditId), ctx.userId, (scanned ?? []).slice(0, 5000).map(String))));
}

/** Give up on a count that was started. */
export async function discardCount(auditId: string) {
  const ctx = await requireUser();
  return run(() => ctx.db((tx) => discardAuditDraft(tx, String(auditId), ctx.userId)));
}

export async function finishCount(locationId: string, scanned: string[], startedAt: string, auditId?: string | null) {
  const ctx = await requireUser();
  const r = await run(async () => {
    const started = new Date(startedAt);
    const res = await ctx.db((tx) => saveAudit(tx, { locationId, scanned: scanned.slice(0, 5000), userId: ctx.userId, startedAt: Number.isNaN(started.getTime()) ? null : started, auditId: auditId ?? null }));
    return { ...res, found: await withPhotos(res.found), missing: await withPhotos(res.missing), unexpected: await withPhotos(res.unexpected), recovered: await withPhotos(res.recovered) };
  });
  revalidatePath("/locations", "layout");
  return r;
}

export async function markItemsMissing(itemIds: string[], locationCode: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => markMissing(tx, itemIds, { locationCode })));
  revalidatePath("/locations", "layout");
  return r;
}

export async function moveItemsHere(itemIds: string[], locationId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => moveHere(tx, itemIds, locationId)));
  revalidatePath("/locations", "layout");
  return r;
}
