// Label printing: print-ready PDFs (pdf-lib) with real barcodes (bwip-js), plus a CSV for label software.
// Labels never carry cost: nothing in this file reads a financial table. Purchase numbers come from the
// money-free `lot_labels` view. No Next.js imports here, so tests call these functions directly.
import bwipjs from "bwip-js/node";
import Papa from "papaparse";
import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import type { Tx } from "@/lib/db";
import { classifyScan, locationPayload } from "@/lib/codes";
import { fmtDate } from "@/lib/time";
import { UserError, reserveLabels } from "@/server/core";
import { normalizeBatchCode, recordBatch, type BatchRow } from "@/server/intake";
export { normalizeBatchCode, recordBatch, type BatchRow };

// ---------- formats ----------

export type LabelFormat = "dk1209" | "thermal2x1" | "rollo4x6" | "letter30" | "hangtag";
export type Symbology = "code128" | "qr";
export type LabelSettings = { format: LabelFormat; symbology: Symbology };

const MM = 72 / 25.4;
const IN = 72;

type Sheet = {
  pageW: number; pageH: number;       // points
  cols: number; rows: number;
  cellW: number; cellH: number;
  originX: number; originTop: number; // left edge of first cell, distance from page top to first cell
  pitchX: number; pitchY: number;
  padX: number; padY: number;         // keep-clear zone inside each label
  dpi: number;                        // the printer's dot pitch, used to size bars to whole dots
};

export const FORMATS: Record<LabelFormat, { name: string; paper: string; printer: string; sheet: Sheet; locationSheet?: Sheet }> = {
  dk1209: {
    name: "Brother small label (DK-1209)", paper: "62 mm x 29 mm", printer: "Brother QL-800 series",
    sheet: { pageW: 62 * MM, pageH: 29 * MM, cols: 1, rows: 1, cellW: 62 * MM, cellH: 29 * MM, originX: 0, originTop: 0, pitchX: 0, pitchY: 0, padX: 6, padY: 9, dpi: 300 },
  },
  thermal2x1: {
    name: "2 x 1 inch thermal label", paper: "2 in x 1 in", printer: "Any 2 x 1 inch thermal label printer",
    sheet: { pageW: 2 * IN, pageH: 1 * IN, cols: 1, rows: 1, cellW: 2 * IN, cellH: 1 * IN, originX: 0, originTop: 0, pitchX: 0, pitchY: 0, padX: 5, padY: 4, dpi: 203 },
  },
  rollo4x6: {
    name: "Rollo 4 x 6 inch (several small labels per sheet)", paper: "4 in x 6 in", printer: "Rollo or any 4 x 6 inch shipping label printer",
    sheet: { pageW: 4 * IN, pageH: 6 * IN, cols: 2, rows: 6, cellW: 2 * IN, cellH: 1 * IN, originX: 0, originTop: 0, pitchX: 2 * IN, pitchY: 1 * IN, padX: 7, padY: 5, dpi: 203 },
    locationSheet: { pageW: 4 * IN, pageH: 6 * IN, cols: 1, rows: 3, cellW: 4 * IN, cellH: 2 * IN, originX: 0, originTop: 0, pitchX: 4 * IN, pitchY: 2 * IN, padX: 12, padY: 10, dpi: 203 },
  },
  letter30: {
    name: "Letter sheet, 30 labels (Avery 5160 style)", paper: "US Letter, 8.5 in x 11 in", printer: "Any regular printer",
    sheet: { pageW: 8.5 * IN, pageH: 11 * IN, cols: 3, rows: 10, cellW: 2.625 * IN, cellH: 1 * IN, originX: 0.1875 * IN, originTop: 0.5 * IN, pitchX: 2.75 * IN, pitchY: 1 * IN, padX: 9, padY: 5, dpi: 300 },
  },
  hangtag: {
    name: "Garment hangtag", paper: "2 in x 3.5 in", printer: "Card stock or tag stock, cut to size",
    sheet: { pageW: 2 * IN, pageH: 3.5 * IN, cols: 1, rows: 1, cellW: 2 * IN, cellH: 3.5 * IN, originX: 0, originTop: 0, pitchX: 0, pitchY: 0, padX: 8, padY: 8, dpi: 300 },
  },
};
export const ITEM_FORMATS: LabelFormat[] = ["dk1209", "thermal2x1", "rollo4x6", "letter30", "hangtag"];
export const STICKER_FORMATS: LabelFormat[] = ["dk1209", "thermal2x1", "rollo4x6", "letter30"];

export function isFormat(v: unknown): v is LabelFormat { return typeof v === "string" && v in FORMATS; }
export function isSymbology(v: unknown): v is Symbology { return v === "code128" || v === "qr"; }

/** The most labels put into one PDF file. Bigger jobs are split into parts. */
export const MAX_LABELS = 1000;
/** How many labels go into each part when a job is split ("Part 1 of 4"). Small enough to open quickly on a phone. */
export const PART_SIZE = 500;
/** The most labels one print job, batch or roll can hold. */
export const MAX_JOB_LABELS = 5000;

export type Part = { part: number; of: number; from: number; to: number; count: number };
/** Split a job of `total` labels into parts of at most `size`. */
export function partsFor(total: number, size = PART_SIZE): Part[] {
  const of = Math.max(1, Math.ceil(total / size));
  return Array.from({ length: of }, (_, i) => ({ part: i + 1, of, from: i * size, to: Math.min(total, (i + 1) * size), count: Math.min(total, (i + 1) * size) - i * size }));
}

// ---------- barcodes ----------

/** Narrowest bar we are willing to print, in mm. Below this, handheld scanners and phone cameras get unreliable. */
export const MIN_MODULE_MM = 0.25;
const MIN_QR_MODULE_MM = 0.33;
const C128_QUIET = 10; // quiet zone on each side, in modules
const QR_QUIET = 4;

export type Barcode = {
  symbology: Symbology; text: string; png: Buffer;
  widthPt: number; heightPt: number;      // size of the dark pattern itself (quiet zone is extra, kept clear by the layout)
  quietPt: number;                         // clear space needed on each side
  moduleMm: number; modules: number;
};

function code128Modules(text: string): number {
  const r = bwipjs.raw("code128", text, {}) as unknown as { sbs: number[] }[];
  return r[0].sbs.reduce((a, b) => a + b, 0);
}
function qrModules(text: string): number {
  const r = bwipjs.raw("qrcode", text, { eclevel: "M" } as never) as unknown as { pixx: number }[];
  return r[0].pixx;
}

/** How wide one bar would print if this text were a Code 128 squeezed into `widthPt` on a `dpi` printer. 0 = doesn't fit at all. */
export function code128ModuleMm(text: string, widthPt: number, dpi: number): number {
  const dots = Math.floor((widthPt / 72) * dpi + 1e-6);
  const per = Math.floor(dots / (code128Modules(text) + 2 * C128_QUIET));
  return (per / dpi) * 25.4;
}

/** Code 128 when its bars would print wide enough in this width, otherwise QR. */
export function chooseSymbology(want: Symbology, text: string, widthPt: number, dpi: number): Symbology {
  return want === "code128" && code128ModuleMm(text, widthPt, dpi) + 1e-3 >= MIN_MODULE_MM ? "code128" : "qr";
}

/**
 * Make a barcode that fits the given space. Bars are sized to a whole number of printer dots so edges stay crisp.
 * Asked for Code 128 but the bars would come out too thin to scan? It switches to a QR code on its own.
 */
export async function makeBarcode(want: Symbology, text: string, space: { w: number; h: number }, dpi: number): Promise<Barcode> {
  if (!/^[\x20-\x7e]+$/.test(text)) throw new UserError(`"${text}" has characters a barcode can't hold.`);
  if (want === "code128") {
    const modules = code128Modules(text);
    const dots = Math.floor((space.w / 72) * dpi + 1e-6);
    const per = Math.floor(dots / (modules + 2 * C128_QUIET));
    const moduleMm = (per / dpi) * 25.4;
    if (moduleMm + 1e-3 >= MIN_MODULE_MM) {
      const png = await bwipjs.toBuffer({ bcid: "code128", text, scaleX: per, scaleY: 1, height: 8, includetext: false, backgroundcolor: "FFFFFF" });
      return { symbology: "code128", text, png, widthPt: (modules * per / dpi) * 72, heightPt: space.h, quietPt: (C128_QUIET * per / dpi) * 72, moduleMm, modules };
    }
  }
  const modules = qrModules(text);
  const side = Math.min(space.w, space.h);
  const dots = Math.floor((side / 72) * dpi + 1e-6);
  const per = Math.floor(dots / (modules + 2 * QR_QUIET));
  const moduleMm = (per / dpi) * 25.4;
  if (moduleMm + 1e-3 < MIN_QR_MODULE_MM) throw new UserError("That label is too small to hold a scannable code. Pick a larger label size.");
  const png = await bwipjs.toBuffer({ bcid: "qrcode", text, scaleX: 2, scaleY: 2, eclevel: "M", backgroundcolor: "FFFFFF" } as never);
  const size = (modules * per / dpi) * 72;
  return { symbology: "qr", text, png, widthPt: size, heightPt: size, quietPt: (QR_QUIET * per / dpi) * 72, moduleMm, modules };
}

