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
  getCtx: async () => {
    if (!signedInAs) return null;
    const p = await t.asService(async (tx) => (await tx`select role, can_view_financials from profiles where user_id = ${signedInAs}`)[0]);
    return { userId: signedInAs, profile: { role: p.role }, canFin: p.role === "owner" || p.can_view_financials, isAdmin: p.role === "owner" || p.role === "partner",
      db: <T,>(fn: (tx: never) => Promise<T>) => t.asUser(signedInAs!, fn as never) };
  },
  // the same rule as the real can(): who handles orders
  can: (ctx: { profile: { role: string } }, area: string) => area === "fulfill" && ["owner", "partner", "fulfillment_assistant"].includes(ctx.profile.role),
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

// ------------------------------------------------------------------------------------------------------------
// Wave 2: print tracking, batches, rolls, purchase labels, 4 x 6 shipping labels, big runs, non-Western names
// ------------------------------------------------------------------------------------------------------------

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
  return ~c >>> 0;
}
/** A real, valid PNG of solid gray, any size. */
function makePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc(height * (width + 1), 0x90);
  for (let y = 0; y < height; y++) raw[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** The header of a baseline JPEG with the given size. Enough for a PDF to embed it; the picture data itself is not needed here. */
function makeJpegHeader(width: number, height: number): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}
/** Where pictures were drawn on a PDF page: every "cm" matrix in the page's drawing instructions. */
async function imageBoxes(pdfBytes: Uint8Array) {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(0);
  const node = page.node.Contents() as unknown as { asArray?: () => unknown[] };
  const streams = node.asArray ? node.asArray().map((r) => doc.context.lookup(r as never)) : [node];
  let ops = "";
  for (const s of streams as { getContents?: () => Uint8Array; contents?: Uint8Array; dict?: { get: (k: unknown) => unknown } }[]) {
    const bytes = Buffer.from((s.getContents ? s.getContents() : s.contents) ?? []);
    try { ops += zlib.inflateSync(bytes).toString("latin1"); } catch { ops += bytes.toString("latin1"); }
  }
  return { page: { w: page.getWidth(), h: page.getHeight() }, pages: doc.getPageCount(), ops };
}

