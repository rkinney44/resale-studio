"use server";
// "Add from a file": server actions. Reading and saving logic lives in src/server/inbox.ts; these only check who is
// asking, move files in and out of storage, and refresh the screens.
import { revalidatePath } from "next/cache";
import { can, getCtx } from "@/lib/auth";
import { run, type Result } from "@/lib/action";
import { deleteFile, putFile } from "@/lib/storage";
import { hydrateUploads, idempotencyDone, withIdempotency } from "@/lib/uploads";
import { UserError } from "@/server/core";
import * as I from "@/server/inbox";
import { requireFinWrite } from "../money/_ui/guard";
import { bool, cents, int, str } from "../money/_ui/form";

export type UploadOutcome = { status: "created"; id: string; href: string; reading: string } | { status: "already"; href: string; label: string };
export type QueuedUpload = ({ ok: true } & UploadOutcome) | { ok: false; error: string; retry: boolean; signedOut?: boolean };

const SIGNED_OUT = { ok: false as const, error: "You've been signed out. Sign in again and your waiting files will finish.", retry: true, signedOut: true };

/**
 * Receive one file (from the waiting-work queue, so a bad signal never loses it). The same idempotency key, or the same
 * bytes, never adds a file twice. The file is read straight away; if reading fails the file still lands in the inbox.
 */
export async function uploadInboxAction(fd: FormData): Promise<QueuedUpload> {
  const ctx = await getCtx();
  if (!ctx) return SIGNED_OUT;
  if (!ctx.canFin || !can(ctx, "finance")) return { ok: false, error: "Only the owner or a partner with access to money can add files here.", retry: false };
  let stored: string | null = null, viewStored: string | null = null;
  try {
    await hydrateUploads(fd, ctx.userId);
    const file = fd.get("file");
    if (!(file instanceof File) || file.size === 0) throw new UserError("That file came through empty. Please add it again.");
    if (file.size > I.MAX_FILE_BYTES) throw new UserError("That file is larger than 25 MB. Take the photo with the regular camera setting, or export a smaller file, and try again.");
    const t = I.fileTypeOf(file.type, file.name);
    if (!t) throw new UserError("That kind of file can't be added. Use a photo (JPG, PNG, HEIC, WebP), a PDF, a spreadsheet (CSV, XLSX) or a text file.");
    const data = Buffer.from(await file.arrayBuffer());
    const sha = I.sha256Hex(data);
    const textSha = t.type === "csv" || t.type === "txt" ? I.sha256Hex(new TextDecoder("utf-8").decode(data)) : null;
    const preview = fd.get("preview");
    const aiCopy = preview instanceof File && preview.size > 0 && preview.size < 8_000_000 ? Buffer.from(await preview.arrayBuffer()) : null;
    const idem = str(fd, "idem");

    // a retry of an upload that already went through: answer what the first attempt answered
    if (idem && (await ctx.db((tx) => idempotencyDone(tx, idem, ctx.userId)))) {
      const prior = await ctx.db((tx) => withIdempotency<UploadOutcome | null>(tx, idem, ctx.userId, async () => null));
      if (prior) return { ok: true, ...(prior.status === "created" ? { status: "created", id: prior.id, href: prior.href, reading: "" } : prior) };
    }
    // cheap check first, so a file that is already here is not stored again
    const early = await ctx.db((tx) => I.findAlreadyAdded(tx, sha, textSha));
    if (early) return { ok: true, status: "already", href: early.href, label: early.label };

    const path = I.inboxPath(t.ext);
    await putFile(path, data, t.mime); stored = path;
    const heic = t.mime === "image/heic";
    const viewPath = aiCopy && (heic || data.byteLength > 4_500_000) ? path.replace(/\.[a-z0-9]+$/i, "") + ".view.jpg" : null;
    if (viewPath && aiCopy) { await putFile(viewPath, aiCopy, "image/jpeg"); viewStored = viewPath; }
    const out = await ctx.db((tx) => withIdempotency(tx, idem, ctx.userId, async (): Promise<UploadOutcome & { path?: string }> => {
      const r = await I.registerInboxFile(tx, { storagePath: path, viewPath, filename: file.name, mime: t.mime, bytes: data.byteLength, sha256: sha, textSha, fileType: t.type, userId: ctx.userId });
      return r.status === "created" ? { status: "created", id: r.id, href: `/inbox/${r.id}`, reading: "", path } : { status: "already", href: r.already.href, label: r.already.label };
    }));
    const mine = out.status === "created" && out.path === path;
    if (!mine) { await deleteFile(path).catch(() => {}); if (viewStored) await deleteFile(viewStored).catch(() => {}); stored = viewStored = null; }
    if (out.status === "already") return { ok: true, status: "already", href: out.href, label: out.label };
    let reading = "";
    if (mine) {
      try { reading = (await I.processInboxFile((fn) => ctx.db(fn), out.id, { userId: ctx.userId, aiCopy })).status; }
      catch (e) { console.error("inbox reading failed:", e); reading = "needs_review"; } // the file is in; she can read it again from its page
    }
    revalidatePath("/inbox");
    return { ok: true, status: "created", id: out.id, href: out.href, reading };
  } catch (e) {
    if (stored) await deleteFile(stored).catch(() => {});
    if (viewStored) await deleteFile(viewStored).catch(() => {});
    if (e instanceof UserError) return { ok: false, error: e.message, retry: false };
    if ((e as { code?: string })?.code === "42501") return { ok: false, error: "Your account isn't allowed to add files. Ask the owner if you need access.", retry: false };
    console.error(e);
    return { ok: false, error: "The server had a problem. It will try again by itself.", retry: true };
  }
}

