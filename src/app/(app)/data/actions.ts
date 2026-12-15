"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import { randomUUID } from "crypto";
import { fmtDate, fmtDateTime } from "@/lib/time";
import {
  CHUNK_ROWS, FIELDS, IMPORT_KINDS, MAX_BYTES, autoMap, beginImport, dateColumnCheck, errorsCsv, findSameFile, importChunk, parseCsv, rollbackImport, sha256, validateImport,
  type ImportKind, type ImportOptions, type Mapping,
} from "@/server/imports";
import { dataAccess, mayImport } from "./access";
import { asService } from "@/lib/db";
import { hydrateUploads } from "@/lib/uploads";
import {
  backupTokenInfo, createBackupToken, databaseZipReader, knownMissingFiles, revokeBackupToken, startBackup, summarize, verifyDatabase, verifyFileLinks, verifyFiles,
  type Check, type FileEntry,
} from "@/server/backup";
import { appStore } from "@/server/app-store";


function checkKind(kind: string): asserts kind is ImportKind {
  if (!(IMPORT_KINDS as string[]).includes(kind)) throw new UserError("That kind of import doesn't exist.");
}
/** Only the options a browser may set. Whether costs are allowed is decided here from the signed-in person, never from the form. */
function cleanOptions(raw: ImportOptions | undefined, allowCost: boolean): ImportOptions {
  return {
    dateStyle: raw?.dateStyle === "dmy" ? "dmy" : "mdy",
    zeroMeansFree: raw?.zeroMeansFree === true,
    createShelves: raw?.createShelves === true,
    costsAre: raw?.costsAre === "estimated" ? "estimated" : "verified",
    defaultChannelId: typeof raw?.defaultChannelId === "string" && raw.defaultChannelId ? raw.defaultChannelId : null,
    alreadyShipped: raw?.alreadyShipped === true,
    probable: {
      all: raw?.probable?.all === "skip" || raw?.probable?.all === "import" ? raw.probable.all : null,
      rows: Object.fromEntries(Object.entries(raw?.probable?.rows ?? {}).filter(([k, v]) => /^\d{1,7}$/.test(k) && (v === "skip" || v === "import")).slice(0, 5000)) as Record<string, "skip" | "import">,
    },
    allowCost,
  };
}
function cleanMapping(kind: ImportKind, raw: Mapping, allowCost: boolean): Mapping {
  const out: Mapping = {};
  for (const f of FIELDS[kind]) { const v = raw?.[f.key]; if (typeof v === "string" && v && (allowCost || f.key !== "cost")) out[f.key] = v; }
  return out;
}

// The spreadsheet is sent once and kept in private temporary storage; every later step refers to it by id.
// That keeps each request small (the host refuses request bodies over about 4.5 MB) and lets a large import run in steps.
const importFile = (userId: string, fileId: string) => {
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(fileId)) throw new UserError("Choose the file again.");
  return `tmp/imports/${userId}/${fileId}.csv`;
};
async function readImportFile(userId: string, fileId: string): Promise<string> {
  try { return new TextDecoder().decode(await appStore().read(importFile(userId, fileId))); }
  catch { throw new UserError("That file is no longer waiting on the server. Choose it again."); }
}

/**
 * Step 1: receive the file, show the first rows, and guess the columns. Changes no records.
 * Call prepareUploads(fd) in the browser first: files over 3 MB travel straight to private storage and arrive here as a ticket.
 */