describe("printed tracking: a label counts as printed only when she says it printed", () => {
  let fresh: { id: string; item_code: string }[];
  const printedAt = (codes: string[]) => t.asUser(owner, async (tx) => (await tx`select item_code, label_printed_at from items where item_code in ${tx(codes)} order by item_seq`).map((r) => r.label_printed_at as Date | null));

  it("opening or downloading the PDF records nothing; 'They printed fine' records one print per label", async () => {
    fresh = await t.asUser(owner, (tx) => core.createItems(tx, { count: 6, quickName: "Tracked tee", userId: owner }));
    const codes = fresh.map((f) => f.item_code);
    const job = await t.asUser(assistant, (tx) => labels.createLabelJob(tx, { kind: "item", items: { codes: codes.slice(0, 4) }, format: "dk1209", symbology: "code128", userId: assistant, source: "test" }));
    expect(job).toMatchObject({ kind: "item", format: "dk1209", label_count: 4, status: "ready", reprint: false });
    expect(job.item_ids).toEqual(fresh.slice(0, 4).map((f) => f.id));

    // the download itself, through the real route
    signedInAs = assistant;
    const res = await (await import("@/app/api/labels/job/route")).GET(new Request(`http://localhost/api/labels/job?job=${job.id}&part=1`));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-label-part")).toBe("1/1");
    expect((await PDFDocument.load(new Uint8Array(await res.arrayBuffer()))).getPageCount()).toBe(4);
    expect(await printedAt(codes)).toEqual([null, null, null, null, null, null]);
    expect((await t.asUser(owner, (tx) => tx`select 1 from label_prints where job_id = ${job.id}`)).length).toBe(0);

    // "No, they didn't print": still nothing recorded, and the labels stay in "not printed yet"
    expect(await t.asUser(assistant, (tx) => labels.confirmLabelJob(tx, job.id, false, assistant))).toEqual({ status: "not_printed", recorded: 0, reprints: 0 });
    expect(await printedAt(codes)).toEqual([null, null, null, null, null, null]);

    // she prints again from the same job and this time it worked
    const ok = await t.asUser(assistant, (tx) => labels.confirmLabelJob(tx, job.id, true, assistant));
    expect(ok).toEqual({ status: "printed", recorded: 4, reprints: 0 });
    const at = await printedAt(codes);
    expect(at.slice(0, 4).every((d) => d instanceof Date)).toBe(true);
    expect(at.slice(4)).toEqual([null, null]);
    // tapping yes twice does not double count
    expect(await t.asUser(assistant, (tx) => labels.confirmLabelJob(tx, job.id, true, assistant))).toEqual({ status: "printed", recorded: 0, reprints: 0 });
    const rows = await t.asUser(owner, (tx) => tx`select kind, format, reprint, reason, printed_by from label_prints where job_id = ${job.id}`);
    expect(rows.length).toBe(4);
    expect(rows.every((r) => r.kind === "item" && r.format === "dk1209" && r.reprint === false && r.reason === null && r.printed_by === assistant)).toBe(true);
  });

  it("'only labels not printed yet' leaves out what already printed, per list, per purchase and per batch", async () => {
    const codes = fresh.map((f) => f.item_code);
    const left = await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { codes, unprintedOnly: true }));
    expect(left.map((l) => l.code)).toEqual(codes.slice(4));
    expect(await t.asUser(assistant, (tx) => labels.printedSplit(tx, { codes }))).toEqual({ total: 6, printed: 4, unprinted: 2 });
    // through the link parameters, the way the page and old bookmarks ask
    const q = labels.itemQueryFromParams({ items: codes.join(","), unprinted: "1" });
    expect((await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, q))).length).toBe(2);
    // per purchase: the 100 items from the purchase in this file have never been confirmed
    expect(await t.asUser(assistant, (tx) => labels.printedSplit(tx, { lotId }))).toEqual({ total: 100, printed: 0, unprinted: 100 });
    const lotJob = await t.asUser(assistant, (tx) => labels.createLabelJob(tx, { kind: "item", items: { lotId, from: items[0].item_code, to: items[39].item_code }, format: "thermal2x1", symbology: "qr", userId: assistant }));
    await t.asUser(assistant, (tx) => labels.confirmLabelJob(tx, lotJob.id, true, assistant));
    const rest = await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { lotId, unprintedOnly: true }));
    expect(rest.length).toBe(60);
    expect(rest[0].code).toBe(items[40].item_code);
    // "everything not printed yet" means things on hand: blank reserved numbers and shipped items are not offered
    const all = await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { unprintedOnly: true }));
    expect(all.some((l) => l.blank)).toBe(false);
    const groups = await t.asUser(assistant, (tx) => labels.recentLabelGroups(tx));
    expect(groups.unprinted).toBe(all.length);
    expect(groups.purchases[0]).toMatchObject({ lot_code: lotCode, items: 100, unprinted: 60 });
    // items she labeled some other way can be cleared from the list without inventing a print record
    const cleared = await t.asUser(assistant, (tx) => labels.markAlreadyLabeled(tx, { codes: codes.slice(4) }));
    expect(cleared).toBe(2);
    expect((await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, { codes, unprintedOnly: true }))).length).toBe(0);
    expect((await t.asUser(owner, (tx) => tx`select 1 from label_prints p join items i on i.id = p.item_id where i.item_code in ${tx(codes.slice(4))}`)).length).toBe(0);
  });

  it("keeps a reprint history with the reason", async () => {
    const code = fresh[0].item_code;
    await expect(t.asUser(assistant, (tx) => labels.createLabelJob(tx, { kind: "item", items: { codes: [code] }, format: "dk1209", symbology: "code128", reprint: true, userId: assistant }))).rejects.toThrow(/why the label is being printed again/);
    for (const reason of ["damaged", "wrong_size"]) {
      const job = await t.asUser(assistant, (tx) => labels.createLabelJob(tx, { kind: "item", items: { codes: [code] }, format: "dk1209", symbology: "code128", reprint: true, reason, userId: assistant }));
      expect(job).toMatchObject({ reprint: true, reason, label_count: 1 });
      expect(await t.asUser(assistant, (tx) => labels.confirmLabelJob(tx, job.id, true, assistant))).toEqual({ status: "printed", recorded: 1, reprints: 1 });
    }
    const first = (await t.asUser(owner, (tx) => tx`select label_printed_at from items where item_code = ${code}`))[0].label_printed_at as Date;
    const history = await t.asUser(assistant, (tx) => labels.printHistory(tx, code));
    expect(history.map((h) => [h.reprint, h.reason])).toEqual([[true, "wrong_size"], [true, "damaged"], [false, null]]);
    expect(history[2].printed_at.getTime()).toBe(first.getTime()); // "first printed" never moves
    // printing an already-printed item again through an ordinary job is still recorded as a reprint
    const [brandNew] = await t.asUser(owner, (tx) => core.createItems(tx, { count: 1, quickName: "Never printed", userId: owner }));
    const again = await t.asUser(assistant, (tx) => labels.createLabelJob(tx, { kind: "item", items: { codes: [code, brandNew.item_code] }, format: "dk1209", symbology: "code128", userId: assistant }));
    expect(await t.asUser(assistant, (tx) => labels.confirmLabelJob(tx, again.id, true, assistant))).toEqual({ status: "printed", recorded: 2, reprints: 1 });
    // an accountant can open label PDFs but can't record printing
    const accountant = await t.makeUser("accountant");
    await expect(t.asUser(accountant, (tx) => labels.createLabelJob(tx, { kind: "item", items: { codes: [code] }, format: "dk1209", symbology: "code128", userId: accountant }))).rejects.toThrow();
  });

  it("prints by shelf range in shelf order, where A-2 comes before A-10", async () => {
    const spots = await t.asUser(assistant, async (tx) => (await tx`insert into locations(code, kind) values ('T-2','bin'), ('T-10','bin'), ('T-10-1','bin'), ('T-11','bin') returning id, code`));
    const id = (c: string) => spots.find((s) => s.code === c)!.id as string;
    const six = await t.asUser(owner, (tx) => core.createItems(tx, { count: 4, quickName: "Shelf thing", userId: owner }));
    await t.asUser(owner, async (tx) => {
      await core.moveItems(tx, [six[0].id], id("T-11")); await core.moveItems(tx, [six[1].id], id("T-2"));
      await core.moveItems(tx, [six[2].id], id("T-10")); await core.moveItems(tx, [six[3].id], id("T-10-1"));
    });
    const pick = (from: string, to: string) => t.asUser(assistant, async (tx) => (await labels.loadItemLabels(tx, labels.itemQueryFromParams({ shelf_from: from, shelf_to: to }))).map((l) => l.code));
    expect(await pick("T-2", "T-10")).toEqual([six[1].item_code, six[2].item_code, six[3].item_code]); // T-10's own bins are included, T-11 is not
    expect(await pick("t-10", "t-2")).toEqual([]); // backwards is empty rather than a surprise
    expect(await pick("T-11", "T-11")).toEqual([six[0].item_code]);
    await expect(pick("T 2;", "T-10")).rejects.toThrow(/like A-01/);
  });
});