// ---------- what goes on a label ----------

export type ItemLabel = { kind: "item"; code: string; name: string | null; size: string | null; color: string | null; purchase: string | null; blank?: boolean };
export type LocationLabel = { kind: "location"; code: string; name: string | null };
export type ShowLabel = { kind: "show"; number: number; code: string; name: string | null };
/** A label for a box or bag of one purchase. Supplier, date and piece count only: never what was paid. */
export type LotLabel = { kind: "lot"; code: string; supplier: string | null; date: string | null; count: number | null };
export type TestLabel = { kind: "test" };
export type Label = ItemLabel | LocationLabel | ShowLabel | LotLabel | TestLabel;

export type RenderResult = {
  pdf: Uint8Array; pages: number; labels: number;
  /** what each barcode says, in print order */
  payloads: string[];
  symbologies: Symbology[];
  /** every piece of text drawn, for checking what does and doesn't get printed */
  texts: string[];
  /** thinnest bar across all barcodes, in mm */
  minModuleMm: number;
  page: { widthPt: number; heightPt: number };
};

type Box = { x: number; top: number; w: number; h: number }; // top = distance from page top
type Pen = {
  page: PDFPage; pageH: number; regular: PDFFont; bold: PDFFont; texts: string[];
  embed: (b: Barcode) => Promise<PDFImage>;
};

const BLACK = rgb(0, 0, 0);

// Letters the label font has no shape for and that don't come apart into a base letter plus an accent.
const PLAIN: Record<string, string> = {
  "\u0141": "L", "\u0142": "l", "\u0110": "D", "\u0111": "d", "\u0131": "i", "\u0130": "I", "\u0126": "H", "\u0127": "h",
  "\u0166": "T", "\u0167": "t", "\u014a": "N", "\u014b": "n", "\u0138": "k", "\u017f": "s", "\u1e9e": "SS", "\u0132": "IJ", "\u0133": "ij",
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2015": "-", "\u2212": "-", "\u2032": "'", "\u2033": '"', "\u00a0": " ", "\u2009": " ", "\u202f": " ",
};
/**
 * Make text printable in the label font (Helvetica, Western "WinAnsi" characters). Nothing is dropped silently:
 * accented letters the font lacks lose only the accent ("\u0141\u00f3d\u017a" prints as "L\u00f3dz"), and anything with no plain
 * equivalent (emoji, Chinese, Japanese, Korean, Cyrillic and so on) prints as one "?" so a person can see something is missing.
 * Barcodes are never affected: they carry only item numbers and bin codes.
 */
export function printable(font: PDFFont, s: string): string {
  const set = cleanSets.get(font) ?? new Set(font.getCharacterSet());
  cleanSets.set(font, set);
  let out = "";
  for (const ch of s.normalize("NFC").replace(/\s+/g, " ").trim()) {
    const cp = ch.codePointAt(0)!;
    if (set.has(cp)) { out += ch; continue; }
    // joiners, variation selectors, skin tones and stray accents belong to the character before them
    if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1f3fb && cp <= 0x1f3ff) || /\p{M}/u.test(ch)) continue;
    if (PLAIN[ch] !== undefined) { out += PLAIN[ch]; continue; }
    const base = [...ch.normalize("NFKD")].filter((c) => !/\p{M}/u.test(c)).join("");
    if (base && [...base].every((c) => set.has(c.codePointAt(0)!))) { out += base; continue; }
    if (!out.endsWith("?")) out += "?";
  }
  return out.replace(/ {2,}/g, " ").trim();
}
/** How many characters of this text would print as "?" on a label. 0 means it prints as typed (apart from accents). */
export function unprintableCount(s: string): number {
  let n = 0;
  for (const ch of s.normalize("NFC")) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0xff || PLAIN[ch] !== undefined || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || /\p{M}/u.test(ch)) continue;
    if (/[\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc\u2013\u2014\u2018-\u201e\u2020-\u2022\u2026\u2030\u2039\u203a\u20ac\u2122]/.test(ch)) continue;
    const base = [...ch.normalize("NFKD")].filter((c) => !/\p{M}/u.test(c)).join("");
    if (base && [...base].every((c) => c.codePointAt(0)! <= 0x7e)) continue;
    n++;
  }
  return n;
}
const clean = printable;
const cleanSets = new WeakMap<PDFFont, Set<number>>();

/** Shorten text so it fits a width, ending with "..." when cut. */
export function fitText(font: PDFFont, text: string, size: number, maxW: number): string {
  const s = clean(font, text);
  if (font.widthOfTextAtSize(s, size) <= maxW) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (font.widthOfTextAtSize(s.slice(0, mid).trimEnd() + "...", size) <= maxW) lo = mid; else hi = mid - 1;
  }
  return lo > 0 ? s.slice(0, lo).trimEnd() + "..." : "";
}
function shrinkToFit(font: PDFFont, text: string, maxSize: number, minSize: number, maxW: number): number {
  let size = maxSize;
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxW) size -= 0.5;
  return size;
}

function text(pen: Pen, s: string, x: number, top: number, size: number, font: PDFFont, opts: { align?: "left" | "center" | "right"; w?: number } = {}) {
  if (!s) return;
  const width = font.widthOfTextAtSize(s, size);
  let dx = x;
  if (opts.align === "center" && opts.w !== undefined) dx = x + (opts.w - width) / 2;
  if (opts.align === "right" && opts.w !== undefined) dx = x + opts.w - width;
  // `top` is the top of the text line; baseline sits about 0.76 of the size below it
  pen.page.drawText(s, { x: dx, y: pen.pageH - top - size * 0.76, size, font, color: BLACK });
  pen.texts.push(s);
}

async function bars(pen: Pen, b: Barcode, x: number, top: number, h: number, w: number) {
  const img = await pen.embed(b);
  const height = b.symbology === "qr" ? b.heightPt : h;
  const dx = x + (w - b.widthPt) / 2;
  pen.page.drawImage(img, { x: dx, y: pen.pageH - top - height, width: b.widthPt, height });
}

function inner(cell: Box, sheet: Sheet): Box {
  return { x: cell.x + sheet.padX, top: cell.top + sheet.padY, w: cell.w - 2 * sheet.padX, h: cell.h - 2 * sheet.padY };
}

function detailLine(l: ItemLabel): string {
  return [l.color, l.purchase ? `Purchase ${l.purchase}` : null].filter(Boolean).join("  |  ");
}

async function drawItem(pen: Pen, l: ItemLabel, cell: Box, sheet: Sheet, want: Symbology): Promise<Barcode> {
  const b = inner(cell, sheet);
  const codeSize = Math.min(14, b.h * 0.22);
  const nameSize = Math.min(7.5, b.h * 0.125), smallSize = Math.min(6.5, b.h * 0.11);
  const textRows = l.blank ? 12 : nameSize + 1.5 + smallSize;
  const barH = b.h - codeSize - 2.5 - textRows - 2.5;
  const sizeText = l.size ? fitText(pen.bold, l.size, codeSize, b.w * 0.4) : "";

  if (chooseSymbology(want, l.code, b.w, sheet.dpi) === "code128") {
    const bc = await makeBarcode("code128", l.code, { w: b.w, h: Math.max(barH, 10) }, sheet.dpi);
    text(pen, l.code, b.x, b.top, codeSize, pen.bold);
    if (sizeText) text(pen, sizeText, b.x, b.top, codeSize, pen.bold, { align: "right", w: b.w });
    await bars(pen, bc, b.x, b.top + codeSize + 2.5, barH, b.w);
    const y = b.top + codeSize + 2.5 + barH + 2.5;
    if (l.blank) writeIn(pen, b.x, y + 10, b.w);
    else {
      text(pen, fitText(pen.regular, l.name ?? "", nameSize, b.w), b.x, y, nameSize, pen.regular);
      text(pen, fitText(pen.regular, detailLine(l), smallSize, b.w), b.x, y + nameSize + 1.5, smallSize, pen.regular);
    }
    return bc;
  }
  // QR: square code on the left, words on the right
  const qr = await makeBarcode("qr", l.code, { w: b.h, h: b.h }, sheet.dpi);
  const side = qr.widthPt + 2 * qr.quietPt;
  await bars(pen, qr, b.x, b.top + (b.h - qr.heightPt) / 2, qr.heightPt, side);
  const tx = b.x + side + 3, tw = b.w - side - 3;
  const cs = shrinkToFit(pen.bold, l.code, Math.min(13, b.h * 0.2), 7, tw);
  text(pen, l.code, tx, b.top, cs, pen.bold);
  let y = b.top + cs + 3;
  if (l.blank) { writeIn(pen, tx, b.top + b.h - 4, tw); return qr; }
  text(pen, fitText(pen.regular, l.name ?? "", nameSize, tw), tx, y, nameSize, pen.regular); y += nameSize + 3;
  if (l.size) { const ss = Math.min(11, b.h * 0.18); text(pen, fitText(pen.bold, `Size ${l.size}`, ss, tw), tx, y, ss, pen.bold); y += ss + 2.5; }
  if (l.color) { text(pen, fitText(pen.regular, l.color, smallSize, tw), tx, y, smallSize, pen.regular); y += smallSize + 1.5; }
  if (l.purchase && y + smallSize <= b.top + b.h) text(pen, fitText(pen.regular, `Purchase ${l.purchase}`, smallSize, tw), tx, y, smallSize, pen.regular);
  return qr;
}