export async function previewImport(kind: string, fd: FormData) {
  const ctx = await requireUser();
  return run(async () => {
    checkKind(kind);
    if (!mayImport(ctx, kind)) throw new UserError("Your account isn't set up to import this.");
    await hydrateUploads(fd, ctx.userId);
    const file = fd.get("file");
    if (!(file instanceof File) || !file.size) throw new UserError("Choose a CSV file.");
    if (file.size > MAX_BYTES) throw new UserError("That file is larger than 25 MB. Split it into smaller files and import them one at a time.");
    const text = await file.text();
    const allowCost = dataAccess(ctx).cost;
    const parsed = parseCsv(text);
    const store = appStore();
    // yesterday's leftovers from this person are cleared out; a file is also removed as soon as its import finishes
    const old = (await store.list(`tmp/imports/${ctx.userId}`)).map((f) => f.path);
    if (old.length) await store.remove(old).catch(() => {});
    const fileId = randomUUID();
    await store.write(importFile(ctx.userId, fileId), new TextEncoder().encode(text), "text/csv");
    const dates: Record<string, ReturnType<typeof dateColumnCheck>> = {};
    for (const h of parsed.headers) { const c = dateColumnCheck(parsed.rows.map((r) => r.cells[h])); if (c.total) dates[h] = c; }
    const sameFile = await ctx.db((tx) => findSameFile(tx, kind, sha256(text)));
    return {
      fileId, filename: file.name, headers: parsed.headers, total: parsed.rows.length, problems: parsed.problems,
      sample: parsed.rows.slice(0, 5).map((r) => ({ row: r.row, cells: r.cells })),
      mapping: autoMap(kind, parsed.headers, allowCost), dates, steps: Math.ceil(parsed.rows.length / CHUNK_ROWS),
      sameFile: sameFile.map((s) => ({ id: s.id, when: fmtDate(s.created_at), imported: s.rows_imported })),
    };
  });
}

/** Step 2: check every row against the chosen columns. Changes nothing. */
export async function checkImport(kind: string, fileId: string, mapping: Mapping, options: ImportOptions) {
  const ctx = await requireUser();
  return run(async () => {
    checkKind(kind);
    if (!mayImport(ctx, kind)) throw new UserError("Your account isn't set up to import this.");
    const allowCost = dataAccess(ctx).cost;
    const parsed = parseCsv(await readImportFile(ctx.userId, fileId));
    const result = await ctx.db((tx) => validateImport(tx, kind, parsed, cleanMapping(kind, mapping, allowCost), cleanOptions(options, allowCost)));
    // the screen needs the first problems, not thousands of them; the download has them all
    return { ...result, errors: result.errors.slice(0, 200), errorCsv: result.errors.length ? errorsCsv(result.errors, parsed) : null };
  });
}

/** Step 3: start the import. Creates its record and brings in nothing yet: continueImport does the rows, a step at a time. */
export async function runImport(kind: string, fileId: string, filename: string, mapping: Mapping, options: ImportOptions) {
  const ctx = await requireUser();
  return run(async () => {
    checkKind(kind);
    if (!mayImport(ctx, kind)) throw new UserError("Your account isn't set up to import this.");
    const allowCost = dataAccess(ctx).cost;
    const text = await readImportFile(ctx.userId, fileId);
    const parsed = parseCsv(text);
    return ctx.db((tx) => beginImport(tx, kind, { parsed, mapping: cleanMapping(kind, mapping, allowCost), opts: cleanOptions(options, allowCost), filename: filename.slice(0, 200), sha256: sha256(text), userId: ctx.userId }));
  });
}

/**
 * Step 4, repeated until done: bring in the next rows. Each call is one transaction, so a step either lands whole or
 * not at all, and the import's record says exactly how far it got. If the page is closed partway, the import shows as
 * unfinished in the history, where it can be rolled back as one.
 */
export async function continueImport(kind: string, fileId: string, batchId: string) {
  const ctx = await requireUser();
  const res = await run(async () => {
    checkKind(kind);
    if (!mayImport(ctx, kind)) throw new UserError("Your account isn't set up to import this.");
    const text = await readImportFile(ctx.userId, fileId);
    const parsed = parseCsv(text);
    const r = await ctx.db((tx) => importChunk(tx, kind, { batchId, parsed, sha256: sha256(text), userId: ctx.userId, maxRows: CHUNK_ROWS, budgetMs: 40_000 }));
    if (!r.done) return { ...r, errors: [] as typeof r.errors, errorCsv: null as string | null };
    await appStore().remove([importFile(ctx.userId, fileId)]).catch(() => {});
    return { ...r, errors: r.errors.slice(0, 200), errorCsv: r.errors.length ? errorsCsv(r.errors, parsed) : null };
  });
  if (res.ok && res.data.done) revalidatePath("/", "layout");
  return res;
}

export async function rollbackAction(batchId: string) {
  const ctx = await requireUser();
  const res = await run(async () => {
    if (!dataAccess(ctx).rollback) throw new UserError("Only the owner or a partner can roll back an import.");
    return ctx.db((tx) => rollbackImport(tx, batchId));
  });
  revalidatePath("/", "layout");
  return res;
}

