import { beforeAll, describe, expect, it, vi } from "vitest";
import zlib from "zlib";
import { PDFDocument } from "pdf-lib";
import { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from "@zxing/library";
import { testDb } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let core: typeof import("@/server/core");
let labels: typeof import("@/server/labels");
let owner: string, assistant: string;
let lotId: string, lotCode: string;
let items: { id: string; item_code: string; item_seq: number }[];

const MM = 72 / 25.4;

// The route handlers ask "who is signed in?" through Next.js cookies, which don't exist in a test run.
// Only that one question is replaced; the handlers still run their real code against the real database as that user.
let signedInAs: string | null = null;
vi.mock("@/lib/auth", () => ({
  getCtx: async () => (signedInAs ? { userId: signedInAs, db: <T,>(fn: (tx: never) => Promise<T>) => t.asUser(signedInAs!, fn as never) } : null),
}));

beforeAll(async () => {
  t = await testDb("labels");
  core = await import("@/server/core"); labels = await import("@/server/labels");
  owner = await t.makeUser("owner"); assistant = await t.makeUser("inventory_assistant");
  await t.asUser(owner, async (tx) => {
    const productId = (await tx`insert into products(name, brand, retail_cents) values ('Wrap Dress With A Very Long Descriptive Name That Must Be Cut Short','Lulus', 6800) returning id`)[0].id;
    const lines = [];
    for (const s of ["S", "M", "L", "XL"]) lines.push({ variantId: (await tx`insert into variants(product_id, size, color) values (${productId}, ${s}, 'Sage') returning id`)[0].id as string, qty: 25 });
    const lot = (await tx`insert into purchase_lots(merchandise_cents, shipping_cents, qty_purchased, cost_basis) values (777700, 1300, 100, 'verified') returning id, lot_code`)[0];
    lotId = lot.id; lotCode = lot.lot_code;
    items = await core.createBatch(tx, { productId, lotId, lines, userId: owner });
    await core.allocateLotCosts(tx, lotId, owner); // every item now has a real cost of $77.90 that must never reach a label
  });
});

// ---- a tiny PNG reader (8-bit RGB / RGBA / gray, not interlaced) so the test can look at the real pixels ----
function readPng(buf: Buffer): { width: number; height: number; lum: Uint8ClampedArray } {
  expect(buf.subarray(1, 4).toString("ascii")).toBe("PNG");
  let p = 8, width = 0, height = 0, depth = 0, type = 0;
  const idat: Buffer[] = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), kind = buf.toString("ascii", p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (kind === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; type = data[9]; expect(data[12]).toBe(0); }
    if (kind === "IDAT") idat.push(data);
    p += 12 + len;
  }
  expect(depth).toBe(8);
  const ch = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[type];
  expect(ch, `png color type ${type}`).toBeTruthy();
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = width * ch;
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], row = y * (stride + 1) + 1, out = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[out + x - ch] : 0, b = y > 0 ? px[out - stride + x] : 0, c = x >= ch && y > 0 ? px[out - stride + x - ch] : 0;
      let v = raw[row + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[out + x] = v & 255;
    }
  }
  const lum = new Uint8ClampedArray(width * height);
  for (let i = 0; i < width * height; i++) {
    const o = i * ch;
    const g = ch >= 3 ? Math.round(0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2]) : px[o];
    const alpha = ch === 4 ? px[o + 3] : ch === 2 ? px[o + 1] : 255;
    lum[i] = Math.round((g * alpha + 255 * (255 - alpha)) / 255); // see-through pixels print as white paper
  }
  return { width, height, lum };
}