/** "Read it again": replaces the open proposals; anything already saved stays. */
export async function rereadAction(fileId: string): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const out = await I.processInboxFile((fn) => ctx.db(fn), fileId, { userId: ctx.userId });
    return { message: out.status === "failed" ? "It still couldn't be read." : "Read again. Check the suggestions below." };
  });
  revalidatePath(`/inbox/${fileId}`); revalidatePath("/inbox");
  return r;
}

const KINDS = new Set<string>(I.ENTRY_KINDS);
function entryFromForm(fd: FormData): { kind: I.EntryKind; data: I.EntryData } {
  const kind = (str(fd, "kind") ?? "unknown") as I.EntryKind;
  if (!KINDS.has(kind)) throw new UserError("Choose what this is.");
  const lines: I.EntryLine[] = [];
  const n = Math.min(Number(str(fd, "line_count") ?? 0) || 0, 100);
  for (let i = 0; i < n; i++) {
    const description = str(fd, `line_desc_${i}`) ?? "";
    const quantity = int(fd, `line_qty_${i}`, "Line quantity"), price = cents(fd, `line_price_${i}`, "Line price");
    if (description || quantity !== null || price !== null) lines.push({ description, quantity, unit_price_cents: price });
  }
  const basis = str(fd, "cost_basis");
  const dir = str(fd, "direction");
  return {
    kind,
    data: {
      date: str(fd, "date"), counterparty: str(fd, "counterparty"),
      total_cents: cents(fd, "total", "Total"), merchandise_cents: cents(fd, "merchandise", kind === "sale" ? "Sale price" : "Items"),
      shipping_cents: cents(fd, "shipping", "Shipping"), tax_cents: cents(fd, "tax", "Tax"), fees_cents: cents(fd, "fees", "Fees"), discount_cents: cents(fd, "discount", "Discounts"),
      fees_printed: bool(fd, "fees_printed"),
      order_number: str(fd, "order_number"), item_number: str(fd, "item_number"), item_title: str(fd, "item_title"), payment_method: str(fd, "payment_method"),
      direction: dir === "in" || dir === "out" ? dir : null,
      category: str(fd, "category"), channel_id: str(fd, "channel_id"),
      cost_basis: basis === "verified" || basis === "estimated" || basis === "unknown" ? basis : null,
      restock: bool(fd, "restock"), already_sent: bool(fd, "already_sent"), note: str(fd, "note"), period_note: str(fd, "period_note"),
      lines,
    },
  };
}

const MONEY_PATHS = ["/inbox", "/purchases", "/purchases/receipts", "/money", "/money/expenses", "/money/payouts", "/money/owner", "/money/tax", "/money/exceptions", "/sales", "/orders", "/"];

