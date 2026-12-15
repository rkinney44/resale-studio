// Label printing: print-ready PDFs (pdf-lib) with real barcodes (bwip-js), plus a CSV for label software.
// Labels never carry cost: nothing in this file reads a financial table. Purchase numbers come from the
// money-free `lot_labels` view. No Next.js imports here, so tests call these functions directly.
import bwipjs from "bwip-js/node";
import Papa from "papaparse";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import type { Tx } from "@/lib/db";
import { classifyScan, locationPayload } from "@/lib/codes";
import { UserError, reserveLabels } from "@/server/core";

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

export const MAX_LABELS = 1000;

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
export type TestLabel = { kind: "test" };
export type Label = ItemLabel | LocationLabel | ShowLabel | TestLabel;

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

function clean(font: PDFFont, s: string): string {
  const set = cleanSets.get(font) ?? new Set(font.getCharacterSet());
  cleanSets.set(font, set);
  let out = "";
  for (const ch of s.normalize("NFC").replace(/\s+/g, " ").trim()) out += set.has(ch.codePointAt(0)!) ? ch : "";
  return out.replace(/ {2,}/g, " ").trim();
}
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
  if (labels.length > MAX_LABELS) throw new UserError(`That's ${labels.length.toLocaleString()} labels. Print up to ${MAX_LABELS.toLocaleString()} at a time.`);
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
      : await drawTest(pen, cell, sheet, opts.symbology, f.name, f.paper);
    payloads.push(bc.text); symbologies.push(bc.symbology);
    minModuleMm = Math.min(minModuleMm, bc.moduleMm);
  }
  const pdf = await doc.save();
  return { pdf, pages: doc.getPageCount(), labels: labels.length, payloads, symbologies, texts, minModuleMm, page: { widthPt: sheet.pageW, heightPt: sheet.pageH } };
}

// ---------- loading label data ----------

export type ItemQuery = { codes?: string[]; from?: string | null; to?: string | null; lotId?: string | null; since?: Date | null };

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

/** Everything a label needs for a set of items. Reads only money-free tables and views. */
export async function loadItemLabels(tx: Tx, q: ItemQuery): Promise<ItemLabel[]> {
  const codes = q.codes ?? [];
  const hasRange = !!(q.from || q.to);
  if (!codes.length && !hasRange && !q.lotId && !q.since) return [];
  let lo: number | null = null, hi: number | null = null;
  if (hasRange) {
    lo = seqOf(q.from || q.to!, "the start of the range"); hi = seqOf(q.to || q.from!, "the end of the range");
    if (hi < lo) [lo, hi] = [hi, lo];
    if (hi - lo + 1 > MAX_LABELS) throw new UserError(`That range is ${(hi - lo + 1).toLocaleString()} labels. Print up to ${MAX_LABELS.toLocaleString()} at a time.`);
  }
  if (codes.length > MAX_LABELS) throw new UserError(`Print up to ${MAX_LABELS.toLocaleString()} labels at a time.`);
  const rows = await tx<{ item_code: string; status: string; brand: string | null; product_name: string | null; quick_name: string | null; size: string | null; color: string | null; pattern: string | null; lot_code: string | null }[]>`
    select i.item_code, i.status, i.brand, i.product_name, i.quick_name, i.size, i.color, i.pattern, l.lot_code
    from v_items i left join lot_labels l on l.id = i.lot_id
    where true
      ${codes.length ? tx`and i.item_code in ${tx(codes)}` : tx``}
      ${lo !== null ? tx`and i.item_seq between ${lo} and ${hi}` : tx``}
      ${q.lotId ? tx`and i.lot_id = ${q.lotId}` : tx``}
      ${q.since ? tx`and i.created_at >= ${q.since} and i.status <> 'reserved_label'` : tx``}
    order by i.item_seq
    limit ${MAX_LABELS + 1}`;
  if (rows.length > MAX_LABELS) throw new UserError(`That's more than ${MAX_LABELS.toLocaleString()} labels. Print them in smaller groups.`);
  if (codes.length) {
    const found = new Set(rows.map((r) => r.item_code));
    const missing = codes.filter((c) => !found.has(c));
    if (missing.length) throw new UserError(`${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""} ${missing.length === 1 ? "isn't" : "aren't"} in the system, so no label was made.`);
  }
  return rows.map((r) => {
    const name = labelName(r);
    return {
      kind: "item" as const, code: r.item_code, name,
      size: r.size || null, color: [r.color, r.pattern].filter(Boolean).join(" ") || null, purchase: r.lot_code,
      blank: r.status === "reserved_label" && !name,
    };
  });
}

