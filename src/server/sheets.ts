// Reading spreadsheets that arrive through "Add from a file". The importers all read CSV, so an Excel workbook (.xlsx)
// is turned into a CSV copy of its first sheet; the original file is kept untouched. The older binary Excel format
// (.xls) can't be read without a library this app doesn't have, so it is reported plainly instead of guessed at.
// No Next.js imports, so tests call these directly.
import { strFromU8, unzipSync } from "fflate";
import { UserError } from "@/server/core";

const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
const csvCell = (v: string) => (/[",\r\n]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** Column letters to a 0-based index: A = 0, Z = 25, AA = 26. */
export function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** An Excel day number (days since 1899-12-30, the 1900 leap year bug included) to YYYY-MM-DD. */
export function excelDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return null;
  const ms = Math.round((serial - 25569) * 86400 * 1000); // 25569 = 1970-01-01
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

/** The first sheet of an .xlsx workbook as CSV text. Dates formatted as dates become YYYY-MM-DD; everything else is copied as stored. */
export function xlsxToCsv(bytes: Uint8Array, maxRows = 50_000): { csv: string; sheet: string; rows: number; sheets: number } {
  if (!(bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b)) throw new UserError("That file doesn't look like an Excel workbook (.xlsx). Save it from Excel or Numbers as .xlsx or CSV and try again.");
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(bytes, { filter: (f) => /^xl\/(workbook\.xml|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml|_rels\/workbook\.xml\.rels)$/.test(f.name) }); }
  catch { throw new UserError("That workbook couldn't be opened. Save it again as .xlsx or CSV and try once more."); }
  const xml = (name: string) => (files[name] ? strFromU8(files[name]) : "");
  const shared = [...xml("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unesc([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
  // which cell styles are dates
  const styles = xml("xl/styles.xml");
  const isDateCode = (code: string) => { const f = unesc(code).replace(/\[[^\]]*\]|"[^"]*"|\\./g, ""); return /[dy]/i.test(f) || (/m/i.test(f) && !/[hs]/i.test(f)); };
  const customDate = new Set([...styles.matchAll(/<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)].filter((m) => isDateCode(m[2])).map((m) => Number(m[1])));
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? "";
  const dateStyle = [...xfs.matchAll(/<xf\b[^>]*>/g)].map((m) => { const id = Number(/numFmtId="(\d+)"/.exec(m[0])?.[1] ?? 0); return BUILTIN_DATE_FORMATS.has(id) || customDate.has(id); });
  const rels = new Map([...xml("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map((m) => [/Id="([^"]+)"/.exec(m[0])?.[1] ?? "", /Target="([^"]+)"/.exec(m[0])?.[1] ?? ""]));
  const sheets = [...xml("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)].map((m) => ({ name: unesc(/name="([^"]+)"/.exec(m[0])?.[1] ?? ""), target: rels.get(/r:id="([^"]+)"/.exec(m[0])?.[1] ?? "") ?? "" }));
  const first = sheets[0];
  if (!first?.target) throw new UserError("That workbook has no sheets to read.");
  const raw = xml(`xl/${first.target.replace(/^\/?xl\//, "")}`);
  const out: string[] = [];
  let n = 0;
  for (const r of raw.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    if (++n > maxRows + 1) throw new UserError(`That sheet has more than ${maxRows.toLocaleString()} rows. Split it into smaller files.`);
    const cells: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1];
      const idx = ref ? colIndex(ref) : cells.length;
      const t = /t="([^"]+)"/.exec(attrs)?.[1] ?? "n";
      const s = Number(/s="(\d+)"/.exec(attrs)?.[1] ?? -1);
      const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? "")?.[1];
      const inline = [...(c[2] ?? "").matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join("");
      let val = "";
      if (t === "s") val = v !== undefined ? shared[Number(v)] ?? "" : "";
      else if (t === "inlineStr") val = unesc(inline);
      else if (t === "b") val = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
      else if (v !== undefined) {
        val = unesc(v);
        if ((t === "n" || t === "d") && s >= 0 && dateStyle[s] && /^-?\d+(\.\d+)?$/.test(val)) val = excelDate(Number(val)) ?? val;
      }
      while (cells.length < idx) cells.push("");
      cells[idx] = val;
    }
    out.push(cells.map(csvCell).join(","));
  }
  return { csv: out.join("\r\n") + "\r\n", sheet: first.name, rows: Math.max(0, out.length - 1), sheets: sheets.length };
}

/** True for the old binary Excel format (.xls), which starts with the OLE compound file signature. */
export function isOldExcel(bytes: Uint8Array): boolean {
  return bytes.length > 8 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
}