/** "Looks right, save" (intent "save"), then after a duplicate warning "Save anyway" (intent "new") or "It's the same one" (intent "same:<id>"). */
export async function saveEntryAction(fileId: string, entryId: string, fd: FormData): Promise<Result<I.SaveResult>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const intent = str(fd, "intent") ?? "save";
    const decision: I.SaveDecision = intent === "new" ? "new" : intent.startsWith("same:") ? { sameAs: intent.slice(5) } : null;
    const input = entryFromForm(fd);
    return ctx.db((tx) => withIdempotency(tx, str(fd, "idem"), ctx.userId, () => I.saveEntry(tx, entryId, input, ctx.userId, decision)));
  });
  if (r.ok && r.data.status === "saved") { for (const p of MONEY_PATHS) revalidatePath(p); revalidatePath(`/inbox/${fileId}`); }
  return r;
}

export async function rejectEntryAction(fileId: string, entryId: string): Promise<Result<{ message: string }>> {
  const r = await run(async () => { const ctx = await requireFinWrite(); await ctx.db((tx) => I.rejectEntry(tx, entryId, ctx.userId)); return { message: "Okay, that one won't be saved." }; });
  revalidatePath(`/inbox/${fileId}`); revalidatePath("/inbox");
  return r;
}
export async function setAsideAction(fileId: string): Promise<Result<{ message: string }>> {
  const r = await run(async () => { const ctx = await requireFinWrite(); await ctx.db((tx) => I.setAsideFile(tx, fileId, ctx.userId)); return { message: "Set aside. Nothing from it went into your books." }; });
  revalidatePath(`/inbox/${fileId}`); revalidatePath("/inbox");
  return r;
}
export async function bringBackAction(fileId: string): Promise<Result<{ message: string }>> {
  const r = await run(async () => { const ctx = await requireFinWrite(); await ctx.db((tx) => I.bringBackFile(tx, fileId)); return { message: "It's back in Needs a look." }; });
  revalidatePath(`/inbox/${fileId}`); revalidatePath("/inbox");
  return r;
}
export async function addEntryAction(fileId: string): Promise<Result<{ message: string }>> {
  const r = await run(async () => { const ctx = await requireFinWrite(); await ctx.db((tx) => I.addBlankEntry(tx, fileId)); return { message: "Added. Fill it in below." }; });
  revalidatePath(`/inbox/${fileId}`); revalidatePath("/inbox");
  return r;
}
/** For a spreadsheet the app couldn't place: she says what it is. Nothing is written to the books here. */
export async function chooseRouteAction(fileId: string, entryId: string, fd: FormData): Promise<Result<{ message: string }>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    const route = str(fd, "route") as I.SheetRoute | null;
    if (!route || !(route in I.SHEET_ROUTE_LABELS)) throw new UserError("Choose what this spreadsheet is.");
    await ctx.db(async (tx) => {
      const hit = await tx`update inbox_entries set kind = ${I.routeEntryKind(route)}, data = ${tx.json({ route } as never)}, confidence = '{}', source = 'manual'
                           where id = ${entryId} and file_id = ${fileId} and status = 'proposed' returning id`;
      if (!hit.length) throw new UserError("That entry can't be changed any more.");
    });
    return { message: "Okay." };
  });
  revalidatePath(`/inbox/${fileId}`);
  return r;
}
/** Called by the import screen once the existing importer has saved its import. */
export async function completeHandoffAction(fileId: string, entryId: string, route: I.SheetRoute, batchId: string): Promise<Result<I.SaveResult>> {
  const r = await run(async () => {
    const ctx = await requireFinWrite();
    if (!(route in I.SHEET_ROUTE_LABELS)) throw new UserError("That import isn't known.");
    return ctx.db((tx) => I.completeHandoff(tx, entryId, { route, batchId }, ctx.userId));
  });
  // no revalidatePath here on purpose: it would redraw the import screen and hide the importer's own summary.
  // Pages under /inbox are dynamic and fetched fresh on the next visit.
  void fileId;
  return r;
}