describe("preprinted rolls for getting organized", () => {
  it("reserves a roll once, prints it in parts, tracks what is left, and retires a damaged label for good", async () => {
    const before = await t.asUser(assistant, (tx) => labels.labelsLeft(tx));
    const roll = await t.asUser(assistant, (tx) => labels.reserveLabelRun(tx, 1200, assistant, "Garage push"));
    expect(roll.count).toBe(1200); expect(roll.batchCode).toMatch(/^BAT-/);
    const job = await t.asUser(assistant, (tx) => labels.createLabelJob(tx, { kind: "item", items: { batch: roll.batchId }, format: "dk1209", symbology: "code128", userId: assistant }));
    expect(job.label_count).toBe(1200); expect(job.batch_id).toBe(roll.batchId);
    expect(labels.partsFor(1200).map((p) => [p.part, p.of, p.count])).toEqual([[1, 3, 500], [2, 3, 500], [3, 3, 200]]);
    // the numbers are reserved once: every part is cut from the same frozen list, nothing overlaps and nothing is missed
    const seen: string[] = [];
    for (const p of [1, 2, 3]) seen.push(...(await t.asUser(assistant, (tx) => labels.loadJobLabels(tx, job, p))).labels.map((l) => (l as { code: string }).code));
    expect(seen).toEqual(roll.codes);
    await expect(t.asUser(assistant, (tx) => labels.loadJobLabels(tx, job, 4))).rejects.toThrow(/3 parts/);
    // the last part as a real PDF through the real route: 200 pages on DK-1209 paper
    signedInAs = assistant;
    const res = await (await import("@/app/api/labels/job/route")).GET(new Request(`http://localhost/api/labels/job?job=${job.id}&part=3`));
    expect(res.headers.get("content-disposition")).toMatch(/item-labels-part-3-of-3-dk1209\.pdf/);
    const pdf = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()));
    expect([pdf.getPageCount(), Math.round(pdf.getPage(0).getWidth() / MM)]).toEqual([200, 62]);
    await t.asUser(assistant, (tx) => labels.confirmLabelJob(tx, job.id, true, assistant));

    // an old style range link for the same 1,200 no longer fails: it offers the parts
    const legacy = await (await import("@/app/api/labels/items/route")).GET(new Request(`http://localhost/api/labels/items?from=${roll.from}&to=${roll.to}&format=dk1209`));
    expect(legacy.status).toBe(200); expect(legacy.headers.get("content-type")).toMatch(/text\/html/);
    const html = await legacy.text();
    expect(html).toMatch(/1,200 labels, in 3 parts/);
    expect((html.match(/part=\d/g) ?? []).length).toBe(3);
    const badPart = await (await import("@/app/api/labels/items/route")).GET(new Request(`http://localhost/api/labels/items?from=${roll.from}&to=${roll.to}&part=9`));
    expect(badPart.status).toBe(400);

    // use three, throw one away
    const intake = await import("@/server/intake");
    for (const code of roll.codes.slice(0, 3)) await t.asUser(assistant, (tx) => intake.floorSave(tx, { labelCode: code, userId: assistant }));
    expect(await t.asUser(assistant, (tx) => labels.voidLabel(tx, roll.codes[3].toLowerCase(), "damaged"))).toEqual({ code: roll.codes[3] });
    const mine = (await t.asUser(assistant, (tx) => labels.listRolls(tx))).find((r) => r.id === roll.batchId)!;
    expect(mine).toMatchObject({ batch_code: roll.batchCode, note: "Garage push", total: 1200, unused: 1196, used: 3, voided: 1, printed: true, first: roll.from, last: roll.to, next_unused: roll.codes[4] });
    const left = await t.asUser(assistant, (tx) => labels.labelsLeft(tx));
    expect(left.left).toBe(before.left + 1196);
    expect(left.onRolls).toBeGreaterThanOrEqual(1196);

    // a thrown-away number can never come back: not onto an item, not from a later roll
    await expect(t.asUser(assistant, (tx) => intake.floorSave(tx, { labelCode: roll.codes[3], userId: assistant }))).rejects.toThrow(/already on another item/);
    await expect(t.asUser(assistant, (tx) => labels.voidLabel(tx, roll.codes[3], "damaged"))).rejects.toThrow(/already thrown away/);
    await expect(t.asUser(assistant, (tx) => labels.voidLabel(tx, roll.codes[0], "lost"))).rejects.toThrow(/already on an item/);
    await expect(t.asUser(assistant, (tx) => labels.voidLabel(tx, roll.codes[5], "bored"))).rejects.toThrow(/what happened/);
    const next = await t.asUser(assistant, (tx) => labels.reserveLabelRun(tx, 2, assistant));
    expect(Number(next.from.slice(4))).toBe(Number(roll.to.slice(4)) + 1);
    const voided = (await t.asUser(owner, (tx) => tx`select status, label_void_reason from items where item_code = ${roll.codes[3]}`))[0];
    expect(voided).toMatchObject({ status: "removed", label_void_reason: "damaged" });
    // reprinting what is left of a roll offers only the unused labels
    const unused = await t.asUser(assistant, (tx) => labels.loadItemLabels(tx, labels.itemQueryFromParams({ batch: roll.batchCode, unused: "1" })));
    expect(unused.length).toBe(1196); expect(unused[0].code).toBe(roll.codes[4]);
    await expect(t.asUser(assistant, (tx) => labels.reserveLabelRun(tx, 5001, assistant))).rejects.toThrow(/between 1 and 5,000/);
  });
});