/** Read a barcode image back to text with a real decoder. Adds the white margin the label layout leaves around it. */
function decode(png: Buffer, format: BarcodeFormat): string {
  const img = readPng(png);
  const pad = 40, minH = 60;
  const reps = Math.max(1, Math.ceil(minH / img.height)); // 1D bars are rendered a few pixels tall and stretched on the label
  const w = img.width + 2 * pad, h = img.height * reps + 2 * pad;
  const lum = new Uint8ClampedArray(w * h).fill(255);
  for (let y = 0; y < img.height * reps; y++) lum.set(img.lum.subarray(Math.floor(y / reps) * img.width, (Math.floor(y / reps) + 1) * img.width), (y + pad) * w + pad);
  const reader = new MultiFormatReader();
  reader.setHints(new Map<DecodeHintType, unknown>([[DecodeHintType.POSSIBLE_FORMATS, [format]], [DecodeHintType.TRY_HARDER, true]]));
  const result = reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, w, h))));
  expect(result.getBarcodeFormat()).toBe(format);
  return result.getText();
}

describe("acceptance: 100 distinct printable labels", () => {
  let made: Awaited<ReturnType<typeof labels.loadItemLabels>>;

  it("loads label data as floor staff who cannot see any money", async () => {
    made = await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { from: items[0].item_code, to: items[99].item_code }));
    expect(made.length).toBe(100);
    expect(made[0]).toMatchObject({ kind: "item", code: items[0].item_code, size: "S", color: "Sage", purchase: lotCode, blank: false });
    expect(made[0].name).toMatch(/^Lulus Wrap Dress/);
    for (const l of made) expect(Object.keys(l).sort()).toEqual(["blank", "code", "color", "kind", "name", "purchase", "size"]);
    // same result from a list of item numbers and from the purchase
    const byList = await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { codes: labels.parseItemCodes(items.slice(0, 3).map((i) => i.item_code.toLowerCase()).join(", ")) }));
    expect(byList.map((l) => l.code)).toEqual(items.slice(0, 3).map((i) => i.item_code));
    expect((await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { lotId }))).length).toBe(100);
    expect((await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, labels.itemQueryFromParams({ since: "today" })))).length).toBe(100);
    expect(await t.asUser(assistant, (tx) => labels.recentLabelGroups(tx))).toMatchObject({ today: 100, week: 100, purchases: [{ lot_code: lotCode, items: 100 }] });
  });

  it("makes a 100 page PDF on Brother DK-1209 paper with 100 different scannable barcodes", async () => {
    const r = await labels.renderLabels(made, { format: "dk1209", symbology: "code128" });
    const pdf = await PDFDocument.load(r.pdf);
    expect(pdf.getPageCount()).toBe(100);
    for (const page of [pdf.getPage(0), pdf.getPage(99)]) {
      expect(page.getWidth()).toBeCloseTo(62 * MM, 3); expect(page.getHeight()).toBeCloseTo(29 * MM, 3);
    }
    expect(r.payloads.length).toBe(100);
    expect(new Set(r.payloads).size).toBe(100);
    expect(r.payloads).toEqual(items.map((i) => i.item_code));
    expect(r.symbologies.every((s) => s === "code128")).toBe(true); // ITM-000001 fits as Code 128, no fallback needed
    expect(r.minModuleMm).toBeGreaterThanOrEqual(0.25);
    // the long product name was cut to fit, the item number never is
    expect(r.texts.filter((x) => /^ITM-\d{6}$/.test(x)).length).toBe(100);
    expect(r.texts.some((x) => x.startsWith("Lulus Wrap Dress") && x.endsWith("..."))).toBe(true);
  });

  it("never prints cost", async () => {
    const cost = await t.asUser(owner, async (tx) => (await tx`select cost_cents from item_costs where item_id = ${items[0].id}`)[0].cost_cents as number);
    expect(cost).toBe(7790);
    for (const format of ["dk1209", "thermal2x1", "rollo4x6", "letter30", "hangtag"] as const)
      for (const symbology of ["code128", "qr"] as const) {
        const r = await labels.renderLabels(made.slice(0, 4), { format, symbology });
        const all = r.texts.join("\n");
        expect(all).not.toMatch(/\$|cost|price|paid|77\.90|7790|7,777|77\.77/i);
      }
    const csv = labels.itemsCsv(made);
    expect(csv).not.toMatch(/\$|cost|price|7790|77\.90/i);
  });

  it("exports a CSV with 100 rows for label software", async () => {
    const csv = labels.itemsCsv(made);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("item_number,barcode_value,name,size,color,purchase");
    expect(lines.length).toBe(101);
    expect(lines[1]).toBe(`${items[0].item_code},${items[0].item_code},Lulus Wrap Dress With A Very Long Descriptive Name That Must Be Cut Short,S,Sage,${lotCode}`);
    expect(new Set(lines.slice(1).map((l) => l.split(",")[1])).size).toBe(100);
  });

  it("lays out every paper size correctly", async () => {
    const sizes = async (format: Parameters<typeof labels.renderLabels>[1]["format"]) => {
      const r = await labels.renderLabels(made, { format, symbology: "code128" });
      const pdf = await PDFDocument.load(r.pdf);
      return { pages: pdf.getPageCount(), w: pdf.getPage(0).getWidth() / 72, h: pdf.getPage(0).getHeight() / 72, r };
    };
    const thermal = await sizes("thermal2x1");
    expect([thermal.pages, thermal.w, thermal.h]).toEqual([100, 2, 1]);
    const rollo = await sizes("rollo4x6");
    expect([rollo.pages, rollo.w, rollo.h]).toEqual([9, 4, 6]); // 12 small labels per sheet
    const letter = await sizes("letter30");
    expect([letter.pages, letter.w, letter.h]).toEqual([4, 8.5, 11]); // 30 per sheet
    const tag = await sizes("hangtag");
    expect([tag.pages, tag.w, tag.h]).toEqual([100, 2, 3.5]);
    for (const x of [thermal, rollo, letter, tag]) {
      expect(new Set(x.r.payloads).size).toBe(100);
      expect(x.r.minModuleMm).toBeGreaterThanOrEqual(0.25);
    }
  });

  it("refuses unknown item numbers instead of printing a wrong label", async () => {
    await expect(t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { codes: ["ITM-999999"] }))).rejects.toThrow(/in the system/);
    expect(() => labels.parseItemCodes("ITM-000001, banana")).toThrow(/isn't an item number/);
    await expect(labels.renderLabels([], { format: "dk1209", symbology: "code128" })).rejects.toThrow(/nothing to print/i);
  });
});