function writeIn(pen: Pen, x: number, top: number, w: number) {
  pen.page.drawLine({ start: { x, y: pen.pageH - top }, end: { x: x + w, y: pen.pageH - top }, thickness: 0.6, color: BLACK });
}

async function drawHangtag(pen: Pen, l: ItemLabel, cell: Box, sheet: Sheet, want: Symbology): Promise<Barcode> {
  const b = inner(cell, sheet);
  // punch guide for the string hole
  pen.page.drawCircle({ x: cell.x + cell.w / 2, y: pen.pageH - (cell.top + 16), size: 4.5, borderColor: BLACK, borderWidth: 0.5 });
  let y = cell.top + 34;
  const words = clean(pen.bold, l.name ?? "").split(" ");
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (pen.bold.widthOfTextAtSize(next, 10) <= b.w || !cur) cur = next; else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  if (lines.length > 2) { lines[1] = `${lines[1]} ${lines.slice(2).join(" ")}`; lines.length = 2; }
  for (const line of lines) { text(pen, fitText(pen.bold, line, 10, b.w), b.x, y, 10, pen.bold, { align: "center", w: b.w }); y += 13; }
  y += 6;
  if (l.size) {
    const s = clean(pen.bold, l.size), ss = shrinkToFit(pen.bold, s, 30, 12, b.w);
    text(pen, fitText(pen.bold, s, ss, b.w), b.x, y, ss, pen.bold, { align: "center", w: b.w }); y += ss + 6;
  }
  if (l.color) { text(pen, fitText(pen.regular, l.color, 9, b.w), b.x, y, 9, pen.regular, { align: "center", w: b.w }); y += 13; }
  if (l.blank) writeIn(pen, b.x + 8, y + 16, b.w - 16);

  const bottom = cell.top + cell.h - sheet.padY;
  const purchaseH = l.purchase ? 9 : 0;
  const codeTop = bottom - purchaseH - 13;
  const bc = await makeBarcode(chooseSymbology(want, l.code, b.w, sheet.dpi), l.code, { w: b.w, h: 60 }, sheet.dpi);
  const barH = bc.symbology === "qr" ? bc.heightPt : 34;
  await bars(pen, bc, b.x, codeTop - 4 - barH, barH, b.w);
  text(pen, l.code, b.x, codeTop, 11, pen.bold, { align: "center", w: b.w });
  if (l.purchase) text(pen, fitText(pen.regular, `Purchase ${l.purchase}`, 6.5, b.w), b.x, bottom - 7, 6.5, pen.regular, { align: "center", w: b.w });
  return bc;
}

async function drawLocation(pen: Pen, l: LocationLabel, cell: Box, sheet: Sheet, want: Symbology): Promise<Barcode> {
  const b = inner(cell, sheet);
  const payload = locationPayload(l.code);
  const code = clean(pen.bold, l.code.toUpperCase());
  const nameSize = l.name ? Math.min(9, b.h * 0.12) : 0;
  if (chooseSymbology(want, payload, b.w, sheet.dpi) === "code128") {
    const bc = await makeBarcode("code128", payload, { w: b.w, h: b.h * 0.4 }, sheet.dpi);
    const barH = Math.max(14, b.h * 0.34);
    const bigMax = b.h - barH - 3 - (nameSize ? nameSize + 2 : 0);
    const big = shrinkToFit(pen.bold, code, Math.min(bigMax / 0.8, 72), 8, b.w);
    text(pen, code, b.x, b.top, big, pen.bold, { align: "center", w: b.w });
    let y = b.top + big * 0.86 + 1;
    if (l.name) { text(pen, fitText(pen.regular, l.name, nameSize, b.w), b.x, y, nameSize, pen.regular, { align: "center", w: b.w }); y += nameSize + 2; }
    const room = b.top + b.h - y;
    await bars(pen, bc, b.x, b.top + b.h - Math.min(barH, room), Math.min(barH, room), b.w);
    return bc;
  }
  const qr = await makeBarcode("qr", payload, { w: b.h, h: b.h }, sheet.dpi);
  const side = qr.widthPt + 2 * qr.quietPt;
  await bars(pen, qr, b.x, b.top + (b.h - qr.heightPt) / 2, qr.heightPt, side);
  const tx = b.x + side + 4, tw = b.w - side - 4;
  const big = shrinkToFit(pen.bold, code, Math.min(b.h * 0.6, 72), 7, tw);
  const blockH = big * 0.86 + (l.name ? nameSize + 3 : 0);
  const y = b.top + (b.h - blockH) / 2;
  text(pen, code, tx, y, big, pen.bold, { align: "center", w: tw });
  if (l.name) text(pen, fitText(pen.regular, l.name, nameSize, tw), tx, y + big * 0.86 + 3, nameSize, pen.regular, { align: "center", w: tw });
  return qr;
}

async function drawShow(pen: Pen, l: ShowLabel, cell: Box, sheet: Sheet, want: Symbology): Promise<Barcode> {
  const b = inner(cell, sheet);
  const num = String(l.number);
  if (chooseSymbology(want, l.code, b.w, sheet.dpi) === "code128") {
    const bc = await makeBarcode("code128", l.code, { w: b.w, h: b.h * 0.3 }, sheet.dpi);
    const small = Math.min(7, b.h * 0.11);
    const barH = Math.max(12, b.h * 0.28);
    const bigMax = b.h - barH - small - 5;
    const big = shrinkToFit(pen.bold, num, bigMax / 0.8, 10, b.w * 0.45);
    text(pen, num, b.x, b.top, big, pen.bold);
    const numW = pen.bold.widthOfTextAtSize(num, big) + 6;
    text(pen, fitText(pen.regular, l.name ?? "", small + 1, b.w - numW), b.x + numW, b.top + 2, small + 1, pen.regular);
    text(pen, l.code, b.x + numW, b.top + small + 6, small + 1, pen.bold);
    await bars(pen, bc, b.x, b.top + b.h - barH, barH, b.w);
    return bc;
  }
  const qr = await makeBarcode("qr", l.code, { w: b.h, h: b.h }, sheet.dpi);
  const side = qr.widthPt + 2 * qr.quietPt;
  const tw = b.w - side - 4;
  const big = shrinkToFit(pen.bold, num, b.h * 0.75, 10, tw);
  text(pen, num, b.x, b.top, big, pen.bold);
  const small = Math.min(7, b.h * 0.11);
  text(pen, l.code, b.x, b.top + b.h - small * 2 - 2, small, pen.bold);
  text(pen, fitText(pen.regular, l.name ?? "", small, tw), b.x, b.top + b.h - small, small, pen.regular);
  await bars(pen, qr, b.x + b.w - side, b.top + (b.h - qr.heightPt) / 2, qr.heightPt, side);
  return qr;
}

/** Purchase label for a box or bag: the purchase number as a scannable code, who it came from, when, and how many pieces. */
async function drawLot(pen: Pen, l: LotLabel, cell: Box, sheet: Sheet, want: Symbology): Promise<Barcode> {
  const b = inner(cell, sheet);
  const pieces = l.count !== null ? `${l.count.toLocaleString("en-US")} ${l.count === 1 ? "piece" : "pieces"}` : "";
  const from = l.supplier || "Purchase"; // the supplier's name alone: on a small label every character counts
  const when = l.date ? `Bought ${fmtDate(l.date)}` : "";
  const codeSize = Math.min(14, b.h * 0.22), nameSize = Math.min(7.5, b.h * 0.125), smallSize = Math.min(6.5, b.h * 0.11);
  if (chooseSymbology(want, l.code, b.w, sheet.dpi) === "code128") {
    const barH = b.h - codeSize - 2.5 - (nameSize + 1.5 + smallSize) - 2.5;
    const bc = await makeBarcode("code128", l.code, { w: b.w, h: Math.max(barH, 10) }, sheet.dpi);
    text(pen, l.code, b.x, b.top, codeSize, pen.bold);
    if (pieces) text(pen, fitText(pen.bold, pieces, nameSize + 1, b.w * 0.45), b.x, b.top + (codeSize - nameSize - 1) / 2, nameSize + 1, pen.bold, { align: "right", w: b.w });
    await bars(pen, bc, b.x, b.top + codeSize + 2.5, barH, b.w);
    const y = b.top + codeSize + 2.5 + barH + 2.5;
    text(pen, fitText(pen.regular, from, nameSize, b.w), b.x, y, nameSize, pen.regular);
    text(pen, fitText(pen.regular, when, smallSize, b.w), b.x, y + nameSize + 1.5, smallSize, pen.regular);
    return bc;
  }
  const qr = await makeBarcode("qr", l.code, { w: b.h, h: b.h }, sheet.dpi);
  const side = qr.widthPt + 2 * qr.quietPt;
  await bars(pen, qr, b.x, b.top + (b.h - qr.heightPt) / 2, qr.heightPt, side);
  const tx = b.x + side + 3, tw = b.w - side - 3;
  const cs = shrinkToFit(pen.bold, l.code, Math.min(13, b.h * 0.2), 7, tw);
  text(pen, l.code, tx, b.top, cs, pen.bold);
  let y = b.top + cs + 3;
  text(pen, fitText(pen.regular, from, nameSize, tw), tx, y, nameSize, pen.regular); y += nameSize + 3;
  if (pieces) { text(pen, fitText(pen.bold, pieces, nameSize + 1, tw), tx, y, nameSize + 1, pen.bold); y += nameSize + 3.5; }
  if (when && y + smallSize <= b.top + b.h) text(pen, fitText(pen.regular, when, smallSize, tw), tx, y, smallSize, pen.regular);
  return qr;
}