describe("purchase labels for boxes and bags", () => {
  it("prints the purchase number as a scannable code with supplier, date and count, and never money", async () => {
    const lot = await t.asUser(owner, async (tx) => {
      const s = (await tx`insert into suppliers(name) values ('Goodwill Bins Lincoln') returning id`)[0].id;
      return (await tx`insert into purchase_lots(supplier_id, purchase_date, merchandise_cents, shipping_cents, qty_purchased, cost_basis) values (${s}, '2026-12-01', 4321900, 0, 48, 'verified') returning id, lot_code`)[0];
    });
    const { labels: ls, lotIds } = await t.asUser(assistant, (tx) => labels.loadLotLabels(tx, [lot.lot_code.toLowerCase()], 3)); // a helper, with no money access, three boxes
    expect(lotIds).toEqual([lot.id]);
    expect(ls).toEqual(Array(3).fill({ kind: "lot", code: lot.lot_code, supplier: "Goodwill Bins Lincoln", date: "2026-12-01", count: 48 }));
    for (const format of labels.STICKER_FORMATS) for (const symbology of ["code128", "qr"] as const) {
      const r = await labels.renderLabels(ls, { format, symbology });
      expect(r.payloads).toEqual([lot.lot_code, lot.lot_code, lot.lot_code]);
      const text = r.texts.join(" ");
      expect(text).toContain(lot.lot_code); expect(text).toMatch(/Goodwill Bi/); expect(text).toMatch(/Dec 1, 2026/); expect(text).toMatch(/48 pieces/);
      expect(text).not.toMatch(/\$|43,?219|4321900|cost|paid/i);
    }
    await expect(labels.renderLabels(ls, { format: "hangtag", symbology: "code128" })).rejects.toThrow(/Hangtags are for items/);
    // the printed code decodes to the purchase number, and scanning that resolves to the purchase
    const bc = await labels.makeBarcode("code128", lot.lot_code, { w: 62 * MM - 12, h: 30 }, 300);
    const decoded = decode(bc.png, BarcodeFormat.CODE_128);
    expect(decoded).toBe(lot.lot_code);
    expect(decode((await labels.makeBarcode("qr", lot.lot_code, { w: 60, h: 60 }, 300)).png, BarcodeFormat.QR_CODE)).toBe(lot.lot_code);
    expect(await t.asUser(assistant, (tx) => core.resolveScan(tx, decoded))).toMatchObject({ kind: "lot", id: lot.id, code: lot.lot_code });
    // the download link, and a tracked job
    signedInAs = assistant;
    const res = await (await import("@/app/api/labels/lots/route")).GET(new Request(`http://localhost/api/labels/lots?lot=${lot.id}&copies=2&format=dk1209`));
    expect(res.status).toBe(200);
    expect((await PDFDocument.load(new Uint8Array(await res.arrayBuffer()))).getPageCount()).toBe(2);
    expect((await (await import("@/app/api/labels/lots/route")).GET(new Request("http://localhost/api/labels/lots?lot=LOT-999999"))).status).toBe(400);
    const job = await t.asUser(assistant, (tx) => labels.createLabelJob(tx, { kind: "lot", lots: [lot.id], copies: 2, format: "dk1209", symbology: "code128", userId: assistant }));
    expect(job).toMatchObject({ kind: "lot", label_count: 2, copies: 2 });
    expect((await t.asUser(assistant, (tx) => labels.confirmLabelJob(tx, job.id, true, assistant))).recorded).toBe(2);
    expect((await t.asUser(owner, (tx) => tx`select kind, lot_id from label_prints where job_id = ${job.id}`)).every((r) => r.kind === "lot" && r.lot_id === lot.id)).toBe(true);
  });
});