describe("barcodes really say what the label says", () => {
  it("decodes a generated Code 128 back to the item number", async () => {
    const sheet = labels.FORMATS.dk1209.sheet;
    const b = await labels.makeBarcode("code128", items[41].item_code, { w: sheet.cellW - 2 * sheet.padX, h: 24 }, sheet.dpi);
    expect(b.symbology).toBe("code128");
    expect(decode(b.png, BarcodeFormat.CODE_128)).toBe(items[41].item_code);
    // and it physically fits inside the label with its quiet zones
    expect(b.widthPt + 2 * b.quietPt).toBeLessThanOrEqual(sheet.cellW - 2 * sheet.padX + 0.01);
  });
  it("decodes a generated QR code back to the item number and to a bin payload", async () => {
    const b = await labels.makeBarcode("qr", items[7].item_code, { w: 60, h: 60 }, 300);
    expect(b.symbology).toBe("qr");
    expect(decode(b.png, BarcodeFormat.QR_CODE)).toBe(items[7].item_code);
    const loc = await labels.makeBarcode("qr", "LOC:A-03-02", { w: 60, h: 60 }, 300);
    expect(decode(loc.png, BarcodeFormat.QR_CODE)).toBe("LOC:A-03-02");
    const c = await labels.makeBarcode("code128", "LOC:A-03-02", { w: 160, h: 20 }, 300);
    expect(decode(c.png, BarcodeFormat.CODE_128)).toBe("LOC:A-03-02");
  });
  it("keeps Code 128 bars wide enough on every label size, including seven digit item numbers", () => {
    for (const f of ["dk1209", "thermal2x1", "rollo4x6", "letter30", "hangtag"] as const) {
      const s = labels.FORMATS[f].sheet;
      for (const code of ["ITM-000001", "ITM-999999", "ITM-1234567"])
        expect(labels.code128ModuleMm(code, s.cellW - 2 * s.padX, s.dpi), `${f} ${code}`).toBeGreaterThanOrEqual(0.25);
    }
  });
  it("switches to a QR code by itself when Code 128 bars would be too thin to scan", async () => {
    const s = labels.FORMATS.thermal2x1.sheet;
    const long = "LOC:GARAGE-RACK-12";
    expect(labels.code128ModuleMm(long, s.cellW - 2 * s.padX, s.dpi)).toBeLessThan(0.25);
    const b = await labels.makeBarcode("code128", long, { w: s.cellW - 2 * s.padX, h: s.cellH - 2 * s.padY }, s.dpi);
    expect(b.symbology).toBe("qr");
    expect(decode(b.png, BarcodeFormat.QR_CODE)).toBe(long);
    const r = await labels.renderLabels([{ kind: "location", code: "GARAGE-RACK-12", name: "Garage rack" }], { format: "thermal2x1", symbology: "code128" });
    expect(r.symbologies).toEqual(["qr"]);
    await expect(labels.makeBarcode("qr", "ITM-000001", { w: 10, h: 10 }, 203)).rejects.toThrow(/too small/);
  });
});

