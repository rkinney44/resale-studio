"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin, requireFin } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import * as wn from "@/server/whatnot";
import * as api from "@/server/whatnot-api";
import { exportOptionsFromForm, type ExportForm } from "./export-form";

const MAX_FILE = 20 * 1024 * 1024;
async function fileText(fd: FormData): Promise<{ text: string; name: string }> {
  const f = fd.get("file");
  if (!(f instanceof File) || f.size === 0) throw new UserError("Choose a file first.");
  if (f.size > MAX_FILE) throw new UserError("That file is larger than 20 MB. Export a shorter date range from Whatnot and try again.");
  return { text: await f.text(), name: f.name };
}
const json = <T,>(fd: FormData, key: string): T | null => { const v = fd.get(key); if (typeof v !== "string" || !v) return null; try { return JSON.parse(v) as T; } catch { return null; } };
/** People who can record money: cleared for financials AND owner or partner (an accountant can look but not add). */
async function requireMoneyWriter() {
  const ctx = await requireFin();
  if (!ctx.isAdmin) throw new UserError("Only the owner or a partner can bring in sales. You can still view them under Sales.");
  return ctx;
}

// ---------- connection ----------

/** A harmless read against Whatnot, and a note of how it went. The token itself never leaves the server. */
export async function testConnectionAction() {
  const ctx = await requireAdmin();
  return run(async () => {
    const r = await api.testConnection();
    const status: wn.WhatnotStatus = r.ok
      ? { testedAt: new Date().toISOString(), ok: true, reason: null, detail: r.data.productsNote, username: r.data.username, canGoLive: r.data.canGoLive, productsOnFirstPage: r.data.productsOnFirstPage }
      : { testedAt: new Date().toISOString(), ok: false, reason: r.reason, detail: api.explainFailure(r), username: null, canGoLive: null, productsOnFirstPage: null };
    if (r.ok || r.reason !== "not_connected") await ctx.db((tx) => wn.saveStatus(tx, status));
    revalidatePath("/whatnot");
    return { ok: status.ok, message: r.ok ? `Whatnot answered. Signed in there as ${r.data.username}.` : api.explainFailure(r) };
  });
}

/** Read-only look at the newest orders on Whatnot. Nothing is saved. */
export async function pullOrdersAction() {
  await requireFin();
  return run(async () => {
    const r = await api.pullRecentOrders(10);
    if (!r.ok) throw new UserError(api.explainFailure(r));
    return r.data;
  });
}

// ---------- listing file ----------

export async function previewExportAction(f: ExportForm) {
  const ctx = await requireAdmin();
  return run(() => ctx.db(async (tx) => {
    const r = await wn.buildExport(tx, exportOptionsFromForm(f));
    // remember her choices so next time is one tap
    await wn.setSetting(tx, "whatnot_export_defaults", { type: f.type, mode: f.mode, startBid: f.startBid, price: f.price, category: f.category, subCategory: f.subCategory, shippingProfile: f.shippingProfile, hazmat: f.hazmat, offerable: f.offerable });
    return { headers: r.headers, sample: r.rows.slice(0, 5), rowCount: r.rows.length, itemCount: r.itemCount, warnings: r.warnings, filename: r.filename };
  }));
}

export async function uploadTemplateAction(fd: FormData) {
  const ctx = await requireAdmin();
  const res = await run(async () => {
    const f = fd.get("file");
    if (!(f instanceof File) || f.size === 0) throw new UserError("Choose the template file you downloaded from Whatnot.");
    if (f.size > 5 * 1024 * 1024) throw new UserError("That file is too large to be Whatnot's template.");
    const read = wn.readTemplateFile(f.name, new Uint8Array(await f.arrayBuffer()));
    return ctx.db(async (tx) => {
      const next = wn.profileFromTemplate(read, await wn.getProfile(tx), f.name, new Date().toISOString().slice(0, 10));
      await wn.saveProfile(tx, next);
      return { columns: next.columns.length, unmapped: next.columns.filter((c) => !c.field).map((c) => c.header), gotValues: !!read.values };
    });
  });
  revalidatePath("/whatnot");
  return res;
}
export async function resetTemplateAction() {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db(async (tx) => { await wn.resetProfile(tx); }));
  revalidatePath("/whatnot");
  return res;
}

// ---------- sales and payouts ----------

const PREVIEW_ROWS = 400;
export async function previewSalesAction(fd: FormData) {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  return run(async () => {
    const { text } = await fileText(fd);
    const p = await ctx.ctx.db((tx) => wn.previewSalesImport(tx, { text, mapping: json<wn.SalesMapping>(fd, "mapping"), showId: (fd.get("showId") as string) || null, manual: json<Record<string, string>>(fd, "manual") }));
    // keep the screen light on big files: every row that needs her attention, plus a sample of the rest
    const attention = p.rows.filter((r) => r.state === "unmatched" || r.state === "problem" || r.priceDiffersCents !== null || r.assumption);
    const rest = p.rows.filter((r) => !attention.includes(r)).slice(0, Math.max(0, PREVIEW_ROWS - attention.length));
    return { ...p, rows: [...attention.slice(0, PREVIEW_ROWS), ...rest].sort((a, b) => a.index - b.index), totalRows: p.rows.length };
  });
}
export async function commitSalesAction(fd: FormData) {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  const res = await run(async () => {
    const { text, name } = await fileText(fd);
    return ctx.ctx.db((tx) => wn.commitSalesImport(tx, { text, filename: name, mapping: json<wn.SalesMapping>(fd, "mapping"), showId: (fd.get("showId") as string) || null, manual: json<Record<string, string>>(fd, "manual"), userId: ctx.ctx.userId }));
  });
  for (const p of ["/whatnot", "/live", "/sales", "/orders", "/money", "/"]) revalidatePath(p);
  const showId = fd.get("showId");
  if (typeof showId === "string" && showId) revalidatePath(`/live/${showId}`);
  return res;
}
export async function previewPayoutsAction(fd: FormData) {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  return run(async () => {
    const { text } = await fileText(fd);
    const p = await ctx.ctx.db((tx) => wn.previewPayoutImport(tx, { text, mapping: json<wn.PayoutMapping>(fd, "mapping") }));
    return { ...p, rows: p.rows.slice(0, PREVIEW_ROWS), totalRows: p.rows.length, newCount: p.rows.filter((r) => r.state === "new").length, duplicateCount: p.rows.filter((r) => r.state === "duplicate").length, problemCount: p.rows.filter((r) => r.state === "problem").length };
  });
}
export async function commitPayoutsAction(fd: FormData) {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  const res = await run(async () => {
    const { text, name } = await fileText(fd);
    return ctx.ctx.db((tx) => wn.commitPayoutImport(tx, { text, filename: name, mapping: json<wn.PayoutMapping>(fd, "mapping"), userId: ctx.ctx.userId }));
  });
  for (const p of ["/whatnot", "/money"]) revalidatePath(p);
  return res;
}
async function requireMoneyWriterSafe(): Promise<{ ok: true; ctx: Awaited<ReturnType<typeof requireFin>> } | { ok: false; error: string }> {
  try { return { ok: true, ctx: await requireMoneyWriter() }; }
  catch (e) { if (e instanceof UserError) return { ok: false, error: e.message }; throw e; }
}