export const TEST_PAYLOAD = "TEST-LABEL";
async function drawTest(pen: Pen, cell: Box, sheet: Sheet, want: Symbology, formatName: string, paper: string): Promise<Barcode> {
  // an outline right at the label edge: if any side of it is cut off or shrunk, the paper size setting is wrong
  pen.page.drawRectangle({ x: cell.x + 1, y: pen.pageH - cell.top - cell.h + 1, width: cell.w - 2, height: cell.h - 2, borderColor: BLACK, borderWidth: 0.5 });
  const b = inner(cell, sheet);
  const tall = cell.h > cell.w;
  const size = Math.min(8, b.h * 0.13);
  const top = b.top + (tall ? 28 : 0);
  if (chooseSymbology(want, TEST_PAYLOAD, b.w, sheet.dpi) === "code128") {
    text(pen, fitText(pen.bold, "Test label", size + 2, b.w), b.x, top, size + 2, pen.bold);
    text(pen, fitText(pen.regular, paper, size, b.w), b.x, top + size + 4, size, pen.regular);
    text(pen, fitText(pen.regular, formatName, size - 1, b.w), b.x, b.top + b.h - (size - 1), size - 1, pen.regular);
    const barTop = top + 2 * size + 8;
    const barH = Math.max(10, Math.min(b.top + b.h - size - 2 - barTop, 40));
    const bc = await makeBarcode("code128", TEST_PAYLOAD, { w: b.w, h: barH }, sheet.dpi);
    await bars(pen, bc, b.x, barTop, barH, b.w); return bc;
  }
  const sq = Math.min(b.w, b.h - (tall ? 28 : 0));
  const qr = await makeBarcode("qr", TEST_PAYLOAD, { w: sq, h: sq }, sheet.dpi);
  const side = qr.widthPt + 2 * qr.quietPt;
  if (tall) {
    text(pen, fitText(pen.bold, "Test label", size + 2, b.w), b.x, top, size + 2, pen.bold);
    text(pen, fitText(pen.regular, paper, size, b.w), b.x, top + size + 4, size, pen.regular);
    await bars(pen, qr, b.x, b.top + b.h - side + qr.quietPt, qr.heightPt, b.w);
    return qr;
  }
  await bars(pen, qr, b.x, b.top + (b.h - qr.heightPt) / 2, qr.heightPt, side);
  const tx = b.x + side + 3, tw = b.w - side - 3;
  text(pen, fitText(pen.bold, "Test label", size + 2, tw), tx, b.top, size + 2, pen.bold);
  text(pen, fitText(pen.regular, paper, size, tw), tx, b.top + size + 5, size, pen.regular);
  text(pen, fitText(pen.regular, formatName, size - 1, tw), tx, b.top + 2 * size + 9, size - 1, pen.regular);
  return qr;
}

/** Lay labels out on pages and return a print-ready PDF. One-per-page formats give one page per label. */
export async function renderLabels(labels: Label[], opts: { format: LabelFormat; symbology: Symbology }): Promise<RenderResult> {
  if (!labels.length) throw new UserError("There's nothing to print yet. Choose at least one label.");
  if (labels.length > MAX_LABELS) throw new UserError(`That's ${labels.length.toLocaleString("en-US")} labels. One file holds up to ${MAX_LABELS.toLocaleString("en-US")}; print it in parts.`);
  const f = FORMATS[opts.format];
  if (opts.format === "hangtag" && labels.some((l) => l.kind !== "item" && l.kind !== "test")) throw new UserError("Hangtags are for items. Pick a sticker label size for this.");
  const allLocations = labels.every((l) => l.kind === "location");
  const sheet = allLocations && f.locationSheet ? f.locationSheet : f.sheet;

  const doc = await PDFDocument.create();
  doc.setTitle("Resale Studio labels"); doc.setCreator("Resale Studio");
  const regular = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const images = new Map<string, PDFImage>();
  const texts: string[] = [], payloads: string[] = [], symbologies: Symbology[] = [];
  let minModuleMm = Infinity;
  const perPage = sheet.cols * sheet.rows;
  let page: PDFPage | null = null;

  for (let i = 0; i < labels.length; i++) {
    const slot = i % perPage;
    if (slot === 0) page = doc.addPage([sheet.pageW, sheet.pageH]);
    const col = slot % sheet.cols, row = Math.floor(slot / sheet.cols);
    const cell: Box = { x: sheet.originX + col * sheet.pitchX, top: sheet.originTop + row * sheet.pitchY, w: sheet.cellW, h: sheet.cellH };
    const pen: Pen = {
      page: page!, pageH: sheet.pageH, regular, bold, texts,
      embed: async (b) => {
        const key = `${b.symbology}:${b.text}:${b.modules}:${b.moduleMm}`;
        let img = images.get(key);
        if (!img) { img = await doc.embedPng(b.png); images.set(key, img); }
        return img;
      },
    };
    const l = labels[i];
    const bc = l.kind === "item" ? (opts.format === "hangtag" ? await drawHangtag(pen, l, cell, sheet, opts.symbology) : await drawItem(pen, l, cell, sheet, opts.symbology))
      : l.kind === "location" ? await drawLocation(pen, l, cell, sheet, opts.symbology)
      : l.kind === "show" ? await drawShow(pen, l, cell, sheet, opts.symbology)
      : l.kind === "lot" ? await drawLot(pen, l, cell, sheet, opts.symbology)
      : await drawTest(pen, cell, sheet, opts.symbology, f.name, f.paper);
    payloads.push(bc.text); symbologies.push(bc.symbology);
    minModuleMm = Math.min(minModuleMm, bc.moduleMm);
  }
  const pdf = await doc.save();
  return { pdf, pages: doc.getPageCount(), labels: labels.length, payloads, symbologies, texts, minModuleMm, page: { widthPt: sheet.pageW, heightPt: sheet.pageH } };
}

// ---------- loading label data ----------

export type ItemQuery = {
  codes?: string[]; from?: string | null; to?: string | null; lotId?: string | null;
  /** items added today or in the last seven days, by the business's calendar (app.today()) */
  since?: "today" | "week" | null;
  /** an intake batch or label roll: its id, or its number like BAT-000012 */
  batch?: string | null;
  /** exact item ids (used by print jobs) */
  ids?: string[];
  /** only labels nobody has confirmed as printed */
  unprintedOnly?: boolean;
  /** only preprinted labels that are not on an item yet */
  unusedOnly?: boolean;
  /** items sitting in shelves or bins from this code through that one, in shelf order (A-2 before A-10) */
  shelfFrom?: string | null; shelfTo?: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ON_HAND = ["in_stock", "processing", "listed", "reserved", "sold", "returned", "missing"];

function seqOf(raw: string, what: string): number {
  const s = raw.trim();
  if (/^\d{1,12}$/.test(s)) return Number(s);
  const c = classifyScan(s);
  if (c.kind !== "item") throw new UserError(`"${raw}" doesn't look like an item number for ${what}. Item numbers look like ITM-000123.`);
  return Number(c.value.slice(4));
}

/** Turn "ITM-000001, itm-2 ITM-000003" into clean item numbers. Anything that isn't an item number is reported. */
export function parseItemCodes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/).filter(Boolean)) {
    const c = classifyScan(part);
    if (c.kind !== "item") throw new UserError(`"${part}" isn't an item number. Item numbers look like ITM-000123.`);
    if (!out.includes(c.value)) out.push(c.value);
  }
  return out;
}

function labelName(r: { brand: string | null; product_name: string | null; quick_name: string | null }): string | null {
  const base = r.product_name ?? r.quick_name;
  if (!base) return null;
  return r.brand && !base.toLowerCase().includes(r.brand.toLowerCase()) ? `${r.brand} ${base}` : base;
}

type ItemRow = { id: string; item_code: string; status: string; brand: string | null; product_name: string | null; quick_name: string | null; size: string | null; color: string | null; pattern: string | null; lot_code: string | null; label_printed_at: Date | null };