describe("preprinted numbers, bins and show labels", () => {
  it("reserves sequential unique numbers and prints them as write-in labels", async () => {
    const before = await t.asUser(assistant, async (tx) => (await tx`select max(item_seq)::int as n from items`)[0].n as number);
    const a = await t.asUser(assistant, (tx) => labels.reserveLabelRun(tx, 25, assistant));
    const b = await t.asUser(assistant, (tx) => labels.reserveLabelRun(tx, 5, assistant));
    const seqs = [...a.codes, ...b.codes].map((c) => Number(c.slice(4)));
    expect(seqs).toEqual(Array.from({ length: 30 }, (_, i) => before + 1 + i));
    expect(new Set([...a.codes, ...b.codes]).size).toBe(30);
    expect(a.codes.every((c) => !items.some((i) => i.item_code === c))).toBe(true);
    const rows = await t.asUser(assistant, (tx) => tx`select status, received_at from items where item_code in ${tx(a.codes)}`);
    expect(rows.every((r) => r.status === "reserved_label" && r.received_at === null)).toBe(true);
    const ls = await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { from: a.from, to: a.to }));
    expect(ls.length).toBe(25);
    expect(ls.every((l) => l.blank && l.name === null)).toBe(true);
    const r = await labels.renderLabels(ls, { format: "dk1209", symbology: "code128" });
    expect((await PDFDocument.load(r.pdf)).getPageCount()).toBe(25);
    expect(r.texts).toEqual(a.codes); // only the number is printed; the rest is a barcode and a blank line
    expect((await t.asUser(assistant, (tx) => labels.reservedUnused(tx)))).toEqual({ count: 30, first: a.from, last: b.to });
    await expect(t.asUser(assistant, (tx) => labels.reserveLabelRun(tx, 0, assistant))).rejects.toThrow(/between 1/);
  });

  it("prints bin labels that encode the LOC: prefix", async () => {
    await t.asUser(assistant, (tx) => tx`insert into locations(code, kind, name) values ('A-03-02','bin',null), ('A-03-03','bin','Denim'), ('B-01','shelf',null)`);
    const ls = await t.asUser(assistant, (tx) => labels.loadLocationLabels(tx, ["a-03-02", "A-03-03", "B-01"]));
    expect(ls.map((l) => l.code)).toEqual(["A-03-02", "A-03-03", "B-01"]);
    const r = await labels.renderLabels(ls, { format: "dk1209", symbology: "code128" });
    expect(r.payloads).toEqual(["LOC:A-03-02", "LOC:A-03-03", "LOC:B-01"]);
    expect(r.pages).toBe(3);
    expect(r.texts).toContain("A-03-02"); expect(r.texts).toContain("Denim");
    const rollo = await labels.renderLabels(ls, { format: "rollo4x6", symbology: "code128" });
    expect(rollo.pages).toBe(1); // three large bin labels on one 4 x 6 sheet
    await expect(t.asUser(assistant, (tx) => labels.loadLocationLabels(tx, ["Z-99-99"]))).rejects.toThrow(/in the system/);
    await expect(labels.renderLabels(ls, { format: "hangtag", symbology: "code128" })).rejects.toThrow(/Hangtags are for items/);
  });

  it("prints show labels with the show's running number and the item barcode", async () => {
    const showId = await t.asUser(owner, async (tx) => {
      const id = (await tx`insert into shows(title) values ('Friday night') returning id`)[0].id as string;
      await tx`insert into show_items(show_id, item_id, position, lot_number) values (${id}, ${items[2].id}, 1, 12), (${id}, ${items[0].id}, 2, 11), (${id}, ${items[1].id}, 3, null)`;
      return id;
    });
    const s = await t.asUser(assistant, (tx) => labels.loadShowLabels(tx, showId));
    expect(s.title).toBe("Friday night");
    expect(s.labels.map((l) => [l.number, l.code])).toEqual([[3, items[1].item_code], [11, items[0].item_code], [12, items[2].item_code]]);
    const r = await labels.renderLabels(s.labels, { format: "thermal2x1", symbology: "code128" });
    expect(r.payloads).toEqual([items[1].item_code, items[0].item_code, items[2].item_code]);
    expect(r.texts).toContain("11"); expect(r.texts).toContain("12");
    await expect(t.asUser(assistant, (tx) => labels.loadShowLabels(tx, "nope"))).rejects.toThrow(/wasn't found/);
  });

  it("remembers the default label, and only for the owner or a partner", async () => {
    expect(await t.asUser(assistant, (tx) => labels.getLabelSettings(tx))).toEqual({ format: "dk1209", symbology: "code128" });
    await t.asUser(owner, (tx) => labels.saveLabelSettings(tx, { format: "thermal2x1", symbology: "qr" }));
    expect(await t.asUser(assistant, (tx) => labels.getLabelSettings(tx))).toEqual({ format: "thermal2x1", symbology: "qr" });
    await expect(t.asUser(assistant, (tx) => labels.saveLabelSettings(tx, { format: "dk1209", symbology: "code128" }))).rejects.toThrow();
    await expect(t.asUser(owner, (tx) => labels.saveLabelSettings(tx, { format: "a4", symbology: "code128" }))).rejects.toThrow(/Choose/);
  });

  it("makes a one label test print for each paper size", async () => {
    for (const format of ["dk1209", "thermal2x1", "rollo4x6", "letter30", "hangtag"] as const) {
      for (const symbology of ["code128", "qr"] as const) {
        const r = await labels.renderLabels([{ kind: "test" }], { format, symbology });
        expect(r.pages).toBe(1); expect(r.payloads).toEqual(["TEST-LABEL"]); expect(r.symbologies).toEqual([symbology]);
      }
    }
  });
});

