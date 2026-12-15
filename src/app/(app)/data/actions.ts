"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { UserError } from "@/server/core";
import {
  FIELDS, IMPORT_KINDS, autoMap, commitImport, dateColumnCheck, errorsCsv, findSameFile, parseCsv, rollbackImport, sha256, validateImport,
  type ImportKind, type ImportOptions, type Mapping,
} from "@/server/imports";
import { dataAccess, mayImport } from "./access";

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
    allowCost,
  };
}
function cleanMapping(kind: ImportKind, raw: Mapping, allowCost: boolean): Mapping {
  const out: Mapping = {};
  for (const f of FIELDS[kind]) { const v = raw?.[f.key]; if (typeof v === "string" && v && (allowCost || f.key !== "cost")) out[f.key] = v; }
  return out;
}

/** Step 1: read the file, show the first rows, and guess the columns. Changes nothing. */
export async function previewImport(kind: string, text: string, filename: string) {
  const ctx = await requireUser();
  return run(async () => {
    checkKind(kind);
    if (!mayImport(ctx, kind)) throw new UserError("Your account isn't set up to import this.");
    const allowCost = dataAccess(ctx).cost;
    const parsed = parseCsv(text);
    const dates: Record<string, ReturnType<typeof dateColumnCheck>> = {};
    for (const h of parsed.headers) { const c = dateColumnCheck(parsed.rows.map((r) => r.cells[h])); if (c.total) dates[h] = c; }
    const sameFile = await ctx.db((tx) => findSameFile(tx, kind, sha256(text)));
    return {
      filename, headers: parsed.headers, total: parsed.rows.length, problems: parsed.problems,
      sample: parsed.rows.slice(0, 5).map((r) => ({ row: r.row, cells: r.cells })),
      mapping: autoMap(kind, parsed.headers, allowCost), dates,
      sameFile: sameFile.map((s) => ({ id: s.id, when: s.created_at.toISOString(), imported: s.rows_imported })),
    };
  });
}

/** Step 2: check every row against the chosen columns. Changes nothing. */
export async function checkImport(kind: string, text: string, mapping: Mapping, options: ImportOptions) {
  const ctx = await requireUser();
  return run(async () => {
    checkKind(kind);
    if (!mayImport(ctx, kind)) throw new UserError("Your account isn't set up to import this.");
    const allowCost = dataAccess(ctx).cost;
    const parsed = parseCsv(text);
    const result = await ctx.db((tx) => validateImport(tx, kind, parsed, cleanMapping(kind, mapping, allowCost), cleanOptions(options, allowCost)));
    return { ...result, errorCsv: result.errors.length ? errorsCsv(result.errors, parsed) : null };
  });
}

/** Step 3: import the good rows. */
export async function runImport(kind: string, text: string, filename: string, mapping: Mapping, options: ImportOptions) {
  const ctx = await requireUser();
  const res = await run(async () => {
    checkKind(kind);
    if (!mayImport(ctx, kind)) throw new UserError("Your account isn't set up to import this.");
    const allowCost = dataAccess(ctx).cost;
    const parsed = parseCsv(text);
    const result = await ctx.db((tx) => commitImport(tx, kind, {
      parsed, mapping: cleanMapping(kind, mapping, allowCost), opts: cleanOptions(options, allowCost), filename: filename.slice(0, 200), sha256: sha256(text), userId: ctx.userId,
    }));
    return { ...result, errorCsv: result.errors.length ? errorsCsv(result.errors, parsed) : null };
  });
  revalidatePath("/", "layout");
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