export function hasItemSelection(q: ItemQuery): boolean {
  return !!(q.codes?.length || q.from || q.to || q.lotId || q.since || q.batch || q.ids?.length || q.unprintedOnly || q.shelfFrom || q.shelfTo);
}

/** The items a query selects, in item number order. Reads only money-free tables and views. */
async function itemRows(tx: Tx, q: ItemQuery): Promise<ItemRow[]> {
  const codes = q.codes ?? [], ids = (q.ids ?? []).filter((x) => UUID.test(x));
  const hasRange = !!(q.from || q.to);
  if (!hasItemSelection(q)) return [];
  let lo: number | null = null, hi: number | null = null;
  if (hasRange) {
    lo = seqOf(q.from || q.to!, "the start of the range"); hi = seqOf(q.to || q.from!, "the end of the range");
    if (hi < lo) [lo, hi] = [hi, lo];
    if (hi - lo + 1 > MAX_JOB_LABELS) throw new UserError(`That range is ${(hi - lo + 1).toLocaleString("en-US")} labels. Choose up to ${MAX_JOB_LABELS.toLocaleString("en-US")} at a time.`);
  }
  if (codes.length > MAX_JOB_LABELS || ids.length > MAX_JOB_LABELS) throw new UserError(`Choose up to ${MAX_JOB_LABELS.toLocaleString("en-US")} labels at a time.`);
  let batchId: string | null = null;
  if (q.batch) {
    const code = normalizeBatchCode(q.batch);
    if (!code && !UUID.test(q.batch)) throw new UserError("That batch wasn't found.");
    batchId = (await tx<{ id: string }[]>`select id from intake_batches where ${code ? tx`batch_code = ${code}` : tx`id = ${q.batch}`}`)[0]?.id ?? null;
    if (!batchId) throw new UserError("That batch wasn't found.");
  }
  let shelfLo: string | null = null, shelfHi: string | null = null;
  if (q.shelfFrom || q.shelfTo) {
    const a = (q.shelfFrom || q.shelfTo!).trim().toUpperCase().replace(/^LOC:/, ""), b = (q.shelfTo || q.shelfFrom!).trim().toUpperCase().replace(/^LOC:/, "");
    if (!/^[A-Z0-9-]{1,20}$/.test(a) || !/^[A-Z0-9-]{1,20}$/.test(b)) throw new UserError("Type the shelves like A-01 or A-03-02.");
    shelfLo = a; shelfHi = b;
  }
  // a broad choice ("everything not printed yet", a shelf range) means things that are physically here; a named batch, purchase or list means exactly that
  const broad = !codes.length && !ids.length && !hasRange && !batchId && !q.lotId;
  const rows = await tx<ItemRow[]>`
    select i.id, i.item_code, i.status, i.brand, i.product_name, i.quick_name, i.size, i.color, i.pattern, l.lot_code, it.label_printed_at
    from v_items i join items it on it.id = i.id left join lot_labels l on l.id = i.lot_id
    where true
      ${codes.length ? tx`and i.item_code in ${tx(codes)}` : tx``}
      ${ids.length ? tx`and i.id in ${tx(ids)}` : tx``}
      ${lo !== null ? tx`and i.item_seq between ${lo} and ${hi}` : tx``}
      ${q.lotId ? tx`and i.lot_id = ${q.lotId}` : tx``}
      ${batchId ? tx`and it.intake_batch_id = ${batchId}` : tx``}
      ${q.since ? tx`and i.created_at >= ((app.today() - ${q.since === "week" ? 6 : 0}::int)::timestamp at time zone app.tz()) and i.status <> 'reserved_label'` : tx``}
      ${q.unprintedOnly ? tx`and it.label_printed_at is null` : tx``}
      ${q.unusedOnly ? tx`and i.status = 'reserved_label'` : tx``}
      ${broad && !q.since ? tx`and i.status in ${tx(ON_HAND)}` : tx``}
      ${shelfLo ? tx`and i.location_id in (
          select id from locations where not archived
            and app.natural_key(code) collate "C" >= app.natural_key(${shelfLo}) collate "C"
            and app.natural_key(code) collate "C" <= (app.natural_key(${shelfHi}) || '~') collate "C")` : tx``}
    order by i.item_seq
    limit ${MAX_JOB_LABELS + 1}`;
  if (rows.length > MAX_JOB_LABELS) throw new UserError(`That's more than ${MAX_JOB_LABELS.toLocaleString("en-US")} labels. Narrow it down, for example to one purchase or a few shelves.`);
  if (codes.length) {
    const found = new Set(rows.map((r) => r.item_code));
    // a filter such as "not printed yet" may leave some out on purpose; only complain when the item doesn't exist at all
    let missing = codes.filter((c) => !found.has(c));
    if (missing.length && (q.unprintedOnly || q.unusedOnly)) {
      const exist = new Set((await tx<{ item_code: string }[]>`select item_code from items where item_code in ${tx(missing)}`).map((r) => r.item_code));
      missing = missing.filter((c) => !exist.has(c));
    }
    if (missing.length) throw new UserError(`${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""} ${missing.length === 1 ? "isn't" : "aren't"} in the system, so no label was made.`);
  }
  return [...rows];
}

const toItemLabel = (r: ItemRow): ItemLabel => {
  const name = labelName(r);
  return {
    kind: "item" as const, code: r.item_code, name,
    size: r.size || null, color: [r.color, r.pattern].filter(Boolean).join(" ") || null, purchase: r.lot_code,
    blank: r.status === "reserved_label" && !name,
  };
};

/** Everything a label needs for a set of items. Reads only money-free tables and views. */
export async function loadItemLabels(tx: Tx, q: ItemQuery): Promise<ItemLabel[]> {
  return (await itemRows(tx, q)).map(toItemLabel);
}

/** How many of a selection already had a label confirmed as printed. Shown before printing so she can choose "not printed yet" only. */
export async function printedSplit(tx: Tx, q: ItemQuery): Promise<{ total: number; printed: number; unprinted: number }> {
  const rows = await itemRows(tx, q);
  const printed = rows.filter((r) => r.label_printed_at !== null).length;
  return { total: rows.length, printed, unprinted: rows.length - printed };
}