describe("label download links", () => {
  const get = async (mod: { GET: (req: Request) => Promise<Response> }, path: string) => mod.GET(new Request(`http://localhost${path}`));

  it("refuses people who aren't signed in", async () => {
    signedInAs = null;
    for (const [mod, path] of [
      [await import("@/app/api/labels/items/route"), "/api/labels/items?items=ITM-000001"],
      [await import("@/app/api/labels/csv/route"), "/api/labels/csv?items=ITM-000001"],
      [await import("@/app/api/labels/locations/route"), "/api/labels/locations?codes=A-03-02"],
      [await import("@/app/api/labels/show/route"), "/api/labels/show?show=x"],
      [await import("@/app/api/labels/test/route"), "/api/labels/test"],
    ] as const) {
      const res = await get(mod, path);
      expect(res.status, path).toBe(401);
      expect(res.headers.get("content-type")).toMatch(/text\/plain/);
    }
  });

  it("serves item labels as an inline PDF, in the saved default size unless the link says otherwise", async () => {
    signedInAs = assistant;
    const route = await import("@/app/api/labels/items/route");
    const res = await get(route, `/api/labels/items?from=${items[0].item_code}&to=${items[9].item_code}&format=dk1209&symbology=code128`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toMatch(/^inline; filename="item-labels-dk1209\.pdf"$/);
    expect(res.headers.get("cache-control")).toMatch(/no-store/);
    const pdf = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()));
    expect(pdf.getPageCount()).toBe(10);
    expect(pdf.getPage(0).getWidth()).toBeCloseTo(62 * MM, 3);
    // no size in the link: the default saved earlier in this file (2 x 1 inch) is used
    const byDefault = await get(route, `/api/labels/items?items=${items[0].item_code},${items[1].item_code}`);
    const pdf2 = await PDFDocument.load(new Uint8Array(await byDefault.arrayBuffer()));
    expect([pdf2.getPageCount(), pdf2.getPage(0).getWidth(), pdf2.getPage(0).getHeight()]).toEqual([2, 144, 72]);
    const tags = await get(route, `/api/labels/items?lot=${lotId}&format=hangtag`);
    expect((await PDFDocument.load(new Uint8Array(await tags.arrayBuffer()))).getPageCount()).toBe(100);
  });

  it("explains problems in plain words instead of sending a broken file", async () => {
    signedInAs = assistant;
    const route = await import("@/app/api/labels/items/route");
    const none = await get(route, "/api/labels/items");
    expect(none.status).toBe(400); expect(await none.text()).toMatch(/nothing to print/i);
    const bad = await get(route, "/api/labels/items?items=ITM-999999");
    expect(bad.status).toBe(400); expect(await bad.text()).toMatch(/in the system/);
    const junk = await get(route, "/api/labels/items?items=banana");
    expect(junk.status).toBe(400); expect(await junk.text()).toMatch(/isn't an item number/);
  });

  it("serves the CSV, bin labels, show labels and the test label", async () => {
    signedInAs = assistant;
    const csv = await get(await import("@/app/api/labels/csv/route"), `/api/labels/csv?lot=${lotId}`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/); expect(csv.headers.get("content-disposition")).toMatch(/attachment/);
    const body = await csv.text();
    expect(body.split("\r\n").length).toBe(101); expect(body).not.toMatch(/cost|\$/i);

    const bins = await get(await import("@/app/api/labels/locations/route"), "/api/labels/locations?codes=A-03-02,B-01&format=rollo4x6");
    expect(bins.status).toBe(200);
    const binPdf = await PDFDocument.load(new Uint8Array(await bins.arrayBuffer()));
    expect([binPdf.getPageCount(), binPdf.getPage(0).getWidth(), binPdf.getPage(0).getHeight()]).toEqual([1, 288, 432]);
    // hangtag makes no sense for a bin: falls back to a sticker size rather than failing
    expect((await get(await import("@/app/api/labels/locations/route"), "/api/labels/locations?codes=A-03-02&format=hangtag")).status).toBe(200);

    const showId = await t.asUser(owner, async (tx) => (await tx`select id from shows limit 1`)[0].id as string);
    const show = await get(await import("@/app/api/labels/show/route"), `/api/labels/show?show=${showId}&format=dk1209`);
    expect(show.status).toBe(200);
    expect((await PDFDocument.load(new Uint8Array(await show.arrayBuffer()))).getPageCount()).toBe(3);
    expect((await get(await import("@/app/api/labels/show/route"), "/api/labels/show?show=nope")).status).toBe(400);

    const test = await get(await import("@/app/api/labels/test/route"), "/api/labels/test?format=letter30");
    expect(test.status).toBe(200);
    const testPdf = await PDFDocument.load(new Uint8Array(await test.arrayBuffer()));
    expect([testPdf.getPageCount(), testPdf.getPage(0).getWidth(), testPdf.getPage(0).getHeight()]).toEqual([1, 612, 792]);
  });
});