export async function loadLocationLabels(tx: Tx, codes: string[]): Promise<LocationLabel[]> {
  if (!codes.length) return [];
  const up = [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (up.length > MAX_LABELS) throw new UserError(`Print up to ${MAX_LABELS.toLocaleString()} labels at a time.`);
  const rows = await tx<{ code: string; name: string | null }[]>`select code, name from locations where upper(code) in ${tx(up)} and not archived order by code`;
  const found = new Set(rows.map((r) => r.code.toUpperCase()));
  const missing = up.filter((c) => !found.has(c));
  if (missing.length) throw new UserError(`${missing.slice(0, 5).join(", ")} ${missing.length === 1 ? "isn't a shelf or bin" : "aren't shelves or bins"} in the system yet.`);
  return rows.map((r) => ({ kind: "location" as const, code: r.code, name: r.name }));
}

export async function loadShowLabels(tx: Tx, showId: string): Promise<{ title: string; labels: ShowLabel[] }> {
  if (!/^[0-9a-f-]{36}$/i.test(showId)) throw new UserError("That show wasn't found.");
  const show = (await tx<{ id: string; title: string }[]>`select id, title from shows where id = ${showId}`)[0];
  if (!show) throw new UserError("That show wasn't found.");
  const rows = await tx<{ lot_number: number | null; position: number; item_code: string; brand: string | null; product_name: string | null; quick_name: string | null }[]>`
    select s.lot_number, s.position, i.item_code, i.brand, i.product_name, i.quick_name
    from show_items s join v_items i on i.id = s.item_id
    where s.show_id = ${showId}
    order by coalesce(s.lot_number, s.position), s.position`;
  return { title: show.title, labels: rows.map((r) => ({ kind: "show" as const, number: r.lot_number ?? r.position, code: r.item_code, name: labelName(r) })) };
}

/** CSV for label software that merges a database into a label design (for example Brother P-touch Editor). No cost column, ever. */
export function itemsCsv(labels: ItemLabel[]): string {
  return Papa.unparse({
    fields: ["item_number", "barcode_value", "name", "size", "color", "purchase"],
    data: labels.map((l) => [l.code, l.code, l.name ?? "", l.size ?? "", l.color ?? "", l.purchase ?? ""]),
  }, { newline: "\r\n" });
}

// ---------- settings and reserved numbers ----------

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

/** Set aside the next N item numbers for a roll of stick-on-later labels. Numbers come from the database sequence, so they can't repeat. */
export async function reserveLabelRun(tx: Tx, count: number, userId?: string | null): Promise<{ from: string; to: string; count: number; codes: string[] }> {
  if (!Number.isInteger(count) || count < 1 || count > MAX_LABELS) throw new UserError(`Choose between 1 and ${MAX_LABELS.toLocaleString()} labels.`);
  const rows = await reserveLabels(tx, count, userId);
  return { from: rows[0].item_code, to: rows[rows.length - 1].item_code, count: rows.length, codes: rows.map((r) => r.item_code) };
}

/** How many numbered labels are printed (or reserved) but not yet stuck on anything. */
export async function reservedUnused(tx: Tx): Promise<{ count: number; first: string | null; last: string | null }> {
  const r = (await tx<{ count: number; first: string | null; last: string | null }[]>`
    select count(*)::int as count, min(item_code) filter (where item_seq = m.lo) as first, min(item_code) filter (where item_seq = m.hi) as last
    from items, (select min(item_seq) as lo, max(item_seq) as hi from items where status = 'reserved_label') m
    where status = 'reserved_label'`)[0];
  return r ?? { count: 0, first: null, last: null };
}

// ---------- helpers for the print center ----------

export type ItemParams = { items?: string | null; from?: string | null; to?: string | null; lot?: string | null; since?: string | null };

/** Turn page or link parameters (?items=ITM-..,ITM-.. or ?from=&to= or ?lot= or ?since=today|week, meaning the last 24 hours or 7 days) into an item query. */
export function itemQueryFromParams(p: ItemParams): ItemQuery {
  const q: ItemQuery = {};
  const codes = parseItemCodes(p.items);
  if (codes.length) q.codes = codes;
  if (p.from?.trim() || p.to?.trim()) { q.from = p.from?.trim() || null; q.to = p.to?.trim() || null; }
  if (p.lot) { if (!/^[0-9a-f-]{36}$/i.test(p.lot)) throw new UserError("That purchase wasn't found."); q.lotId = p.lot; }
  // rolling windows, not calendar days: the server's clock is not in her time zone
  if (p.since === "today" || p.since === "week") q.since = new Date(Date.now() - (p.since === "week" ? 7 : 1) * 24 * 60 * 60 * 1000);
  return q;
}
export function hasItemQuery(p: ItemParams): boolean {
  return !!(p.items?.trim() || p.from?.trim() || p.to?.trim() || p.lot || p.since === "today" || p.since === "week");
}

/** Shortcuts for "labels for new items": what was added lately, and recent purchases. Counts only, no money. */
export async function recentLabelGroups(tx: Tx): Promise<{ today: number; week: number; purchases: { id: string; lot_code: string; supplier_name: string | null; purchase_date: string | null; items: number }[] }> {
  const start = new Date(Date.now() - 24 * 60 * 60 * 1000), weekStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const c = (await tx<{ today: number; week: number }[]>`
    select count(*) filter (where created_at >= ${start})::int as today, count(*) filter (where created_at >= ${weekStart})::int as week
    from items where status <> 'reserved_label'`)[0];
  const purchases = await tx<{ id: string; lot_code: string; supplier_name: string | null; purchase_date: string | null; items: number }[]>`
    select l.id, l.lot_code, l.supplier_name, l.purchase_date::text as purchase_date, count(i.id)::int as items
    from lot_labels l join items i on i.lot_id = l.id
    group by l.id, l.lot_code, l.supplier_name, l.purchase_date
    order by max(i.created_at) desc limit 6`;
  return { today: c.today, week: c.week, purchases };
}

export async function showsForLabels(tx: Tx) {
  return tx<{ id: string; title: string; status: string; scheduled_at: Date | null; items: number }[]>`
    select s.id, s.title, s.status, s.scheduled_at, (select count(*)::int from show_items si where si.show_id = s.id) as items
    from shows s where s.status in ('planning','ready','live') order by s.scheduled_at nulls last, s.created_at desc limit 20`;
}