export async function loadLocationLabels(tx: Tx, codes: string[]): Promise<LocationLabel[]> {
  if (!codes.length) return [];
  const up = [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (up.length > MAX_JOB_LABELS) throw new UserError(`Choose up to ${MAX_JOB_LABELS.toLocaleString("en-US")} labels at a time.`);
  const rows = await tx<{ code: string; name: string | null }[]>`select code, name from locations where upper(code) in ${tx(up)} and not archived order by app.natural_key(code) collate "C"`;
  const found = new Set(rows.map((r) => r.code.toUpperCase()));
  const missing = up.filter((c) => !found.has(c));
  if (missing.length) throw new UserError(`${missing.slice(0, 5).join(", ")} ${missing.length === 1 ? "isn't a shelf or bin" : "aren't shelves or bins"} in the system yet.`);
  return rows.map((r) => ({ kind: "location" as const, code: r.code, name: r.name }));
}

export async function loadShowLabels(tx: Tx, showId: string): Promise<{ title: string; labels: ShowLabel[]; itemIds: string[] }> {
  if (!/^[0-9a-f-]{36}$/i.test(showId)) throw new UserError("That show wasn't found.");
  const show = (await tx<{ id: string; title: string }[]>`select id, title from shows where id = ${showId}`)[0];
  if (!show) throw new UserError("That show wasn't found.");
  const rows = await tx<{ id: string; lot_number: number | null; position: number; item_code: string; brand: string | null; product_name: string | null; quick_name: string | null }[]>`
    select i.id, s.lot_number, s.position, i.item_code, i.brand, i.product_name, i.quick_name
    from show_items s join v_items i on i.id = s.item_id
    where s.show_id = ${showId}
    order by coalesce(s.lot_number, s.position), s.position`;
  return { title: show.title, itemIds: rows.map((r) => r.id), labels: rows.map((r) => ({ kind: "show" as const, number: r.lot_number ?? r.position, code: r.item_code, name: labelName(r) })) };
}

/**
 * Purchase labels for boxes and bags. Accepts purchase ids or numbers like LOT-000003. Reads only the money-free
 * `lot_labels` view, so floor staff can print them. `copies` prints the same label several times (one per box).
 */
export async function loadLotLabels(tx: Tx, refs: string[], copies = 1): Promise<{ labels: LotLabel[]; lotIds: string[] }> {
  const n = Number.isInteger(copies) ? Math.min(Math.max(copies, 1), 100) : 1;
  const ids: string[] = [], codes: string[] = [];
  for (const raw of refs.map((r) => r.trim()).filter(Boolean)) {
    if (UUID.test(raw)) { ids.push(raw); continue; }
    const c = classifyScan(raw);
    if (c.kind !== "lot") throw new UserError(`"${raw}" isn't a purchase number. Purchase numbers look like LOT-000003.`);
    codes.push(c.value);
  }
  if (!ids.length && !codes.length) return { labels: [], lotIds: [] };
  const rows = await tx<{ id: string; lot_code: string; supplier_name: string | null; purchase_date: string | null; qty_purchased: number | null; qty_received: number }[]>`
    select id, lot_code, supplier_name, purchase_date::text as purchase_date, qty_purchased, qty_received from lot_labels
    where ${ids.length ? tx`id in ${tx(ids)}` : tx`false`} or ${codes.length ? tx`lot_code in ${tx(codes)}` : tx`false`}
    order by lot_code`;
  const found = new Set(rows.flatMap((r) => [r.id, r.lot_code]));
  const missing = [...ids, ...codes].filter((x) => !found.has(x));
  if (missing.length) throw new UserError(missing.length === 1 ? "That purchase wasn't found." : "Some of those purchases weren't found.");
  if (rows.length * n > MAX_JOB_LABELS) throw new UserError(`That's more than ${MAX_JOB_LABELS.toLocaleString("en-US")} labels. Print fewer copies at a time.`);
  const labels: LotLabel[] = [];
  for (const r of rows) for (let i = 0; i < n; i++) labels.push({ kind: "lot", code: r.lot_code, supplier: r.supplier_name, date: r.purchase_date, count: r.qty_purchased ?? (r.qty_received > 0 ? r.qty_received : null) });
  return { labels, lotIds: rows.map((r) => r.id) };
}

/** CSV for label software that merges a database into a label design (for example Brother P-touch Editor). No cost column, ever. */
export function itemsCsv(labels: ItemLabel[]): string {
  return Papa.unparse({
    fields: ["item_number", "barcode_value", "name", "size", "color", "purchase"],
    data: labels.map((l) => [l.code, l.code, l.name ?? "", l.size ?? "", l.color ?? "", l.purchase ?? ""]),
  }, { newline: "\r\n" });
}

// ---------- settings ----------

export const DEFAULT_LABEL_SETTINGS: LabelSettings = { format: "dk1209", symbology: "code128" };

export async function getLabelSettings(tx: Tx): Promise<LabelSettings> {
  const v = (await tx<{ value: Partial<LabelSettings> }[]>`select value from settings where key = 'label'`)[0]?.value ?? {};
  return { format: isFormat(v.format) ? v.format : DEFAULT_LABEL_SETTINGS.format, symbology: isSymbology(v.symbology) ? v.symbology : DEFAULT_LABEL_SETTINGS.symbology };
}
export async function saveLabelSettings(tx: Tx, s: { format: string; symbology: string }): Promise<LabelSettings> {
  if (!isFormat(s.format) || !isSymbology(s.symbology)) throw new UserError("Choose a label size and a barcode style.");
  const value = { format: s.format, symbology: s.symbology };
  const r = await tx`insert into settings (key, value) values ('label', ${tx.json(value)}) on conflict (key) do update set value = excluded.value, updated_at = now() returning key`;
  if (!r.length) throw new UserError("Only the owner or a partner can change the default label.");
  return value;
}

// ---------- intake batches ----------

export async function getBatch(tx: Tx, ref: string): Promise<(BatchRow & { product_name: string | null; lot_code: string | null; unprinted: number; unused: number }) | null> {
  const code = normalizeBatchCode(ref);
  if (!code && !UUID.test(ref)) return null;
  return (await tx<(BatchRow & { product_name: string | null; lot_code: string | null; unprinted: number; unused: number })[]>`
    select b.id, b.batch_code, b.kind, b.item_count, b.created_at, b.note, p.name as product_name, l.lot_code,
           (select count(*)::int from items i where i.intake_batch_id = b.id and i.label_printed_at is null and i.status <> 'removed') as unprinted,
           (select count(*)::int from items i where i.intake_batch_id = b.id and i.status = 'reserved_label') as unused
    from intake_batches b left join products p on p.id = b.product_id left join lot_labels l on l.id = b.lot_id
    where ${code ? tx`b.batch_code = ${code}` : tx`b.id = ${ref}`}`)[0] ?? null;
}

// ---------- preprinted rolls ----------

/** Set aside the next N item numbers for a roll of stick-on-later labels. Numbers come from the database sequence, so they can't repeat. The run is recorded as a roll. */
export async function reserveLabelRun(tx: Tx, count: number, userId?: string | null, note?: string | null): Promise<{ from: string; to: string; count: number; codes: string[]; batchId: string; batchCode: string }> {
  if (!Number.isInteger(count) || count < 1 || count > MAX_JOB_LABELS) throw new UserError(`Choose between 1 and ${MAX_JOB_LABELS.toLocaleString("en-US")} labels.`);
  const rows = await reserveLabels(tx, count, userId);
  const batch = await recordBatch(tx, { kind: "label_roll", itemIds: rows.map((r) => r.id), userId, note });
  return { from: rows[0].item_code, to: rows[rows.length - 1].item_code, count: rows.length, codes: rows.map((r) => r.item_code), batchId: batch.id, batchCode: batch.batch_code };
}

/** How many numbered labels are printed (or reserved) but not yet stuck on anything. */
export async function reservedUnused(tx: Tx): Promise<{ count: number; first: string | null; last: string | null }> {
  const r = (await tx<{ count: number; first: string | null; last: string | null }[]>`
    select count(*)::int as count, min(item_code) filter (where item_seq = m.lo) as first, min(item_code) filter (where item_seq = m.hi) as last
    from items, (select min(item_seq) as lo, max(item_seq) as hi from items where status = 'reserved_label') m
    where status = 'reserved_label'`)[0];
  return r ?? { count: 0, first: null, last: null };
}

export type Roll = {
  id: string; batch_code: string; created_at: Date; note: string | null;
  total: number; unused: number; used: number; voided: number; printed: boolean;
  first: string; last: string; next_unused: string | null;
};

/** Every roll of preprinted labels that still has labels left, newest first, then recently finished ones. */
export async function listRolls(tx: Tx, limit = 12): Promise<Roll[]> {
  return [...(await tx<Roll[]>`
    select b.id, b.batch_code, b.created_at, b.note,
           count(i.id)::int as total,
           count(*) filter (where i.status = 'reserved_label')::int as unused,
           count(*) filter (where i.status not in ('reserved_label','removed'))::int as used,
           count(*) filter (where i.status = 'removed')::int as voided,
           bool_or(i.label_printed_at is not null) as printed,
           (array_agg(i.item_code order by i.item_seq))[1] as first,
           (array_agg(i.item_code order by i.item_seq desc))[1] as last,
           (array_agg(i.item_code order by i.item_seq) filter (where i.status = 'reserved_label'))[1] as next_unused
    from intake_batches b join items i on i.intake_batch_id = b.id
    where b.kind = 'label_roll'
    group by b.id
    order by (count(*) filter (where i.status = 'reserved_label') > 0) desc, b.created_at desc
    limit ${limit}`)];
}

/** "Labels left on your roll": every unused preprinted label, and how many of those belong to recorded rolls. */
export async function labelsLeft(tx: Tx): Promise<{ left: number; onRolls: number; rolls: number; next: string | null }> {
  const r = (await tx<{ left: number; on_rolls: number; rolls: number; next: string | null }[]>`
    select count(*)::int as left,
           count(*) filter (where b.kind = 'label_roll')::int as on_rolls,
           count(distinct b.id) filter (where b.kind = 'label_roll')::int as rolls,
           (array_agg(i.item_code order by i.item_seq))[1] as next
    from items i left join intake_batches b on b.id = i.intake_batch_id
    where i.status = 'reserved_label'`)[0];
  return { left: r?.left ?? 0, onRolls: r?.on_rolls ?? 0, rolls: r?.rolls ?? 0, next: r?.next ?? null };
}

export const VOID_REASONS = ["damaged", "lost", "misprinted"] as const;
export type VoidReason = (typeof VOID_REASONS)[number];

/** Throw away an unused preprinted label. Its number is retired for good: it can't be scanned onto an item and is never given out again. */
export async function voidLabel(tx: Tx, raw: string, reason: string): Promise<{ code: string }> {
  const c = classifyScan(raw ?? "");
  if (c.kind !== "item") throw new UserError("Scan or type the number on the label, like ITM-000123.");
  if (!(VOID_REASONS as readonly string[]).includes(reason)) throw new UserError("Choose what happened to the label.");
  const item = (await tx<{ id: string; status: string }[]>`select id, status from items where item_code = ${c.value} for update`)[0];
  if (!item) throw new UserError(`${c.value} isn't in the system.`);
  if (item.status === "removed") throw new UserError(`${c.value} was already thrown away.`);
  if (item.status !== "reserved_label") throw new UserError(`${c.value} is already on an item, so it can't be thrown away here. To replace a damaged label on an item, use Reprint a label.`);
  const r = await tx`update items set status = 'removed', label_void_reason = ${reason} where id = ${item.id} and status = 'reserved_label'`;
  if (!r.count) throw new UserError("Your account can't throw away labels. Ask the owner or an inventory assistant.");
  return { code: c.value };
}

// ---------- print jobs and "did these print?" ----------

export type JobKind = "item" | "hangtag" | "location" | "lot" | "show";
export const PRINT_REASONS = ["damaged", "lost", "wrong_size", "other"] as const;
export type PrintReason = (typeof PRINT_REASONS)[number];
export const PRINT_REASON_LABEL: Record<PrintReason, string> = { damaged: "It got damaged", lost: "It got lost", wrong_size: "It printed the wrong size", other: "Something else" };

export type LabelJob = {
  id: string; kind: JobKind; format: LabelFormat; symbology: Symbology;
  item_ids: string[]; location_ids: string[]; lot_ids: string[]; copies: number; show_id: string | null; batch_id: string | null;
  label_count: number; source: string | null; reprint: boolean; reason: PrintReason | null;
  status: "ready" | "printed" | "not_printed"; created_by: string | null; created_at: Date; confirmed_at: Date | null;
};
const JOB_COLS = (tx: Tx) => tx`id, kind, format, symbology, item_ids, location_ids, lot_ids, copies, show_id, batch_id, label_count, source, reprint, reason, status, created_by, created_at, confirmed_at`;

export type JobRequest =
  | { kind: "item" | "hangtag"; items: ItemQuery }
  | { kind: "location"; codes: string[] }
  | { kind: "lot"; lots: string[]; copies?: number }
  | { kind: "show"; showId: string };

/**
 * Freeze exactly which labels are about to be printed. The PDF is then made from this list, in parts of 500,
 * and nothing is recorded as printed until a person confirms the labels came out.
 */
export async function createLabelJob(tx: Tx, a: JobRequest & { format: string; symbology: string; reprint?: boolean; reason?: string | null; source?: string | null; userId?: string | null }): Promise<LabelJob> {
  if (!isSymbology(a.symbology)) throw new UserError("Choose a barcode style.");
  let format = a.format, kind: JobKind = a.kind;
  if (kind === "item" && format === "hangtag") kind = "hangtag";
  if (kind === "hangtag") format = "hangtag";
  if (!isFormat(format) || (kind !== "hangtag" && !STICKER_FORMATS.includes(format))) throw new UserError("Choose a label size.");
  const reason = a.reason && (PRINT_REASONS as readonly string[]).includes(a.reason) ? a.reason : null;
  if (a.reprint && !reason) throw new UserError("Choose why the label is being printed again.");
  let itemIds: string[] = [], locationIds: string[] = [], lotIds: string[] = [], copies = 1, showId: string | null = null, batchId: string | null = null, count = 0;
  if (a.kind === "item" || a.kind === "hangtag") {
    const rows = await itemRows(tx, a.items);
    itemIds = rows.map((r) => r.id); count = itemIds.length;
    if (a.items.batch) batchId = (await getBatch(tx, a.items.batch))?.id ?? null;
  } else if (a.kind === "location") {
    const labels = await loadLocationLabels(tx, a.codes);
    if (labels.length) {
      const rows = await tx<{ id: string }[]>`select id from locations where code in ${tx(labels.map((l) => l.code))} order by app.natural_key(code) collate "C"`;
      locationIds = rows.map((r) => r.id);
    }
    count = locationIds.length;
  } else if (a.kind === "lot") {
    const r = await loadLotLabels(tx, a.lots, a.copies ?? 1);
    lotIds = r.lotIds; copies = Math.max(1, r.lotIds.length ? r.labels.length / r.lotIds.length : 1); count = r.labels.length;
  } else if (a.kind === "show") {
    const r = await loadShowLabels(tx, a.showId);
    showId = a.showId; itemIds = r.itemIds; count = r.labels.length;
  }
  if (!count) throw new UserError("There's nothing to print yet. Choose at least one label.");
  if (count > MAX_JOB_LABELS) throw new UserError(`That's ${count.toLocaleString("en-US")} labels. Choose up to ${MAX_JOB_LABELS.toLocaleString("en-US")} at a time.`);
  const made = await tx<LabelJob[]>`
    insert into label_jobs (kind, format, symbology, item_ids, location_ids, lot_ids, copies, show_id, batch_id, label_count, source, reprint, reason, created_by)
    values (${kind}, ${format}, ${a.symbology}, ${itemIds}::uuid[], ${locationIds}::uuid[], ${lotIds}::uuid[], ${copies}, ${showId}, ${batchId}, ${count},
            ${a.source?.trim().slice(0, 200) || null}, ${!!a.reprint}, ${reason}, ${a.userId ?? null})
    returning ${JOB_COLS(tx)}`;
  if (!made.length) throw new UserError("Your account can't print tracked labels.");
  return made[0];
}

export async function getLabelJob(tx: Tx, id: string): Promise<LabelJob | null> {
  if (!UUID.test(id)) return null;
  return (await tx<LabelJob[]>`select ${JOB_COLS(tx)} from label_jobs where id = ${id}`)[0] ?? null;
}

/** The labels for one part of a job, in print order. */
export async function loadJobLabels(tx: Tx, job: LabelJob, part = 1): Promise<{ labels: Label[]; part: Part }> {
  const parts = partsFor(job.label_count);
  const p = parts[part - 1];
  if (!p) throw new UserError(`This job has ${parts.length} ${parts.length === 1 ? "part" : "parts"}.`);
  if (job.kind === "item" || job.kind === "hangtag") {
    const ids = job.item_ids.slice(p.from, p.to);
    return { part: p, labels: await loadItemLabels(tx, { ids }) };
  }
  if (job.kind === "location") {
    const rows = await tx<{ code: string; name: string | null }[]>`select code, name from locations where id in ${tx(job.location_ids)} order by app.natural_key(code) collate "C"`;
    return { part: p, labels: rows.slice(p.from, p.to).map((r) => ({ kind: "location" as const, code: r.code, name: r.name })) };
  }
  if (job.kind === "lot") return { part: p, labels: (await loadLotLabels(tx, job.lot_ids, job.copies)).labels.slice(p.from, p.to) };
  return { part: p, labels: (await loadShowLabels(tx, job.show_id ?? "")).labels.slice(p.from, p.to) };
}

/**
 * The answer to "Did these print?". Yes records one print per label, stamps each item's first-print time, and marks
 * a label a reprint when the item already had one. No records nothing, so the same labels are still "not printed yet".
 * Answering twice changes nothing.
 */
export async function confirmLabelJob(tx: Tx, jobId: string, printed: boolean, userId?: string | null): Promise<{ status: LabelJob["status"]; recorded: number; reprints: number }> {
  if (!UUID.test(jobId)) throw new UserError("That print job wasn't found.");
  const job = (await tx<LabelJob[]>`select ${JOB_COLS(tx)} from label_jobs where id = ${jobId} for update`)[0];
  if (!job) throw new UserError("That print job wasn't found.");
  if (job.status === "printed") return { status: "printed", recorded: 0, reprints: 0 };
  if (!printed) {
    const r = await tx`update label_jobs set status = 'not_printed', confirmed_by = ${userId ?? null}, confirmed_at = now() where id = ${jobId}`;
    if (!r.count) throw new UserError("Your account can't record label printing.");
    return { status: "not_printed", recorded: 0, reprints: 0 };
  }
  let recorded = 0, reprints = 0;
  if (job.kind === "item" || job.kind === "hangtag") {
    const rows = await tx<{ reprint: boolean }[]>`
      insert into label_prints (job_id, item_id, kind, format, printed_by, reprint, reason)
      select ${job.id}, i.id, ${job.kind}, ${job.format}, ${userId ?? null}, (${job.reprint} or i.label_printed_at is not null),
             case when (${job.reprint} or i.label_printed_at is not null) then ${job.reason} end
      from items i where i.id = any(${job.item_ids}::uuid[])
      returning reprint`;
    recorded = rows.length; reprints = rows.filter((r) => r.reprint).length;
    await tx`update items set label_printed_at = now() where id = any(${job.item_ids}::uuid[]) and label_printed_at is null`;
  } else if (job.kind === "show") {
    recorded = (await tx`insert into label_prints (job_id, item_id, kind, format, printed_by) select ${job.id}, i.id, 'show', ${job.format}, ${userId ?? null} from items i where i.id = any(${job.item_ids}::uuid[])`).count;
  } else if (job.kind === "location") {
    const rows = await tx<{ reprint: boolean }[]>`
      insert into label_prints (job_id, location_id, kind, format, printed_by, reprint, reason)
      select ${job.id}, l.id, 'location', ${job.format}, ${userId ?? null},
             (${job.reprint} or exists (select 1 from label_prints p where p.location_id = l.id)),
             case when (${job.reprint} or exists (select 1 from label_prints p where p.location_id = l.id)) then ${job.reason} end
      from locations l where l.id = any(${job.location_ids}::uuid[])
      returning reprint`;
    recorded = rows.length; reprints = rows.filter((r) => r.reprint).length;
  } else {
    recorded = (await tx`
      insert into label_prints (job_id, lot_id, kind, format, printed_by)
      select ${job.id}, l.id, 'lot', ${job.format}, ${userId ?? null} from lot_labels l cross join generate_series(1, ${job.copies}::int) where l.id = any(${job.lot_ids}::uuid[])`).count;
  }
  const r = await tx`update label_jobs set status = 'printed', confirmed_by = ${userId ?? null}, confirmed_at = now() where id = ${jobId}`;
  if (!r.count || !recorded) throw new UserError("Your account can't record label printing.");
  return { status: "printed", recorded, reprints };
}

export type PrintEvent = { printed_at: Date; kind: JobKind; format: string; reprint: boolean; reason: PrintReason | null; printed_by_name: string | null };

/** Every confirmed print of one item's label, newest first. */
export async function printHistory(tx: Tx, itemCode: string): Promise<PrintEvent[]> {
  const c = classifyScan(itemCode);
  if (c.kind !== "item") return [];
  return [...(await tx<PrintEvent[]>`
    select p.printed_at, p.kind, p.format, p.reprint, p.reason, (select nullif(pr.display_name, '') from profiles pr where pr.user_id = p.printed_by) as printed_by_name
    from label_prints p join items i on i.id = p.item_id where i.item_code = ${c.value} order by p.printed_at desc, p.id desc limit 50`)];
}

/** She already labeled these another way (before tracking existed, or by hand). Marks them so they stop showing as "not printed yet". No print is recorded. */
export async function markAlreadyLabeled(tx: Tx, q: ItemQuery): Promise<number> {
  const ids = (await itemRows(tx, { ...q, unprintedOnly: true })).map((r) => r.id);
  if (!ids.length) return 0;
  return (await tx`update items set label_printed_at = now() where id = any(${ids}::uuid[]) and label_printed_at is null`).count;
}

// ---------- 4 x 6 inch shipping labels ----------

export const SHIPPING_PAGE = { widthPt: 4 * IN, heightPt: 6 * IN };

/**
 * A shipping label as a single 4 x 6 inch PDF page. A PDF is passed through untouched. A PNG or JPG is placed on a
 * 4 x 6 page, scaled to fit with nothing cropped, and turned on its side when the picture is wider than it is tall.
 * Printers that take AirPrint handle a PDF far more reliably than a picture.
 */
export async function shippingLabelPdf(data: Uint8Array, mime: string | null): Promise<{ pdf: Uint8Array; passthrough: boolean; rotated: boolean }> {
  const head = Buffer.from(data.subarray(0, 8));
  const isPdf = head.subarray(0, 5).toString("latin1") === "%PDF-", isPng = head.subarray(0, 4).toString("hex") === "89504e47", isJpg = head.subarray(0, 2).toString("hex") === "ffd8";
  if (isPdf && (!mime || mime === "application/pdf" || mime === "application/octet-stream")) return { pdf: data, passthrough: true, rotated: false };
  if (!isPng && !isJpg) throw new UserError("That label file isn't a PDF, PNG or JPG, so it can't be made into a 4 x 6 page.");
  const doc = await PDFDocument.create();
  doc.setTitle("Shipping label"); doc.setCreator("Resale Studio");
  // a copy with its own memory: the PDF library reads from the start of the underlying buffer, and a Node Buffer can sit in the middle of a shared one
  const bytes = new Uint8Array(data);
  const img = isPng ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  const page = doc.addPage([SHIPPING_PAGE.widthPt, SHIPPING_PAGE.heightPt]);
  const rotated = img.width > img.height * 1.05;
  const boxW = rotated ? img.height : img.width, boxH = rotated ? img.width : img.height; // footprint on the page before scaling
  const scale = Math.min(SHIPPING_PAGE.widthPt / boxW, SHIPPING_PAGE.heightPt / boxH);
  const w = img.width * scale, h = img.height * scale;
  if (rotated) {
    // turned a quarter turn: the footprint is h wide and w tall, and pdf-lib turns around the lower left corner
    const left = (SHIPPING_PAGE.widthPt - h) / 2, bottom = (SHIPPING_PAGE.heightPt - w) / 2;
    page.drawImage(img, { x: left + h, y: bottom, width: w, height: h, rotate: degrees(90) });
  } else {
    page.drawImage(img, { x: (SHIPPING_PAGE.widthPt - w) / 2, y: (SHIPPING_PAGE.heightPt - h) / 2, width: w, height: h });
  }
  return { pdf: await doc.save(), passthrough: false, rotated };
}

// ---------- helpers for the print center ----------

export type ItemParams = {
  items?: string | null; from?: string | null; to?: string | null; lot?: string | null; since?: string | null;
  batch?: string | null; unprinted?: string | null; unused?: string | null; shelf_from?: string | null; shelf_to?: string | null;
};
export const ITEM_PARAM_KEYS = ["items", "from", "to", "lot", "since", "batch", "unprinted", "unused", "shelf_from", "shelf_to"] as const;
const yes = (v: string | null | undefined) => v === "1" || v === "true" || v === "yes";

/**
 * Turn page or link parameters into an item query: ?items=ITM-..,ITM-.. or ?from=&to= (old links keep working),
 * ?lot=<purchase id>, ?since=today|week (her calendar day or the last seven days), ?batch=<id or BAT-000012>,
 * ?unprinted=1 (only labels not printed yet), ?unused=1 (only preprinted labels not on an item), ?shelf_from=&shelf_to=.
 */
export function itemQueryFromParams(p: ItemParams): ItemQuery {
  const q: ItemQuery = {};
  const codes = parseItemCodes(p.items);
  if (codes.length) q.codes = codes;
  if (p.from?.trim() || p.to?.trim()) { q.from = p.from?.trim() || null; q.to = p.to?.trim() || null; }
  if (p.lot) { if (!/^[0-9a-f-]{36}$/i.test(p.lot)) throw new UserError("That purchase wasn't found."); q.lotId = p.lot; }
  if (p.since === "today" || p.since === "week") q.since = p.since;
  if (p.batch?.trim()) q.batch = p.batch.trim();
  if (yes(p.unprinted)) q.unprintedOnly = true;
  if (yes(p.unused)) q.unusedOnly = true;
  if (p.shelf_from?.trim() || p.shelf_to?.trim()) { q.shelfFrom = p.shelf_from?.trim() || null; q.shelfTo = p.shelf_to?.trim() || null; }
  return q;
}
export function hasItemQuery(p: ItemParams): boolean {
  return !!(p.items?.trim() || p.from?.trim() || p.to?.trim() || p.lot || p.since === "today" || p.since === "week" || p.batch?.trim() || yes(p.unprinted) || p.shelf_from?.trim() || p.shelf_to?.trim());
}

export type LabelGroups = {
  today: number; week: number; unprinted: number;
  purchases: { id: string; lot_code: string; supplier_name: string | null; purchase_date: string | null; items: number; unprinted: number }[];
  batches: { id: string; batch_code: string; product_name: string | null; item_count: number; unprinted: number; created_at: Date }[];
};

/** Shortcuts for "labels for new items": what isn't printed yet, what was added lately, recent batches and purchases. Counts only, no money. */
export async function recentLabelGroups(tx: Tx): Promise<LabelGroups> {
  const c = (await tx<{ today: number; week: number; unprinted: number }[]>`
    select count(*) filter (where created_at >= (app.today()::timestamp at time zone app.tz()))::int as today,
           count(*) filter (where created_at >= ((app.today() - 6)::timestamp at time zone app.tz()))::int as week,
           count(*) filter (where label_printed_at is null and status in ${tx(ON_HAND)})::int as unprinted
    from items where status <> 'reserved_label'`)[0];
  const purchases = await tx<LabelGroups["purchases"]>`
    select l.id, l.lot_code, l.supplier_name, l.purchase_date::text as purchase_date, count(i.id)::int as items,
           count(*) filter (where i.label_printed_at is null)::int as unprinted
    from lot_labels l join items i on i.lot_id = l.id
    group by l.id, l.lot_code, l.supplier_name, l.purchase_date
    order by max(i.created_at) desc limit 6`;
  const batches = await tx<LabelGroups["batches"]>`
    select b.id, b.batch_code, p.name as product_name, b.item_count, b.created_at,
           (select count(*)::int from items i where i.intake_batch_id = b.id and i.label_printed_at is null) as unprinted
    from intake_batches b left join products p on p.id = b.product_id
    where b.kind = 'intake' order by b.created_at desc limit 6`;
  return { today: c.today, week: c.week, unprinted: c.unprinted, purchases: [...purchases], batches: [...batches] };
}

/** Purchases to print box and bag labels for, newest first. Money-free. */
export async function purchasesForLabels(tx: Tx, limit = 30) {
  return [...(await tx<{ id: string; lot_code: string; supplier_name: string | null; purchase_date: string | null; qty_purchased: number | null; qty_received: number }[]>`
    select id, lot_code, supplier_name, purchase_date::text as purchase_date, qty_purchased, qty_received
    from lot_labels order by purchase_date desc nulls last, lot_code desc limit ${limit}`)];
}

export async function showsForLabels(tx: Tx) {
  return tx<{ id: string; title: string; status: string; scheduled_at: Date | null; items: number }[]>`
    select s.id, s.title, s.status, s.scheduled_at, (select count(*)::int from show_items si where si.show_id = s.id) as items
    from shows s where s.status in ('planning','ready','live') order by s.scheduled_at nulls last, s.created_at desc limit 20`;
}