describe("standard 4 x 6 inch shipping labels", () => {
  it("puts a picture label on a 4 x 6 inch page without cropping, and passes a PDF through untouched", async () => {
    // an upright picture with the same shape as the page fills it exactly
    const upright = await labels.shippingLabelPdf(makePng(400, 600), "image/png");
    expect(upright).toMatchObject({ passthrough: false, rotated: false });
    const a = await imageBoxes(upright.pdf);
    expect([a.pages, a.page.w, a.page.h]).toEqual([1, 288, 432]); // 4 x 6 inches at 72 points per inch
    expect(a.ops).toMatch(/288 0 0 432 0 0 cm/);
    // a squarer picture is shrunk to fit the width and centered; nothing hangs off the page
    const square = await imageBoxes((await labels.shippingLabelPdf(makePng(500, 500), "image/png")).pdf);
    expect([square.page.w, square.page.h]).toEqual([288, 432]);
    expect(square.ops).toMatch(/1 0 0 1 0 72 cm/); expect(square.ops).toMatch(/288 0 0 288 0 0 cm/);
    // a sideways picture (a 6 x 4 label saved landscape) is turned so it still fills the page
    const wide = await labels.shippingLabelPdf(makeJpegHeader(1800, 1200), "image/jpeg");
    expect(wide.rotated).toBe(true);
    const w = await imageBoxes(wide.pdf);
    expect([w.page.w, w.page.h]).toEqual([288, 432]);
    expect(w.ops).toMatch(/432 0 0 288 0 0 cm/); // drawn 6 in long by 4 in, then turned a quarter turn
    // a PDF label is not re-made at all
    const original = await (await PDFDocument.create().then(async (d) => { d.addPage([288, 432]); return d; })).save();
    const through = await labels.shippingLabelPdf(original, "application/pdf");
    expect(through.passthrough).toBe(true);
    expect(Buffer.from(through.pdf).equals(Buffer.from(original))).toBe(true);
    await expect(labels.shippingLabelPdf(Buffer.from("hello"), "image/png")).rejects.toThrow(/isn't a PDF, PNG or JPG/);
  });

  it("serves it only to people who handle orders or are cleared for money, exactly like the order's own label link", async () => {
    const storage = await import("@/lib/storage");
    const path = await storage.putFile("documents/2026/ship-test.png", makePng(800, 1200), "image/png");
    const orderId = await t.asUser(owner, async (tx) => {
      const doc = (await tx`insert into documents(kind, storage_path, filename, mime) values ('shipping_label', ${path}, 'label.png', 'image/png') returning id`)[0].id;
      return (await tx`insert into orders(buyer, label_document_id) values ('A buyer', ${doc}) returning id`)[0].id as string;
    });
    const noLabel = await t.asUser(owner, async (tx) => (await tx`insert into orders(buyer) values ('No label') returning id`)[0].id as string);
    const receipt = await t.asUser(owner, async (tx) => {
      const doc = (await tx`insert into documents(kind, storage_path, filename, mime) values ('receipt', ${path}, 'receipt.png', 'image/png') returning id`)[0].id;
      return (await tx`insert into orders(buyer, label_document_id) values ('Wrong kind', ${doc}) returning id`)[0].id as string;
    });
    const route = await import("@/app/api/labels/shipping/route");
    const get = (id: string) => route.GET(new Request(`http://localhost/api/labels/shipping?order=${id}`));
    const fulfill = await t.makeUser("fulfillment_assistant"), photographer = await t.makeUser("photographer"), partnerNoFin = await t.makeUser("partner", { fin: false });
    const off = await t.makeUser("fulfillment_assistant", { active: false });

    signedInAs = null; expect((await get(orderId)).status).toBe(401);
    for (const who of [assistant, photographer]) { signedInAs = who; expect((await get(orderId)).status, "floor staff who don't handle orders").toBe(403); }
    // someone turned off never gets a context at all in the real app; the lookup itself must still refuse them
    expect((await t.asUser(off, (tx) => tx`select app.is_active() as ok`))[0].ok).toBe(false);
    for (const who of [fulfill, partnerNoFin, owner]) {
      signedInAs = who;
      const res = await get(orderId);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      expect(res.headers.get("cache-control")).toMatch(/no-store/);
      expect(res.headers.get("x-label-paper")).toBe("4 in x 6 in");
      const pdf = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()));
      expect([pdf.getPageCount(), pdf.getPage(0).getWidth(), pdf.getPage(0).getHeight()]).toEqual([1, 288, 432]);
    }
    signedInAs = fulfill;
    expect((await get(noLabel)).status).toBe(404);
    expect((await get(receipt)).status).toBe(404); // a receipt can never be fetched through this door
    expect((await get("not-an-id")).status).toBe(404);
  });
});