// ---------- full backup (owner only) ----------

async function requireOwner() {
  const ctx = await requireUser();
  if (!(ctx.profile.role === "owner" && ctx.canFin)) throw new UserError("Only the owner can make or check a full backup.");
  return ctx;
}

/** Look at every stored file and plan the parts of a new full backup. Downloads nothing by itself. */
export async function startBackupAction() {
  const res = await run(async () => {
    const ctx = await requireOwner();
    const store = appStore();
    const r = await asService((tx) => startBackup(tx, store, { userId: ctx.userId, via: "owner" }));
    return { id: r.id, parts: r.parts };
  });
  revalidatePath("/data");
  return res;
}

/** Make a new off-site backup token. It is returned once, here, and only its fingerprint is stored. Replaces any earlier token. */
export async function createTokenAction() {
  const res = await run(async () => {
    const ctx = await requireOwner();
    return (await ctx.db((tx) => createBackupToken(tx, ctx.userId))).token;
  });
  revalidatePath("/data");
  return res;
}
export async function revokeTokenAction() {
  const res = await run(async () => { const ctx = await requireOwner(); await ctx.db((tx) => revokeBackupToken(tx)); return "The token is turned off. Anything still using it will be refused."; });
  revalidatePath("/data");
  return res;
}
export async function tokenInfoAction() {
  return run(async () => { const ctx = await requireOwner(); return ctx.db((tx) => backupTokenInfo(tx)); });
}

const checkListPath = (userId: string) => `tmp/backup-check/${userId}.ndjson`;
const FILES_PER_STEP = 40;

/**
 * "Check my backup", step 1: compare this site's database with an uploaded database part (and, when given, the files
 * manifest that came with it). The list of stored files to check is kept for step 2.
 */
export async function checkBackupAction(fd: FormData) {
  return run(async () => {
    const ctx = await requireOwner();
    await hydrateUploads(fd, ctx.userId);
    const part = fd.get("database"), list = fd.get("files");
    if (!(part instanceof File) || !part.size) throw new UserError("Choose the database part of your backup (the zip whose name ends in -database.zip).");
    let reader;
    try { reader = databaseZipReader(new Uint8Array(await part.arrayBuffer()), list instanceof File && list.size ? await list.text() : undefined); }
    catch { throw new UserError("That file isn't a complete backup zip. If it was cut off while downloading, download that part again."); }
    try {
      let manifest;
      try { manifest = await reader.manifest(); } catch { throw new UserError("That zip isn't the database part of a full backup. Choose the one whose name ends in -database.zip."); }
      if (manifest.kind !== "full-backup") throw new UserError("That zip isn't the database part of a full backup.");
      const store = appStore();
      const files = await reader.files();
      const checks: Check[] = await asService(async (tx) => {
        await tx`set transaction isolation level repeatable read, read only`;
        return [...(await verifyDatabase(tx, reader)), await verifyFileLinks(tx, store, files, await knownMissingFiles(reader))];
      });
      await store.write(checkListPath(ctx.userId), new TextEncoder().encode(files.map((f) => JSON.stringify(f)).join("\n")), "application/x-ndjson");
      return { report: summarize(checks), madeAt: fmtDateTime(manifest.created_at), files: files.length, hasChecksums: files.every((f) => f.sha256 || f.missing) };
    } finally { reader.close(); }
  });
}

/** "Check my backup", step 2, called repeatedly: read the next few stored files and compare each with the backup's checksum. */
export async function checkBackupFilesAction(offset: number) {
  return run(async () => {
    const ctx = await requireOwner();
    const store = appStore();
    let text: string;
    try { text = new TextDecoder().decode(await store.read(checkListPath(ctx.userId))); } catch { throw new UserError("Start the check again: the list of files to check has expired."); }
    const all = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as FileEntry);
    const from = Math.max(0, Math.floor(Number(offset) || 0));
    const r = await verifyFiles(store, all.slice(from, from + FILES_PER_STEP));
    const next = Math.min(all.length, from + FILES_PER_STEP);
    if (next >= all.length) await store.remove([checkListPath(ctx.userId)]).catch(() => {});
    return { next, total: all.length, done: next >= all.length, checked: r.checked, bytes: r.bytes, differences: r.differences };
  });
}
