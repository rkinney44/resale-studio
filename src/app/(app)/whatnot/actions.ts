"use server";
import { revalidatePath } from "next/cache";
import { requireAdmin, requireFin } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import * as wn from "@/server/whatnot";
import * as api from "@/server/whatnot-api";
import { todayISO } from "@/lib/time";
import { parseCents } from "@/lib/money";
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
    if (r.ok || r.reason !== "not_connected") await ctx.db(async (tx) => { await wn.saveStatus(tx, status); await wn.noteSync(tx, "test", { ok: r.ok, error: r.ok ? null : api.explainFailure(r) }); });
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
    return { headers: r.headers, sample: r.rows.slice(0, 5), rowCount: r.rows.length, itemCount: r.itemCount, warnings: r.warnings, filename: r.filename, needsChoice: r.needsChoice.slice(0, 300), needsChoiceTotal: r.needsChoice.length };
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
      const next = wn.profileFromTemplate(read, await wn.getProfile(tx), f.name, todayISO());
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
    const attention = p.rows.filter((r) => r.review || r.needsConfirm || r.priceDiffersCents !== null || r.assumption || r.unbound);
    const rest = p.rows.filter((r) => !attention.includes(r)).slice(0, Math.max(0, PREVIEW_ROWS - attention.length));
    return { ...p, rows: [...attention.slice(0, PREVIEW_ROWS), ...rest].sort((a, b) => a.index - b.index), totalRows: p.rows.length };
  });
}
export async function commitSalesAction(fd: FormData) {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  const res = await run(async () => {
    const { text, name } = await fileText(fd);
    const use = fd.get("useFilePrices");
    return ctx.ctx.db((tx) => wn.commitSalesImport(tx, { text, filename: name, mapping: json<wn.SalesMapping>(fd, "mapping"), showId: (fd.get("showId") as string) || null, manual: json<Record<string, string>>(fd, "manual"),
      confirmed: fd.get("confirmed") === "true", useFilePrices: use === "all" ? "all" : json<number[]>(fd, "useFilePrices"), userId: ctx.ctx.userId }));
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

// ---------- imports: rollback ----------

const MONEY_PATHS = ["/whatnot", "/live", "/sales", "/orders", "/money", "/stock", "/"];
export async function previewRollbackAction(batchId: string) {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  return run(() => ctx.ctx.db((tx) => wn.previewRollback(tx, batchId)));
}
export async function rollbackAction(batchId: string, reason: string) {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  const res = await run(() => ctx.ctx.db((tx) => wn.rollbackImport(tx, batchId, { reason, userId: ctx.ctx.userId })));
  for (const p of MONEY_PATHS) revalidatePath(p);
  return res;
}

// ---------- Needs review ----------

export async function reviewAction(a: { key: string; action: "match_item" | "match_sale" | "adjustment" | "use_price" | "expected"; itemCode?: string; saleRef?: string; kind?: string; amount?: string; reason?: string }) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db(async (tx) => {
    const exId = a.key.startsWith("exc:") ? a.key.slice(4) : null;
    if (a.action !== "expected" && !ctx.canFin) throw new UserError("That needs access to money. Ask the owner.");
    if (a.action === "expected") { await wn.markExpected(tx, a.key, a.reason ?? "", ctx.userId); return "Marked as expected."; }
    if (!exId) throw new UserError("That can only be marked as expected.");
    if (a.action === "match_item") { const r = await wn.resolveMatchItem(tx, exId, a.itemCode ?? "", ctx.userId); return `Recorded ${r.saleIds.length === 1 ? "the sale" : `${r.saleIds.length} sales`}.`; }
    if (a.action === "use_price") { await wn.useWhatnotPrice(tx, exId, ctx.userId); return "Whatnot's number is now on the sale. The change is in its history."; }
    if (a.action === "match_sale") {
      const ref = (a.saleRef ?? "").trim();
      const sale = (await tx`select s.id from sales s left join orders o on o.id = s.order_id left join items i on i.id = s.item_id
                             where s.status <> 'canceled' and (i.item_code = ${ref.toUpperCase()} or s.external_ref = ${ref} or o.external_order_id = ${ref}) order by s.created_at desc limit 2`);
      if (sale.length !== 1) throw new UserError(sale.length ? "More than one sale matches. Use the item number." : "No sale matches that item number or order number.");
      const r = await wn.resolveMatchSale(tx, exId, sale[0].id as string, ctx.userId);
      return r.kind === "refund" ? "Recorded as a refund on that sale." : "Recorded as an adjustment on that sale.";
    }
    const amount = a.amount?.trim() ? parseCents(a.amount.replace(/^−/, "-")) : null;
    if (a.amount?.trim() && amount === null) throw new UserError("That amount doesn't look right. Use a minus sign for money taken from you.");
    await wn.resolveAsAdjustment(tx, exId, { kind: (a.kind ?? "other") as never, amountCents: amount }, ctx.userId);
    return "Recorded as an adjustment.";
  }));
  for (const p of MONEY_PATHS) revalidatePath(p);
  return res;
}

// ---------- automatic sync (Built, not yet run: needs a Whatnot token) ----------

export async function syncOrdersAction() {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  const res = await run(async () => {
    const r = await api.pullOrders(api.defaultClient());
    if (!r.ok) { if (r.reason !== "not_connected") await ctx.ctx.db((tx) => wn.noteSync(tx, "read_orders", { ok: false, error: api.explainFailure(r) })); throw new UserError(api.explainFailure(r)); }
    return ctx.ctx.db(async (tx) => {
      const done = await wn.ingestApiOrders(tx, r.data.orders.map((o) => ({ order: o.order, items: o.items })), { userId: ctx.ctx.userId });
      await wn.noteSync(tx, "read_orders", { ok: true });
      return { ...done, truncated: r.data.truncated };
    });
  });
  for (const p of MONEY_PATHS) revalidatePath(p);
  return res;
}
export async function syncShipmentsAction() {
  const ctx = await requireMoneyWriterSafe();
  if (!ctx.ok) return ctx;
  const res = await run(async () => {
    const r = await api.pullShipments(api.defaultClient());
    if (!r.ok) { if (r.reason !== "not_connected") await ctx.ctx.db((tx) => wn.noteSync(tx, "read_shipments", { ok: false, error: api.explainFailure(r) })); throw new UserError(api.explainFailure(r)); }
    return ctx.ctx.db(async (tx) => { const done = await wn.ingestApiShipments(tx, r.data.shipments, { userId: ctx.ctx.userId }); await wn.noteSync(tx, "read_shipments", { ok: true }); return { ...done, truncated: r.data.truncated }; });
  });
  for (const p of ["/whatnot", "/orders"]) revalidatePath(p);
  return res;
}
export async function planPushAction(a: { categoryId?: string; dimensionProfileId?: string }) {
  const ctx = await requireAdmin();
  return run(async () => {
    if (!ctx.isAdmin) throw new UserError("Only the owner or a partner can send changes to Whatnot.");
    const r = await ctx.db((tx) => api.planPush(tx, api.defaultClient(), { categoryId: a.categoryId || null, dimensionProfileId: a.dimensionProfileId || null }));
    if (!r.ok) throw new UserError(api.explainFailure(r));
    return { ...r.data, liveSync: api.liveSyncEnabled() };
  });
}
export async function executePushAction(plan: api.PushPlan, confirmHash: string, a: { categoryId?: string; dimensionProfileId?: string }) {
  const ctx = await requireAdmin();
  return run(async () => {
    if (ctx.profile.role !== "owner") throw new UserError("Only the owner can approve sending changes to Whatnot.");
    // the plan is rebuilt here, so what is sent is what Whatnot and this app say now, and must still match what she approved
    const fresh = await ctx.db((tx) => api.planPush(tx, api.defaultClient(), { categoryId: a.categoryId || null, dimensionProfileId: a.dimensionProfileId || null }));
    if (!fresh.ok) throw new UserError(api.explainFailure(fresh));
    if (fresh.data.hash !== plan.hash) throw new UserError("Something changed since you checked. Check the list of changes again before approving.");
    const cap = fresh.data.steps.some((s) => s.kind === "create") ? "push_products" : "push_quantities";
    const r = await ctx.db((tx) => api.executePush(tx, api.defaultClient(), fresh.data, { confirmHash, categoryId: a.categoryId || null, dimensionProfileId: a.dimensionProfileId || null }));
    await ctx.db((tx) => wn.noteSync(tx, cap, { ok: r.ok, error: r.ok ? null : api.explainFailure(r) }));
    if (!r.ok) throw new UserError(api.explainFailure(r));
    return r.data;
  });
}

// ---------- first upload of a listing file ----------

export async function saveUploadNoteAction(a: { checks: Record<string, boolean>; rejection: string }) {
  const ctx = await requireAdmin();
  const res = await run(() => ctx.db(async (tx) => {
    const log = (await wn.getSetting<{ at: string; checks: Record<string, boolean>; rejection: string | null; by: string }[]>(tx, "whatnot_upload_log")) ?? [];
    log.unshift({ at: new Date().toISOString(), checks: a.checks, rejection: a.rejection.trim().slice(0, 5000) || null, by: ctx.userId });
    await wn.setSetting(tx, "whatnot_upload_log", log.slice(0, 20));
  }));
  revalidatePath("/whatnot");
  return res;
}