describe("names with characters the label font doesn't have", () => {
  it("keeps Western accents, strips accents the font lacks, and marks anything else with a visible ?", async () => {
    const { PDFDocument: Doc, StandardFonts } = await import("pdf-lib");
    const font = await (await Doc.create()).embedFont(StandardFonts.Helvetica);
    expect(labels.printable(font, "Chloé Señorita blüse")).toBe("Chloé Señorita blüse");       // already printable: untouched
    expect(labels.printable(font, "Łódź Dvořák Škoda")).toBe("Lódz Dvorák Škoda");               // base letter kept, accent dropped only where needed
    expect(labels.printable(font, "Hermès “Kelly” – mini")).toBe("Hermès “Kelly” – mini");
    expect(labels.printable(font, "Dress 👗 new")).toBe("Dress ? new");
    expect(labels.printable(font, "着物 kimono")).toBe("? kimono");                               // a run of unprintable characters is one mark
    expect(labels.printable(font, "👩🏽‍🦰 doll")).toBe("? doll");                                  // one emoji made of several parts is one mark
    expect(labels.printable(font, "Платье")).toBe("?");
    expect(labels.unprintableCount("Chloé Łódź")).toBe(0);
    expect(labels.unprintableCount("着物 👗")).toBe(3);
    // on a real label: nothing vanishes without a trace
    const r = await labels.renderLabels([{ kind: "item", code: "ITM-000001", name: "Mini 着物 Łódź", size: "M", color: "Blå", purchase: null }], { format: "dk1209", symbology: "code128" });
    expect(r.texts).toContain("Mini ? Lódz");
    expect(r.texts.join(" ")).toContain("Blå");
    expect(r.payloads).toEqual(["ITM-000001"]); // the barcode is untouched
  });
});
