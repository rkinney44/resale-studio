// Whatnot spreadsheet work: the bulk listing file Whatnot's Seller Hub imports, and reading Whatnot's sales and payout files back in.
// Plain functions that take a transaction running as the signed-in user. No Next.js imports, so tests call them directly.
//
// What is verified (see docs/_notes/whatnot.md for sources):
// - The export columns and allowed values below were copied on 2026-12-15 from Whatnot's own bulk listing template
//   (the Google Sheet linked from help.whatnot.com article 7440530071821).
// - The sales file auto-detection knows the columns of Whatnot's "Financial report" exactly as documented at
//   developers.whatnot.com/reports on 2026-12-15. Any other file layout goes through the manual column matching.
import Papa from "papaparse";
import { unzipSync, strFromU8 } from "fflate";
import type { Tx } from "@/lib/db";
import { allocate } from "@/lib/money";
import { classifyScan } from "@/lib/codes";
import { UserError, recordSale, startImport, importOnce, finishImport } from "@/server/core";

// ---------- small helpers ----------

export async function getSetting<T>(tx: Tx, key: string): Promise<T | null> {
  const r = await tx`select value from settings where key = ${key}`;
  return r.length ? (r[0].value as T) : null;
}
export async function setSetting(tx: Tx, key: string, value: unknown): Promise<void> {
  await tx`insert into settings (key, value) values (${key}, ${tx.json(value as never)})
           on conflict (key) do update set value = excluded.value, updated_at = now()`;
}

export type WhatnotChannel = { id: string; fee_percent_bp: number; processing_percent_bp: number; processing_fixed_cents: number; fees_verified: boolean };
export async function whatnotChannel(tx: Tx): Promise<WhatnotChannel> {
  const r = await tx<WhatnotChannel[]>`select id, fee_percent_bp, processing_percent_bp, processing_fixed_cents, fees_verified from channels where key = 'whatnot'`;
  if (!r.length) throw new UserError("Whatnot isn't in your list of places you sell. Add it under Where I Sell first.");
  return r[0];
}

/** One spreadsheet cell, quoted only when it has to be (commas, quotes, line breaks, edge spaces). */
export function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(headers: string[], rows: string[][]): string {
  return [headers, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
export function parseCsv(text: string): { headers: string[]; rows: Record<string, string>[] } {
  const clean = text.replace(/^\uFEFF/, ""); // some spreadsheet programs put an invisible marker at the very start of the file
  const all = Papa.parse<string[]>(clean, { skipEmptyLines: "greedy" }).data;
  if (!all.length) return { headers: [], rows: [] };
  const headers = all[0].map((h) => String(h ?? "").trim());
  const rows = all.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, String(r[i] ?? "").trim()])));
  return { headers, rows };
}

/** Money in a file ("42", "42.5", "-3.20", "$1,234.50", "(3.20)", "3.456") to integer cents. Blank or unreadable is null. */
export function fileMoneyToCents(input: string | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  let s = String(input).trim().replace(/[$,\s]|USD/gi, "");
  if (s === "") return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.startsWith("-")) { neg = !neg; s = s.slice(1); } else if (s.startsWith("+")) s = s.slice(1);
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") return null;
  const [whole, frac = ""] = s.split(".");
  let cents = Number(whole || "0") * 100 + Number((frac + "00").slice(0, 2));
  if (frac.length > 2 && Number(frac[2]) >= 5) cents += 1; // round half up on the third decimal
  if (!Number.isSafeInteger(cents)) return null;
  return neg ? -cents : cents;
}
const absOrNull = (n: number | null) => (n === null ? null : Math.abs(n));
/** Cents to the plain number Whatnot's sheet uses: 1200 -> "12", 1250 -> "12.50". */
export function plainMoney(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// ---------- the listing file profile ----------

export type ExportField =
  | "category" | "subCategory" | "title" | "description" | "quantity" | "type" | "price" | "shippingProfile"
  | "offerable" | "hazmat" | "condition" | "costPerItem" | "sku"
  | "image1" | "image2" | "image3" | "image4" | "image5" | "image6" | "image7" | "image8";

export const EXPORT_FIELD_LABELS: Record<ExportField, string> = {
  category: "Category", subCategory: "Sub category", title: "Title", description: "Description", quantity: "Quantity", type: "Auction or Buy It Now",
  price: "Price or starting bid", shippingProfile: "Shipping weight", offerable: "Accept offers", hazmat: "Hazardous material", condition: "Condition",
  costPerItem: "Cost per item (left blank)", sku: "Item number", image1: "Photo link 1", image2: "Photo link 2", image3: "Photo link 3", image4: "Photo link 4",
  image5: "Photo link 5", image6: "Photo link 6", image7: "Photo link 7", image8: "Photo link 8",
};

export type CsvProfile = {
  version: 1;
  /** the header row, in order. field null = a column this app doesn't fill (left blank) */
  columns: { header: string; field: ExportField | null }[];
  typeValues: { auction: string; buy_it_now: string };
  /** our condition -> Whatnot wordings to try, best first. The first one the chosen category allows is used. */
  conditionMap: Record<string, string[]>;
  values: { categories: string[]; shippingProfiles: string[]; hazmat: string[]; subCategories: Record<string, string[]>; conditions: Record<string, string[]> };
  verified: { official: boolean; source: string; url: string | null; date: string; note: string };
};

// Allowed values copied from the template's "Values" tab. Conditions are kept for the clothing, bag, kids, jewelry and sneaker categories.
const TEMPLATE_VALUES: CsvProfile["values"] = {"categories":["Antiques, Vintage & Ephemera","Arts & Handmade","Baby & Kids","Bags & Accessories","Beauty","Books","Car Parts","Case Packs & Bundles","Coins & Money","Comics & Manga","Disneyana","Electronics","Entertainment Cards","Estate Sales & Storage Units","Food & Drink","Home & Garden","Jewelry","Knives & Hunting","Men's Fashion","Movies","Music","Outdoor Gear","Pallets","Pet Supplies","Rocks & Crystals","Sneakers & Streetwear","Sporting Gear","Sports Cards","Sports Memorabilia","Toys & Hobbies","Trading Card Games","Video Games","Watches","Women's Fashion","and Whatnot"],"shippingProfiles":["0-1 oz","1-3 oz","4-7 oz","8-11 oz","12-15 oz","1 lb","1-2 lbs","2-3 lbs","3-4 lbs","4-6 lbs","10-14 lbs","Sports singles (3oz)","0 to <20 grams","20 to <100 grams","100 to <250 grams","250 to <500 grams","500 to <750 grams","750 grams to <1 KGs","1 KGs to <2 KGs","2 KGs to <3 KGs","3 KGs to <5 KGs","5 KGs to <7 KGs","7 to <10 KGs"],"hazmat":["Not Hazmat","Hazmat - Standard","Hazmat - Lithium Battery"],"subCategories":{"Antiques, Vintage & Ephemera":["Antiques","Ephemera & Postcards","Postage Stamps","Vintage Decor"],"Arts & Handmade":["3D Prints","Art & Prints","Artisan Home Goods","Beads, Pens & Keychains","Craft Stamps","Embroidery and Needlework","Fiber Arts & Sewing Supplies","Glass Art","Handmade Clothing & Accessories","Heat Transfers & Wraps","Jewelry Making Supplies","Other Craft Supplies","Resin Art","Scrapbooks","Stickers","Woodworking"],"Baby & Kids":["Baby & Kids Clothes","Baby & Kids Shoes","Baby & Kids Supplies"],"Bags & Accessories":["Luxury Bags & Accessories","Midrange & Fashion Bags","Other Accessories","Sunglasses & Eyewear"],"Beauty":["Bath & Body Essentials","Fragrances","Hair Products","Makeup & Skincare","Men's Grooming","Nails","Other Beauty"],"Books":["Graphic Novels","Magazines","New & Used Books","Rare & Vintage Books"],"Coins & Money":["Coins & Bullion","Paper Money & Currency"],"Comics & Manga":["Anime & Manga","Comic Art","Modern Comics","Pop Culture Memorabilia","Vintage Comics"],"Disneyana":["Disney Accessories","Disney Clothing","Disney Original & Animation Art","Disney Pins","Loungefly","Other Disneyana"],"Electronics":["Cameras & Photography","Everyday Electronics","Headphones and Speakers","Home Appliances","Other Electronics","Tools"],"Entertainment Cards":["Disney Cards","Garbage Pail Kids","Marvel Cards","Other Entertainment Cards","Star Wars Cards","TV & Movie Cards"],"Estate Sales & Storage Units":["Deal Hunting","Estate Sales","Garage Sales","Other Estate Sales & Storage Units ","Storage Unit Finds"],"Food & Drink":["Baked Goods","Candy","Chocolate","Coffee & Tea","Condiments & Sauces","Fresh Produce","Other Food & Drink","Perishable Food - Ships UPS","Snacks","Soda & Drinks","Supplements"],"Home & Garden":["Candles & Aromatherapy","Hand Tools","Holiday Decor","Home Decor","Hydration","Kitchen & Dining","Other Home & Garden","Plants & Garden"],"Jewelry":["Contemporary Costume","Fine & Precious Metals","Handcrafted & Artisan Jewelry","Men's Jewelry","Vintage & Antique Jewelry"],"Men's Fashion":["Men's Formalwear","Men's Modern","Men's Vintage Clothing","Other Men's Fashion","Sports Jerseys"],"Movies":["Blu-ray","DVDs","Movie Memorabilia","VHS"],"Music":["CDs & Cassettes","Instruments & Accessories","Music Memorabilia","Other Music","Vinyl Records"],"Outdoor Gear":["Camping and Hiking Gear","Lures","Other Fishing Equipment","Other Outdoors Gear","Reels","Rods","Winter Sports"],"Pet Supplies":["Horse Tack","Other Pets","Pet Fish","Pet Supplies "],"Rocks & Crystals":["Crystals & Gems","Fossils","Mineral Specimens","Other Rocks"],"Sneakers & Streetwear":["Sneakers","Streetwear"],"Sporting Gear":["Baseball & Softball","Cycling","Disc Golf","Football","Golf Accessories","Golf Apparel","Golf Bags","Golf Balls","Golf Clubs","Golf Shoes","Other Golf Items","Other Sporting Goods","Racquet Sports","Skateboarding","Soccer"],"Sports Cards":["AFL Breaks","AFL Mystery","AFL Singles","Baseball Breaks","Baseball Mystery","Baseball Singles","Basketball Breaks","Basketball Mystery","Basketball Singles","F1 Cards","Football Breaks","Football Mystery","Football Singles","Hockey Breaks","Hockey Mystery","Hockey Singles","NASCAR Cards","Other Sports Cards","Rugby Breaks","Rugby Mystery","Rugby Singles","Soccer Breaks","Soccer Mystery","Soccer Singles","Tennis Breaks","Tennis Mystery","Tennis Singles","UFC Breaks","UFC Mystery","UFC Singles","Wrestling Breaks","Wrestling Mystery","Wrestling Singles"],"Sports Memorabilia":["Baseball Bats","Baseball Jerseys","Baseball Photos","Baseballs","Basketball Jerseys","Basketball Photos","Basketballs","Football Jerseys","Football Photos","Footballs","Helmets","Other Baseball Memorabilia","Other Basketball Memorabilia","Other Football Memorabilia","Other Soccer Memorabilia","Other Sports Memorabilia","Soccer Balls","Soccer Jerseys","Soccer Photos"],"Toys & Hobbies":["Anime Figures","Baby & Kids Toys ","Barbie","Beanie Babies & Boos","Bearbrick","Board Games","D&D & Role-playing Games","DC Figures","Diecast Cars","Disney Plush","Fast Food & Cereal Toys","FigPin","Funko Pop!","Funko Soda","G.I. Joe Figures","Hot Toys","Kawaii","LEGO Minifigures","LEGO Sets","Labubu & Blindboxes","Littlest Pet Shop","MOTU Figures","Marbles","Marvel Figures","Models & Kits","Monster High","Other Action Figures","Other Designer Toys","Other Diecast","Other Dolls","Other Funko Products","Other LEGO","Other Plush","Other Tabletop Games","Other Toys","Pokémon Plush","Power Rangers","Puzzles","Radio Control Vehicles & Toys","Simpsons Figures","Slime & Squishy Toys","Slot Cars","Sonny Angel and Smiski","Squishmallows","Star Wars Figures","TMNT Figures","Thrilljoy","Transformers Figures","Vintage Toys","Warhammer 40k & Wargames","Wrestling Figures"],"Trading Card Games":["Akora","DC Cards","Digimon Cards","Dragon Ball Cards","Flesh & Blood","Gundam","Kickstarter & Other Cards","Kryptik","Lorcana","Magic: The Gathering","MetaZoo","Naruto Cards","One Piece Cards","Palworld","Pokémon Cards","Riftbound","Sorcery: Contested Realm","TCG Accessories","UniVersus Cards","Union Arena","VeeFriends","Weiß Schwarz","Yu-Gi-Oh! Cards"],"Video Games":["Consoles & Accessories","Modern Games","Retro Games","Strategy Guides, Manuals, Replacement Cases"],"Watches":["Luxury Watches","Modern Watches","Vintage Watches"],"Women's Fashion":["Other Women's Fashion","Women's Activewear","Women's Contemporary","Women's Shoes","Women's True Vintage","Y2K"],"and Whatnot":["Breweriana","Other"]},"conditions":{"Baby & Kids":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Baby & Kids Clothes":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Baby & Kids Shoes":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Baby & Kids Supplies":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Bags & Accessories":["New With Tags","New Without Tags","New With Defects","Pre-owned - Excellent","Pre-owned - Very Good","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Poor"],"Contemporary Costume":["New","New with defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Fine & Precious Metals":["New","New with defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Handcrafted & Artisan Jewelry":["New","New with defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Jewelry":["New","New with defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Luxury Bags & Accessories":["New With Tags","New Without Tags","New With Defects","Excellent","Very Good","Good","Fair","Poor"],"Men's Fashion":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Men's Formalwear":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Men's Jewelry":["New","New with defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Men's Modern":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Men's Vintage Clothing":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Midrange & Fashion Bags":["New With Tags","New Without Tags","New with Defects","Excellent","Very Good","Good","Fair","Poor"],"Other Accessories":["New With Tags","New Without Tags","New With Defects","Excellent","Very Good","Good","Fair","Poor"],"Other Men's Fashion":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Other Women's Fashion":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Sneakers":["New","New With Defects","Used","Not Specified"],"Sports Jerseys":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Streetwear":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Sunglasses & Eyewear":["New With Tags","New Without Tags","New With Defects","Pre-owned - Excellent","Pre-owned - Very Good","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Poor"],"Vintage & Antique Jewelry":["New","New with defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Women's Activewear":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Women's Contemporary":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Women's Fashion":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Women's Shoes":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Women's True Vintage":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"],"Y2K":["New With Tags","New without Tags","New with Defects","Pre-owned - Excellent","Pre-owned - Good","Pre-owned - Fair","Pre-owned - Damaged"]}};

export const OFFICIAL_TEMPLATE_HEADERS = ["Category", "Sub Category", "Title", "Description", "Quantity", "Type", "Price", "Shipping Profile", "Offerable", "Hazmat", "Condition", "Cost Per Item", "SKU",
  "Image URL 1", "Image URL 2", "Image URL 3", "Image URL 4", "Image URL 5", "Image URL 6", "Image URL 7", "Image URL 8"];
const HEADER_FIELDS: Record<string, ExportField> = {
  "category": "category", "sub category": "subCategory", "subcategory": "subCategory", "title": "title", "description": "description", "quantity": "quantity", "type": "type",
  "price": "price", "shipping profile": "shippingProfile", "offerable": "offerable", "hazmat": "hazmat", "condition": "condition", "cost per item": "costPerItem", "sku": "sku",
  "image url 1": "image1", "image url 2": "image2", "image url 3": "image3", "image url 4": "image4", "image url 5": "image5", "image url 6": "image6", "image url 7": "image7", "image url 8": "image8",
};
const DEFAULT_CONDITION_MAP: Record<string, string[]> = {
  new_with_tags: ["New With Tags", "New"],
  new_without_tags: ["New without Tags", "New"],
  like_new: ["Pre-owned - Excellent", "Excellent", "Used"],
  good: ["Pre-owned - Good", "Good", "Used"],
  fair: ["Pre-owned - Fair", "Fair", "Used"],
  poor: ["Pre-owned - Damaged", "Pre-owned - Poor", "Poor", "Used"],
  for_parts: ["Pre-owned - Damaged", "Pre-owned - Poor", "Poor"],
};

/** The profile that ships with the app: Whatnot's own template for the United States, as downloaded on the date shown. */
export const DEFAULT_PROFILE: CsvProfile = {
  version: 1,
  columns: OFFICIAL_TEMPLATE_HEADERS.map((header) => ({ header, field: HEADER_FIELDS[norm(header)] ?? null })),
  typeValues: { auction: "Auction", buy_it_now: "Buy it Now" },
  conditionMap: DEFAULT_CONDITION_MAP,
  values: TEMPLATE_VALUES,
  verified: {
    official: true,
    source: "Whatnot's bulk listing template (United States), linked from the Whatnot Help Center article \"Bulk import products from a CSV file\"",
    url: "https://help.whatnot.com/hc/en-us/articles/7440530071821",
    date: "2026-12-15",
    note: "Column names and the lists of allowed values were copied from Whatnot's template on this date. Whatnot can change its template at any time. Upload their current template below to refresh.",
  },
};

export async function getProfile(tx: Tx): Promise<CsvProfile> {
  const p = await getSetting<CsvProfile>(tx, "whatnot_csv_profile");
  return p && p.version === 1 && Array.isArray(p.columns) && p.columns.length ? p : DEFAULT_PROFILE;
}
export async function resetProfile(tx: Tx): Promise<CsvProfile> { await setSetting(tx, "whatnot_csv_profile", DEFAULT_PROFILE); return DEFAULT_PROFILE; }

/** Read a template the owner downloaded from Whatnot: a .csv (header row only) or the .xlsx (header row plus the Values tab). */
export function readTemplateFile(filename: string, bytes: Uint8Array): { headers: string[]; values: Partial<CsvProfile["values"]> | null; typeValues: string[] | null } {
  const isZip = bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (!isZip) {
    const { headers } = parseCsv(new TextDecoder("utf-8").decode(bytes));
    return { headers: headers.filter((h) => h !== ""), values: null, typeValues: null };
  }
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(bytes, { filter: (f) => /^xl\/(workbook\.xml|sharedStrings\.xml|worksheets\/sheet\d+\.xml|_rels\/workbook\.xml\.rels)$/.test(f.name) }); }
  catch { throw new UserError(`Couldn't open ${filename}. Download the template from Whatnot again as .xlsx or .csv and try once more.`); }
  const xml = (name: string) => (files[name] ? strFromU8(files[name]) : "");
  const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
  const shared = [...xml("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unesc([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
  const rels = new Map([...xml("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map((m) => [/Id="([^"]+)"/.exec(m[0])?.[1] ?? "", /Target="([^"]+)"/.exec(m[0])?.[1] ?? ""]));
  const sheets = [...xml("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)].map((m) => ({ name: unesc(/name="([^"]+)"/.exec(m[0])?.[1] ?? ""), target: rels.get(/r:id="([^"]+)"/.exec(m[0])?.[1] ?? "") ?? "" }));
  const grid = (target: string): { rows: Map<string, string>[]; raw: string } => {
    const raw = xml(`xl/${target.replace(/^\/?xl\//, "")}`);
    const rows = [...raw.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((r) => {
      const cells = new Map<string, string>();
      for (const c of r[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const v = /<v>([\s\S]*?)<\/v>/.exec(c[3] ?? "");
        const t = /<t[^>]*>([\s\S]*?)<\/t>/.exec(c[3] ?? "");
        const val = v ? (/t="s"/.test(c[2]) ? shared[Number(v[1])] ?? "" : unesc(v[1])) : t ? unesc(t[1]) : "";
        if (val !== "") cells.set(c[1], val);
      }
      return cells;
    });
    return { rows, raw };
  };
  const first = sheets.find((s) => norm(s.name) === "template") ?? sheets[0];
  if (!first?.target) throw new UserError(`${filename} doesn't look like Whatnot's template (no sheets found).`);
  const tpl = grid(first.target);
  const headers = [...(tpl.rows[0]?.values() ?? [])].map((h) => h.trim()).filter(Boolean);
  // the allowed values for "Type" live in a dropdown rule on the template sheet
  const typeRule = [...tpl.raw.matchAll(/<formula1>&quot;([^<]*?)&quot;<\/formula1>/g)].map((m) => unesc(m[1]).split(",").map((s) => s.trim())).find((l) => l.some((x) => /auction/i.test(x)));
  let values: Partial<CsvProfile["values"]> | null = null;
  const valSheet = sheets.find((s) => norm(s.name) === "values");
  if (valSheet?.target) {
    const g = grid(valSheet.target).rows;
    const head = g[0] ?? new Map<string, string>();
    const colOf = (name: string) => [...head.entries()].find(([, v]) => norm(v) === name)?.[0];
    const list = (col?: string) => (col ? g.slice(1).map((r) => r.get(col)).filter((x): x is string => !!x) : []);
    const pairs = (a?: string, b?: string) => {
      const out: Record<string, string[]> = {};
      if (a && b) for (const r of g.slice(1)) { const k = r.get(a), v = r.get(b); if (k && v) (out[k] ??= []).push(v); }
      return out;
    };
    values = {
      categories: list(colOf("categories")), shippingProfiles: list(colOf("shipping profile")), hazmat: list(colOf("hazmat")),
      subCategories: pairs(colOf("subcategory categories"), colOf("subcategories")), conditions: pairs(colOf("condition categories"), colOf("conditions")),
    };
  }
  return { headers, values, typeValues: typeRule ?? null };
}

/** Build a profile from a template's header row. Columns this app knows are matched by name; the rest stay blank until mapped. */
export function profileFromTemplate(t: { headers: string[]; values?: Partial<CsvProfile["values"]> | null; typeValues?: string[] | null }, current: CsvProfile, filename: string, today: string): CsvProfile {
  if (!t.headers.length) throw new UserError("That file has no header row. Upload the template exactly as Whatnot provides it.");
  const prior = new Map(current.columns.map((c) => [norm(c.header), c.field]));
  const used = new Set<ExportField>();
  const columns = t.headers.map((header) => {
    let field: ExportField | null = HEADER_FIELDS[norm(header)] ?? prior.get(norm(header)) ?? null;
    if (field && used.has(field)) field = null;
    if (field) used.add(field);
    return { header, field };
  });
  if (!used.has("title")) throw new UserError("That file has no Title column, so it doesn't look like Whatnot's listing template.");
  const v = t.values ?? {};
  const pick = <T,>(next: T | undefined, cur: T, ok: (x: T) => boolean) => (next !== undefined && ok(next) ? next : cur);
  const auction = t.typeValues?.find((x) => /auction/i.test(x)), bin = t.typeValues?.find((x) => /buy/i.test(x));
  return {
    version: 1, columns,
    typeValues: { auction: auction ?? current.typeValues.auction, buy_it_now: bin ?? current.typeValues.buy_it_now },
    conditionMap: current.conditionMap,
    values: {
      categories: pick(v.categories, current.values.categories, (x) => x.length > 0),
      shippingProfiles: pick(v.shippingProfiles, current.values.shippingProfiles, (x) => x.length > 0),
      hazmat: pick(v.hazmat, current.values.hazmat, (x) => x.length > 0),
      subCategories: pick(v.subCategories, current.values.subCategories, (x) => Object.keys(x).length > 0),
      conditions: pick(v.conditions, current.values.conditions, (x) => Object.keys(x).length > 0),
    },
    verified: {
      official: false, source: `Template file you uploaded (${filename})`, url: null, date: today,
      note: "Columns were read from the file you uploaded. Resale Studio can't confirm on its own that the file came from Whatnot, so check one small upload in Whatnot before a big one.",
    },
  };
}
export async function saveProfile(tx: Tx, p: CsvProfile): Promise<void> { await setSetting(tx, "whatnot_csv_profile", p); }

// ---------- building the listing file ----------

export type SaleType = "auction" | "buy_it_now";
export type ExportOptions = {
  itemIds?: string[]; showId?: string | null;
  type: SaleType;
  /** "individual": one row per physical item. "grouped": identical items of the same product and size/color share a row with a quantity. */
  mode?: "individual" | "grouped";
  startBidCents?: number | null; priceCents?: number | null;
  category?: string | null; subCategory?: string | null; shippingProfile?: string | null; hazmat?: string | null;
  offerable?: boolean; lotInTitle?: boolean;
};
export type ExportResult = { headers: string[]; rows: string[][]; csv: string; filename: string; itemCount: number; warnings: string[]; profile: CsvProfile };

type ExportItem = {
  id: string; item_code: string; status: string; condition: string | null; defects: string | null; display_name: string;
  product_id: string | null; variant_id: string | null; product_code: string | null; brand: string | null;
  size: string | null; color: string | null; pattern: string | null; v_material: string | null; v_style: string | null;
  product_description: string | null; suggested_price_cents: number | null;
  listing_title: string | null; listing_description: string | null; listing_price_cents: number | null;
  lot_number: number | null; start_bid_cents: number | null; planned_price_cents: number | null; position: number | null;
};

/** The item number Whatnot shows for a size/color of a product sold by quantity, e.g. PRD-000012-M-SAGE. */
export function variantSku(productCode: string, parts: (string | null | undefined)[]): string {
  const tail = parts.map((p) => (p ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "")).filter(Boolean);
  return [productCode, ...tail].join("-");
}
function buildTitle(i: ExportItem, withVariant: boolean): string {
  if (i.listing_title?.trim()) return i.listing_title.trim();
  const name = i.display_name ?? "";
  const brand = i.brand && !name.toLowerCase().includes(i.brand.toLowerCase()) ? i.brand : "";
  return [brand, name, ...(withVariant ? [i.size, i.color] : [])].map((s) => (s ?? "").trim()).filter(Boolean).join(" ");
}
const CONDITION_WORDS: Record<string, string> = { new_with_tags: "New with tags", new_without_tags: "New without tags", like_new: "Like new", good: "Good", fair: "Fair", poor: "Poor", for_parts: "For parts" };
function buildDescription(i: ExportItem, shared: boolean): string {
  const base = (i.listing_description ?? i.product_description ?? "").trim();
  const extra: string[] = [];
  if (i.size) extra.push(`Size: ${i.size}`);
  if (i.color) extra.push(`Color: ${i.color}`);
  if (i.condition) extra.push(`Condition: ${CONDITION_WORDS[i.condition] ?? i.condition}`);
  if (!shared && i.defects?.trim()) extra.push(`Notes: ${i.defects.trim()}`);
  return [base, extra.join("\n")].filter(Boolean).join("\n\n");
}
function conditionFor(profile: CsvProfile, ours: string | null, category: string | null, subCategory: string | null): string | null {
  if (!ours) return null;
  const allowed = (subCategory && profile.values.conditions[subCategory]) || (category && profile.values.conditions[category]) || null;
  if (!allowed) return null;
  for (const want of profile.conditionMap[ours] ?? []) {
    const hit = allowed.find((a) => a.toLowerCase() === want.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/**
 * Build the Whatnot bulk listing file for a set of items or a show's queue.
 * Only items that are on the shelf (in stock or listed) are included. Prices are never invented:
 * a row with no price anywhere is left blank and called out in the warnings.
 */
export async function buildExport(tx: Tx, o: ExportOptions): Promise<ExportResult> {
  const profile = await getProfile(tx);
  const ch = await whatnotChannel(tx);
  const mode = o.mode ?? "individual";
  const warnings: string[] = [];
  let ids = [...new Set(o.itemIds ?? [])];
  if (o.showId) ids = (await tx`select item_id from show_items where show_id = ${o.showId} and result in ('queued','current','skipped') order by position`).map((r) => r.item_id as string);
  if (!ids.length) throw new UserError(o.showId ? "This show's queue has nothing left to list." : "Choose at least one item.");
  const found = await tx<ExportItem[]>`
    select i.id, i.item_code, i.status, i.condition, i.defects, i.display_name, i.product_id, i.variant_id, i.product_code, i.brand,
           i.size, i.color, i.pattern, v.material as v_material, v.style as v_style,
           p.description as product_description, p.suggested_price_cents,
           l.title as listing_title, l.description as listing_description, l.price_cents as listing_price_cents,
           si.lot_number, si.start_bid_cents, si.planned_price_cents, si.position
    from v_items i
    left join products p on p.id = i.product_id
    left join variants v on v.id = i.variant_id
    left join lateral (
      select title, description, price_cents from listings l
      where l.item_id = i.id and l.status in ('draft','ready','active') and (l.channel_id = ${ch.id} or l.channel_id is null)
      order by (l.channel_id is not null) desc, l.updated_at desc limit 1) l on true
    left join show_items si on si.item_id = i.id and si.show_id = ${o.showId ?? null}
    where i.id in ${tx(ids)}`;
  const order = new Map(ids.map((id, n) => [id, n]));
  const all = [...found].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const items = all.filter((i) => i.status === "in_stock" || i.status === "listed");
  const left = all.filter((i) => !items.includes(i));
  if (left.length) warnings.push(`Left out because they aren't on the shelf right now: ${left.map((i) => i.item_code).join(", ")}.`);
  if (!items.length) throw new UserError("None of those items are available to list right now.");

  const category = o.category?.trim() || null, subCategory = o.subCategory?.trim() || null;
  if (!category) warnings.push("No category chosen. Whatnot needs a category on every row.");
  else if (!profile.values.categories.includes(category)) warnings.push(`"${category}" isn't in the template's list of categories. Whatnot needs an exact match.`);
  if (subCategory && category && !(profile.values.subCategories[category] ?? []).includes(subCategory)) warnings.push(`"${subCategory}" isn't listed under ${category} in the template.`);
  if (o.shippingProfile && !profile.values.shippingProfiles.includes(o.shippingProfile)) warnings.push(`"${o.shippingProfile}" isn't one of the template's shipping weights. That's fine only if it's the exact name of a shipping profile you made in Whatnot.`);
  if (!o.shippingProfile) warnings.push("No shipping weight chosen. Whatnot needs one on every row.");

  type Line = { rep: ExportItem; members: ExportItem[]; grouped: boolean };
  const lines: Line[] = [];
  if (mode === "grouped") {
    const byKey = new Map<string, Line>();
    for (const i of items) {
      if (!i.product_id || !i.product_code) { lines.push({ rep: i, members: [i], grouped: false }); continue; }
      const key = `${i.product_id}|${i.variant_id ?? ""}|${i.condition ?? ""}`;
      const line = byKey.get(key);
      if (line) line.members.push(i); else { const l: Line = { rep: i, members: [i], grouped: true }; byKey.set(key, l); lines.push(l); }
    }
  } else for (const i of items) lines.push({ rep: i, members: [i], grouped: false });

  const priceOf = (i: ExportItem): number | null => o.type === "auction"
    ? i.start_bid_cents ?? o.startBidCents ?? null
    : i.planned_price_cents ?? i.listing_price_cents ?? i.suggested_price_cents ?? o.priceCents ?? null;
  const noPrice: string[] = [], noCondition: string[] = [], mixedPrice: string[] = [];
  const skus = new Set<string>();
  const rows = lines.map((line) => {
    const i = line.rep;
    const sku = line.grouped ? variantSku(i.product_code!, [i.size, i.color, i.pattern, i.v_material, i.v_style]) : i.item_code;
    if (skus.has(sku)) warnings.push(`Two rows share the item number ${sku} (same product and size in different conditions). Sales of it will need matching by hand.`);
    skus.add(sku);
    const prices = [...new Set(line.members.map(priceOf))];
    const price = prices.find((p) => p !== null) ?? null;
    if (price === null) noPrice.push(sku); else if (prices.length > 1) mixedPrice.push(sku);
    const condition = conditionFor(profile, i.condition, category, subCategory);
    if (i.condition && !condition) noCondition.push(sku);
    let title = buildTitle(line.grouped ? { ...i, listing_title: null } : i, true);
    if (o.lotInTitle !== false && o.showId && !line.grouped && i.lot_number != null) title = `#${i.lot_number} ${title}`;
    const cell: Record<ExportField, string> = {
      category: category ?? "", subCategory: subCategory ?? "", title,
      description: buildDescription(line.grouped ? { ...i, listing_description: null } : i, line.grouped),
      quantity: String(line.members.length), type: profile.typeValues[o.type], price: price === null ? "" : plainMoney(price),
      shippingProfile: o.shippingProfile ?? "", offerable: o.type === "buy_it_now" && o.offerable ? "TRUE" : "",
      hazmat: o.hazmat ?? profile.values.hazmat[0] ?? "", condition: condition ?? "",
      costPerItem: "", // costs are private and stay in Resale Studio
      sku, image1: "", image2: "", image3: "", image4: "", image5: "", image6: "", image7: "", image8: "",
    };
    return profile.columns.map((c) => (c.field ? cell[c.field] : ""));
  });
  if (noPrice.length) warnings.push(`${noPrice.length === 1 ? "1 row has" : `${noPrice.length} rows have`} no ${o.type === "auction" ? "starting bid" : "price"} (${noPrice.slice(0, 8).join(", ")}${noPrice.length > 8 ? "…" : ""}). The price is left blank rather than guessed. Add a default above or fill it in before uploading.`);
  if (mixedPrice.length) warnings.push(`Items sharing a row had different prices (${mixedPrice.slice(0, 8).join(", ")}). The first price was used.`);
  if (noCondition.length) warnings.push(`Condition is blank on ${noCondition.length} ${noCondition.length === 1 ? "row" : "rows"} because the template has no matching condition wording for ${subCategory ?? category ?? "the category"}. Pick it in Whatnot after importing.`);
  warnings.push("Photo links are blank: your photos are private in Resale Studio, and Whatnot only accepts public links. Add photos in Whatnot after importing (each listing needs one before it can be published).");
  const unmapped = profile.columns.filter((c) => !c.field).map((c) => c.header);
  if (unmapped.length) warnings.push(`These template columns aren't filled in by Resale Studio: ${unmapped.join(", ")}.`);
  const headers = profile.columns.map((c) => c.header);
  const stamp = new Date().toISOString().slice(0, 10);
  return { headers, rows, csv: toCsv(headers, rows), filename: `whatnot-${o.type === "auction" ? "auctions" : "buy-it-now"}-${stamp}.csv`, itemCount: items.length, warnings, profile };
}

/** Items that can go in a listing file: on the shelf, newest listings first. */
export async function exportCandidates(tx: Tx, a: { q?: string | null; limit?: number } = {}) {
  const q = a.q?.trim() ? `%${a.q.trim()}%` : null;
  return tx<{ id: string; item_code: string; display_name: string; brand: string | null; size: string | null; color: string | null; status: string; photo_path: string | null; age_days: number; has_listing: boolean }[]>`
    select i.id, i.item_code, i.display_name, i.brand, i.size, i.color, i.status, i.photo_path, i.age_days,
           exists (select 1 from listings l where l.item_id = i.id and l.status in ('draft','ready','active')) as has_listing
    from v_items i
    where i.status in ('in_stock','listed')
      and (${q}::text is null or i.item_code ilike ${q} or i.display_name ilike ${q} or coalesce(i.brand,'') ilike ${q})
    order by has_listing desc, i.item_seq desc limit ${a.limit ?? 200}`;
}

// ---------- reading a Whatnot sales file ----------

export type SalesField = "orderId" | "sku" | "title" | "lot" | "price" | "discount" | "shippingCharged" | "marketplaceFee" | "marketplaceFeeTax"
  | "processingFee" | "processingFeeTax" | "shippingCost" | "net" | "buyer" | "soldAt" | "kind" | "quantity" | "lineId";
export type SalesMapping = Partial<Record<SalesField, string | null>>;
/** Every column this app can use from a sales file. The first hint for most fields is the name in Whatnot's documented Financial report. */
export const SALES_FIELDS: { key: SalesField; label: string; required?: boolean; hints: string[] }[] = [
  { key: "orderId", label: "Order number", required: true, hints: ["order_id", "order id", "order number", "order #", "order no", "order"] },
  { key: "sku", label: "Item number (SKU)", hints: ["sku", "seller sku", "item number", "item sku", "product sku"] },
  { key: "title", label: "Listing title", hints: ["listing_title", "listing title", "product name", "item name", "title", "product", "item", "listing"] },
  { key: "lot", label: "Auction or show label number", hints: ["lot", "lot number", "lot #", "auction number", "auction #", "auction no", "label number"] },
  { key: "price", label: "Sold price", required: true, hints: ["original_item_price", "sold price", "sale price", "item price", "winning bid", "price", "subtotal"] },
  { key: "discount", label: "Coupon or discount", hints: ["coupon_cost", "coupon", "discount", "seller discount"] },
  { key: "shippingCharged", label: "Shipping the buyer paid you", hints: ["shipping charged", "buyer shipping", "shipping paid by buyer"] },
  { key: "marketplaceFee", label: "Whatnot fee (commission)", hints: ["commission_fee", "commission", "marketplace fee", "whatnot fee", "seller fee", "commission fee"] },
  { key: "marketplaceFeeTax", label: "Tax on the Whatnot fee", hints: ["commission_tax", "commission tax"] },
  { key: "processingFee", label: "Payment processing fee", hints: ["processing_fee", "payment processing fee", "processing fee", "processing"] },
  { key: "processingFeeTax", label: "Tax on the processing fee", hints: ["processing_fee_tax", "processing fee tax"] },
  { key: "shippingCost", label: "Shipping you paid", hints: ["seller_shipping_charge", "seller shipping", "seller shipping charge", "shipping cost", "label cost"] },
  { key: "net", label: "What you were paid for the line", hints: ["transaction_amount", "net", "net earnings", "earnings", "seller earnings"] },
  { key: "buyer", label: "Buyer", hints: ["buyer_name", "buyer", "buyer username", "buyer name", "username", "customer"] },
  { key: "soldAt", label: "Sold date", hints: ["order_placed_at_utc", "order placed at", "order date", "sold at", "sold date", "placed at", "transaction_completed_at_utc", "date"] },
  { key: "kind", label: "Line type", hints: ["transaction_type", "transaction type"] },
  { key: "quantity", label: "Quantity", hints: ["quantity_sold", "quantity sold", "quantity", "qty"] },
  { key: "lineId", label: "Line id", hints: ["ledger_transaction_id", "order item id", "order_item_id", "line id", "transaction id"] },
];
/** Columns Whatnot documents for its Financial report (developers.whatnot.com/reports, read 2026-12-15). Used only to recognize that file. */
export const FINANCIAL_REPORT_COLUMNS = ["transaction_completed_at_utc", "order_placed_at_utc", "seller_id", "transaction_type", "transaction_message", "order_id", "listing_title", "listing_description",
  "product_category", "buy_format", "sale_type", "quantity_sold", "sku", "cost_of_goods", "livestream_id", "livestream_title", "buyer_name", "buyer_state", "buyer_country", "shipment_id",
  "transaction_currency", "transaction_amount", "buyer_paid", "original_item_price", "coupon_cost", "post_coupon_price", "seller_shipping_charge", "commission_fee", "commission_tax",
  "processing_fee", "processing_fee_tax", "ledger_transaction_id"];

export function detectSalesMapping(headers: string[]): { mapping: SalesMapping; format: "whatnot_financial_report" | "unknown" } {
  const byNorm = new Map(headers.map((h) => [norm(h), h]));
  const used = new Set<string>();
  const mapping: SalesMapping = {};
  for (const f of SALES_FIELDS) {
    const hit = f.hints.map((h) => byNorm.get(norm(h))).find((h) => h && !used.has(h));
    mapping[f.key] = hit ?? null;
    if (hit) used.add(hit);
  }
  const isReport = ["order_id", "transaction_type", "original_item_price", "commission_fee", "processing_fee", "ledger_transaction_id"].every((c) => byNorm.has(norm(c)));
  return { mapping, format: isReport ? "whatnot_financial_report" : "unknown" };
}

export type SalesRowState = "new_sale" | "update_sale" | "duplicate" | "unmatched" | "not_a_sale" | "problem";
export type SalesRow = {
  /** row number in the file, counting the first data row as 1 */
  index: number;
  orderId: string | null; sku: string | null; title: string | null; lot: number | null; buyer: string | null; soldAt: string | null; quantity: number;
  priceCents: number | null; discountCents: number; shippingChargedCents: number | null;
  marketplaceFeeCents: number | null; processingFeeCents: number | null; shippingCostCents: number | null;
  key: string | null;
  state: SalesRowState; matchedBy: "item_number" | "product_number" | "show_label" | "by_hand" | null;
  items: { id: string; code: string; name: string }[];
  saleId: string | null; showId: string | null;
  /** set when a sale recorded during the show has a different price than the file. The recorded price is NOT changed. */
  priceDiffersCents: number | null;
  /** something this app had to assume about the row, shown to the owner */
  assumption: string | null;
  message: string;
};
export type SalesPreview = {
  headers: string[]; mapping: SalesMapping; format: "whatnot_financial_report" | "unknown"; missing: SalesField[];
  rows: SalesRow[];
  counts: Record<SalesRowState, number>;
  hasFees: boolean;
};
export type SalesImportInput = { text: string; mapping?: SalesMapping | null; showId?: string | null; /** row index -> item number typed by the owner */ manual?: Record<string, string> | null };

function parseWhen(s: string | null, header: string | null | undefined): string | null {
  if (!s) return null;
  let v = s.trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v) && /utc/i.test(header ?? "")) v = v.replace(" ", "T") + "Z";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
/** "#12 Wrap dress", "Lot 12", "12 - Wrap dress" -> 12 */
export function lotFromTitle(title: string | null): number | null {
  if (!title) return null;
  const m = /^\s*(?:#|lot\s*#?\s*|auction\s*#?\s*)(\d{1,5})\b/i.exec(title) ?? /^\s*(\d{1,5})\s*[-–:.)]\s+\S/.exec(title);
  return m ? Number(m[1]) : null;
}

type Avail = { id: string; item_code: string; display_name: string; status: string };

/** Read a sales file and work out what each row would do. Changes nothing. */
export async function previewSalesImport(tx: Tx, a: SalesImportInput): Promise<SalesPreview> {
  const { headers, rows: raw } = parseCsv(a.text);
  if (!headers.length) throw new UserError("That file is empty.");
  const detected = detectSalesMapping(headers);
  const mapping: SalesMapping = { ...detected.mapping };
  for (const [k, v] of Object.entries(a.mapping ?? {})) mapping[k as SalesField] = v && headers.includes(v) ? v : v === null || v === "" ? null : mapping[k as SalesField];
  const missing = SALES_FIELDS.filter((f) => f.required && !mapping[f.key]).map((f) => f.key);
  const counts: Record<SalesRowState, number> = { new_sale: 0, update_sale: 0, duplicate: 0, unmatched: 0, not_a_sale: 0, problem: 0 };
  const hasFees = !!(mapping.marketplaceFee || mapping.processingFee);
  if (missing.length) return { headers, mapping, format: detected.format, missing, rows: [], counts, hasFees };

  const ch = await whatnotChannel(tx);
  const get = (r: Record<string, string>, f: SalesField) => { const h = mapping[f]; const v = h ? r[h] : undefined; return v === undefined || v === "" ? null : v; };
  const seenKeys = new Map<string, number>();
  const taken = new Set<string>();
  const out: SalesRow[] = [];

  for (let n = 0; n < raw.length; n++) {
    const r = raw[n];
    const title = get(r, "title");
    const lotRaw = get(r, "lot");
    const row: SalesRow = {
      index: n + 1, orderId: get(r, "orderId"), sku: get(r, "sku"), title, buyer: get(r, "buyer"),
      lot: lotRaw && /^\D*(\d{1,6})\D*$/.test(lotRaw) ? Number(lotRaw.replace(/\D/g, "")) : lotFromTitle(title),
      soldAt: parseWhen(get(r, "soldAt"), mapping.soldAt), quantity: Math.max(1, Math.trunc(Number(get(r, "quantity") ?? "1")) || 1),
      priceCents: absOrNull(fileMoneyToCents(get(r, "price"))), discountCents: Math.abs(fileMoneyToCents(get(r, "discount")) ?? 0),
      shippingChargedCents: absOrNull(fileMoneyToCents(get(r, "shippingCharged"))),
      marketplaceFeeCents: null, processingFeeCents: null, shippingCostCents: absOrNull(fileMoneyToCents(get(r, "shippingCost"))),
      key: null, state: "problem", matchedBy: null, items: [], saleId: null, showId: null, priceDiffersCents: null, assumption: null, message: "",
    };
    const mf = fileMoneyToCents(get(r, "marketplaceFee")), mft = fileMoneyToCents(get(r, "marketplaceFeeTax"));
    const pf = fileMoneyToCents(get(r, "processingFee")), pft = fileMoneyToCents(get(r, "processingFeeTax"));
    if (mf !== null || mft !== null) row.marketplaceFeeCents = Math.abs(mf ?? 0) + Math.abs(mft ?? 0);
    if (pf !== null || pft !== null) row.processingFeeCents = Math.abs(pf ?? 0) + Math.abs(pft ?? 0);
    out.push(row);

    const kind = get(r, "kind");
    if (kind && norm(kind) !== "order earnings") { row.state = "not_a_sale"; row.message = `Not a sale line (${kind.replace(/_/g, " ").toLowerCase()}). Left alone.`; continue; }
    if (!row.orderId) { row.message = "No order number on this row."; continue; }
    if (row.priceCents === null) { row.message = "No sold price on this row."; continue; }
    if (row.quantity > 1) {
      // Whatnot's documentation doesn't say whether the price on a multi-quantity line is per item or for the whole line.
      // When the file also has what was paid out for the line, use it to tell; otherwise treat the price as the line total and say so.
      const net = fileMoneyToCents(get(r, "net"));
      const costs = row.discountCents + (row.marketplaceFeeCents ?? 0) + (row.processingFeeCents ?? 0) + (row.shippingCostCents ?? 0);
      const fits = (gross: number) => net !== null && Math.abs(gross - costs - net) <= 2;
      if (fits(row.priceCents * row.quantity) && !fits(row.priceCents)) { row.priceCents *= row.quantity; row.assumption = `Price was per item; ${row.quantity} sold.`; }
      else if (!fits(row.priceCents)) row.assumption = `${row.quantity} sold on one line. The price was treated as the total for all ${row.quantity}; check it against your payout.`;
    }
    if (row.discountCents > row.priceCents) { row.message = "The coupon is larger than the price."; continue; }

    // a stable name for this line, so importing the same file twice never doubles a sale
    const base = `${row.orderId}|${get(r, "lineId") ?? row.sku ?? (row.lot !== null ? `lot${row.lot}` : null) ?? title ?? "line"}`;
    const seen = (seenKeys.get(base) ?? 0) + 1; seenKeys.set(base, seen);
    row.key = seen === 1 ? base : `${base}#${seen}`;
    const keys = Array.from({ length: row.quantity }, (_, u) => (row.quantity === 1 ? row.key! : `${row.key}|${u + 1}`));
    if ((await tx`select 1 from import_keys where kind = 'sales:whatnot' and key in ${tx(keys)} limit 1`).length) {
      row.state = "duplicate"; row.message = "Already imported. Skipped."; continue;
    }

    // 1. the owner matched it by hand  2. item number  3. product number for a size/color  4. the show's label number
    let found: Avail[] = [];
    const manual = a.manual?.[String(row.index)]?.trim();
    const byCode = async (code: string) => tx<Avail[]>`select id, item_code, display_name, status from v_items where item_code = ${code}`;
    if (manual) {
      const c = classifyScan(manual);
      found = c.kind === "item" ? await byCode(c.value) : [];
      if (!found.length) { row.state = "unmatched"; row.message = `${manual} isn't one of your item numbers.`; continue; }
      row.matchedBy = "by_hand";
    }
    if (!found.length && row.sku) {
      const c = classifyScan(row.sku);
      if (c.kind === "item") { found = await byCode(c.value); if (found.length) row.matchedBy = "item_number"; }
      else {
        const m = /^(PRD-\d+)(?:-(.+))?$/i.exec(row.sku.trim());
        if (m) {
          const variants = await tx<{ product_code: string; variant_id: string | null; size: string | null; color: string | null; pattern: string | null; material: string | null; style: string | null }[]>`
            select p.product_code, v.id as variant_id, v.size, v.color, v.pattern, v.material, v.style
            from products p left join variants v on v.product_id = p.id where p.product_code = ${m[1].toUpperCase()}`;
          const want = row.sku.trim().toUpperCase();
          const hit = variants.filter((v) => variantSku(v.product_code, [v.size, v.color, v.pattern, v.material, v.style]) === want);
          if (hit.length === 1) {
            const pool = await tx<Avail[]>`
              select i.id, i.item_code, i.display_name, i.status from v_items i join products p on p.id = i.product_id
              where p.product_code = ${hit[0].product_code} and i.variant_id is not distinct from ${hit[0].variant_id} and i.status in ('in_stock','listed','reserved')
              order by i.item_seq`;
            const free = pool.filter((i) => !taken.has(i.id)).slice(0, row.quantity);
            if (free.length < row.quantity) { row.state = "unmatched"; row.message = `${row.sku}: the file shows ${row.quantity} sold but only ${free.length} ${free.length === 1 ? "is" : "are"} on the shelf. Match by hand.`; continue; }
            found = free; row.matchedBy = "product_number";
          }
        }
      }
    }
    if (!found.length && row.lot !== null && a.showId) {
      found = await tx<Avail[]>`select i.id, i.item_code, i.display_name, i.status from show_items si join v_items i on i.id = si.item_id where si.show_id = ${a.showId} and si.lot_number = ${row.lot}`;
      if (found.length) row.matchedBy = "show_label";
    }
    if (!found.length) {
      row.state = "unmatched";
      row.message = row.sku ? `No item with the number ${row.sku}.` : row.lot !== null && !a.showId ? `Looks like show label #${row.lot}. Choose which show this file is from, or match by hand.` : "No item number on this row. Match it by hand.";
      continue;
    }
    if (row.matchedBy !== "product_number" && row.quantity > 1) { row.message = `The file shows ${row.quantity} sold, but ${found[0].item_code} is one physical item. Match the others by hand in separate rows or fix the quantity.`; row.items = found.map((i) => ({ id: i.id, code: i.item_code, name: i.display_name })); continue; }
    if (found.some((i) => taken.has(i.id))) { row.message = `${found[0].item_code} is already matched to an earlier row in this file.`; continue; }
    row.items = found.map((i) => ({ id: i.id, code: i.item_code, name: i.display_name }));

    // which show does this belong to (for label matching and show totals)
    const item = found[0];
    row.showId = (await tx`
      select si.show_id from show_items si join shows s on s.id = si.show_id
      where si.item_id = ${item.id} and (${a.showId ?? null}::uuid is null and s.status in ('live','ended') or si.show_id = ${a.showId ?? null})
      order by s.ended_at desc nulls first limit 1`)[0]?.show_id ?? null;

    if (found.length === 1) {
      const sale = (await tx`select id, channel_id, show_id, gross_cents, discount_cents, fees_estimated, external_ref from sales where item_id = ${item.id} and status in ('completed','partially_refunded')`)[0];
      if (sale) {
        const sameOrder = sale.external_ref === null || sale.external_ref === row.orderId;
        if (sale.channel_id === ch.id && sameOrder && (sale.fees_estimated || sale.external_ref === null)) {
          row.state = "update_sale"; row.saleId = sale.id; row.showId = sale.show_id ?? row.showId;
          const filePrice = row.priceCents - row.discountCents, recorded = Number(sale.gross_cents) - Number(sale.discount_cents);
          if (filePrice !== recorded) row.priceDiffersCents = recorded;
          row.message = hasFees ? "Already recorded during the show. The real fees and order number will be filled in." : "Already recorded during the show. The order number will be filled in (this file has no fee columns).";
          taken.add(item.id); continue;
        }
        row.message = `${item.item_code} already has a sale recorded${sale.external_ref ? ` (order ${sale.external_ref})` : ""}. Nothing changed. Check it under Sales.`; continue;
      }
    }
    const blocked = found.find((i) => !["in_stock", "listed", "reserved", "processing", "returned", "missing"].includes(i.status));
    if (blocked) { row.message = `${blocked.item_code} isn't available to sell (${blocked.status.replace(/_/g, " ")}).`; continue; }
    for (const i of found) taken.add(i.id);
    row.state = "new_sale";
    row.message = hasFees ? "New sale with the fees from the file." : "New sale. This file has no fee columns, so fees will be estimates.";
  }
  for (const r of out) counts[r.state]++;
  return { headers, mapping, format: detected.format, missing, rows: out, counts, hasFees };
}

/**
 * Fill in the real numbers on a sale that was recorded during a show. Changes ONLY fees, shipping and order details.
 * The sold price is never changed here. Safe to run twice with the same values.
 */
export async function applyActualsToSale(tx: Tx, saleId: string, a: {
  marketplaceFeeCents?: number | null; processingFeeCents?: number | null; shippingCostCents?: number | null; shippingChargedCents?: number | null;
  externalOrderId?: string | null; buyer?: string | null;
}): Promise<{ saleId: string; orderId: string | null; feesActual: boolean }> {
  const s = (await tx`select id, item_id, order_id, channel_id, show_id, status from sales where id = ${saleId} for update`)[0];
  if (!s) throw new UserError("Sale not found.");
  if (!["completed", "partially_refunded"].includes(s.status)) throw new UserError("That sale was refunded or canceled, so it wasn't changed.");
  const feesActual = a.marketplaceFeeCents != null || a.processingFeeCents != null;
  if (feesActual) await tx`update sales set marketplace_fee_cents = ${a.marketplaceFeeCents ?? 0}, processing_fee_cents = ${a.processingFeeCents ?? 0}, fees_estimated = false where id = ${saleId}`;
  if (a.shippingCostCents != null) await tx`update sales set shipping_cost_cents = ${a.shippingCostCents} where id = ${saleId}`;
  if (a.shippingChargedCents != null) await tx`update sales set shipping_charged_cents = ${a.shippingChargedCents} where id = ${saleId}`;
  let orderId: string | null = s.order_id;
  const ext = a.externalOrderId?.trim() || null;
  if (ext) {
    await tx`update sales set external_ref = ${ext} where id = ${saleId}`;
    const existing = s.channel_id ? (await tx`select id from orders where channel_id = ${s.channel_id} and external_order_id = ${ext}`)[0]?.id ?? null : null;
    if (existing && existing !== orderId) {
      // Whatnot put several items in one order: move this sale onto that order and retire the placeholder made during the show
      await tx`update sales set order_id = ${existing} where id = ${saleId}`;
      if (orderId && !(await tx`select 1 from sales where order_id = ${orderId} limit 1`).length)
        await tx`update orders set status = 'canceled', packing_notes = ${`Combined into Whatnot order ${ext}.`} where id = ${orderId} and status = 'awaiting_fulfillment'`;
      orderId = existing;
    } else if (orderId) {
      await tx`update orders set external_order_id = ${ext} where id = ${orderId} and external_order_id is distinct from ${ext}`;
    }
  }
  if (orderId && a.buyer) await tx`update orders set buyer = ${a.buyer} where id = ${orderId} and buyer is distinct from ${a.buyer}`;
  await tx`update show_items set external_order_ref = coalesce(${ext}, external_order_ref), buyer = coalesce(${a.buyer ?? null}, buyer)
           where item_id = ${s.item_id} and show_id is not distinct from ${s.show_id} and result = 'sold'`;
  return { saleId, orderId, feesActual };
}

export type SalesImportResult = {
  batchId: string; total: number; created: number; updated: number; duplicates: number; unmatched: number; notSales: number; failed: number;
  errors: { row: number; message: string }[];
  priceDifferences: { row: number; itemCode: string; recordedCents: number; fileCents: number }[];
  unmatchedRows: { row: number; orderId: string | null; title: string | null; sku: string | null; message: string }[];
};

/** Commit a sales file. Every sale goes through core.recordSale; re-importing the same file changes nothing. */
export async function commitSalesImport(tx: Tx, a: SalesImportInput & { filename?: string | null; userId?: string | null }): Promise<SalesImportResult> {
  const preview = await previewSalesImport(tx, a);
  if (preview.missing.length) throw new UserError(`Match these columns first: ${preview.missing.map((m) => SALES_FIELDS.find((f) => f.key === m)!.label).join(", ")}.`);
  const ch = await whatnotChannel(tx);
  const batchId = await startImport(tx, { kind: "whatnot_sales", filename: a.filename ?? null, mapping: { mapping: preview.mapping, showId: a.showId ?? null, format: preview.format }, userId: a.userId ?? null });
  const res: SalesImportResult = { batchId, total: preview.rows.length, created: 0, updated: 0, duplicates: 0, unmatched: 0, notSales: 0, failed: 0, errors: [], priceDifferences: [], unmatchedRows: [] };
  const explicitFees = preview.hasFees;
  for (const row of preview.rows) {
    if (row.state === "duplicate") { res.duplicates++; continue; }
    if (row.state === "not_a_sale") { res.notSales++; continue; }
    if (row.state === "unmatched") { res.unmatched++; res.unmatchedRows.push({ row: row.index, orderId: row.orderId, title: row.title, sku: row.sku, message: row.message }); continue; }
    if (row.state === "problem") { res.failed++; res.errors.push({ row: row.index, message: row.message }); continue; }
    const q = row.items.length;
    // one row can cover several identical items: split every amount so the parts add up exactly
    const split = (cents: number | null) => (cents === null ? row.items.map(() => null) : allocate(cents, row.items.map(() => 1)));
    const price = split(row.priceCents), disc = split(row.discountCents), shipC = split(row.shippingChargedCents), mf = split(row.marketplaceFeeCents), pf = split(row.processingFeeCents), shipS = split(row.shippingCostCents);
    try {
      await tx.savepoint(async (sp) => {
        for (let u = 0; u < q; u++) {
          const key = q === 1 ? row.key! : `${row.key}|${u + 1}`;
          const status = await importOnce(sp, "sales:whatnot", key, batchId, async () => {
            if (row.state === "update_sale") {
              await applyActualsToSale(sp, row.saleId!, { marketplaceFeeCents: explicitFees ? mf[u] ?? 0 : null, processingFeeCents: explicitFees ? pf[u] ?? 0 : null, shippingCostCents: shipS[u], shippingChargedCents: shipC[u], externalOrderId: row.orderId, buyer: row.buyer });
              return { entity: "sale", id: row.saleId! };
            }
            const made = await recordSale(sp, {
              itemId: row.items[u].id, channelId: ch.id, showId: row.showId, soldAt: row.soldAt, grossCents: price[u]!, discountCents: disc[u] ?? 0, shippingChargedCents: shipC[u] ?? 0,
              marketplaceFeeCents: explicitFees ? mf[u] ?? 0 : undefined, processingFeeCents: explicitFees ? pf[u] ?? 0 : undefined, shippingCostCents: shipS[u] ?? 0,
              externalRef: row.orderId, order: { externalOrderId: row.orderId, buyer: row.buyer }, userId: a.userId ?? null,
            });
            if (row.showId) await sp`update show_items set result = 'sold', sold_price_cents = ${price[u]! - (disc[u] ?? 0)}, external_order_ref = ${row.orderId}, buyer = coalesce(${row.buyer}, buyer), recorded_at = coalesce(recorded_at, now())
                                     where show_id = ${row.showId} and item_id = ${row.items[u].id}`;
            return { entity: "sale", id: made.saleId };
          });
          if (status === "duplicate") throw new UserError("Already imported.");
        }
      });
      if (row.state === "update_sale") {
        res.updated++;
        if (row.priceDiffersCents !== null) res.priceDifferences.push({ row: row.index, itemCode: row.items[0].code, recordedCents: row.priceDiffersCents, fileCents: row.priceCents! - row.discountCents });
      } else res.created += q;
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      res.failed++; res.errors.push({ row: row.index, message: e.message });
    }
  }
  await finishImport(tx, batchId, { total: res.total, imported: res.created + res.updated, duplicates: res.duplicates, failed: res.failed + res.unmatched, errors: [...res.errors, ...res.unmatchedRows.map((u) => ({ row: u.row, message: u.message }))] });
  return res;
}

// ---------- payouts ----------

export type PayoutField = "date" | "amount" | "ref" | "note";
export type PayoutMapping = Partial<Record<PayoutField, string | null>>;
export const PAYOUT_FIELDS: { key: PayoutField; label: string; required?: boolean; hints: string[] }[] = [
  { key: "date", label: "Date paid", required: true, hints: ["paid on", "payout date", "date paid", "paid at", "arrival date", "date", "created", "created at", "initiated at"] },
  { key: "amount", label: "Amount", required: true, hints: ["amount", "payout amount", "net amount", "total", "net"] },
  { key: "ref", label: "Payout number", hints: ["payout id", "payout_id", "id", "reference", "transaction id", "reference id", "transfer id"] },
  { key: "note", label: "Note", hints: ["status", "description", "note", "memo", "destination"] },
];
export function detectPayoutMapping(headers: string[]): PayoutMapping {
  const byNorm = new Map(headers.map((h) => [norm(h), h]));
  const used = new Set<string>(); const mapping: PayoutMapping = {};
  for (const f of PAYOUT_FIELDS) { const hit = f.hints.map((h) => byNorm.get(norm(h))).find((h) => h && !used.has(h)); mapping[f.key] = hit ?? null; if (hit) used.add(hit); }
  return mapping;
}
export function parseDateOnly(s: string | null): string | null {
  if (!s) return null;
  const v = s.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(v);
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}
export type PayoutRow = { index: number; date: string | null; amountCents: number | null; ref: string; note: string | null; state: "new" | "duplicate" | "problem"; message: string };
export type PayoutPreview = { headers: string[]; mapping: PayoutMapping; missing: PayoutField[]; rows: PayoutRow[]; hasRefColumn: boolean };

export async function previewPayoutImport(tx: Tx, a: { text: string; mapping?: PayoutMapping | null }): Promise<PayoutPreview> {
  const { headers, rows: raw } = parseCsv(a.text);
  if (!headers.length) throw new UserError("That file is empty.");
  const mapping: PayoutMapping = { ...detectPayoutMapping(headers) };
  for (const [k, v] of Object.entries(a.mapping ?? {})) mapping[k as PayoutField] = v && headers.includes(v) ? v : v === null || v === "" ? null : mapping[k as PayoutField];
  const missing = PAYOUT_FIELDS.filter((f) => f.required && !mapping[f.key]).map((f) => f.key);
  if (missing.length) return { headers, mapping, missing, rows: [], hasRefColumn: !!mapping.ref };
  const ch = await whatnotChannel(tx);
  const seen = new Map<string, number>();
  const rows: PayoutRow[] = [];
  for (let n = 0; n < raw.length; n++) {
    const r = raw[n];
    const date = parseDateOnly(r[mapping.date!] ?? null), amountCents = fileMoneyToCents(r[mapping.amount!] ?? null);
    const given = mapping.ref ? (r[mapping.ref] ?? "").trim() : "";
    // without a payout number in the file, the date and amount stand in for one (a second identical payout the same day gets #2)
    let ref = given;
    if (!ref) { const base = `auto:${date}:${amountCents}`; const k = (seen.get(base) ?? 0) + 1; seen.set(base, k); ref = k === 1 ? base : `${base}#${k}`; }
    const row: PayoutRow = { index: n + 1, date, amountCents, ref, note: mapping.note ? (r[mapping.note] ?? "").trim() || null : null, state: "new", message: "" };
    if (!date) { row.state = "problem"; row.message = "Couldn't read the date."; }
    else if (amountCents === null) { row.state = "problem"; row.message = "Couldn't read the amount."; }
    else if ((await tx`select 1 from payouts where channel_id = ${ch.id} and external_ref = ${ref}`).length || (await tx`select 1 from import_keys where kind = 'payouts:whatnot' and key = ${ref}`).length) { row.state = "duplicate"; row.message = "Already imported. Skipped."; }
    rows.push(row);
  }
  return { headers, mapping, missing, rows, hasRefColumn: !!mapping.ref };
}
export async function commitPayoutImport(tx: Tx, a: { text: string; mapping?: PayoutMapping | null; filename?: string | null; userId?: string | null }) {
  const p = await previewPayoutImport(tx, a);
  if (p.missing.length) throw new UserError(`Match these columns first: ${p.missing.map((m) => PAYOUT_FIELDS.find((f) => f.key === m)!.label).join(", ")}.`);
  const ch = await whatnotChannel(tx);
  const batchId = await startImport(tx, { kind: "whatnot_payouts", filename: a.filename ?? null, mapping: p.mapping, userId: a.userId ?? null });
  const res = { batchId, total: p.rows.length, imported: 0, duplicates: 0, failed: 0, totalCents: 0, errors: [] as { row: number; message: string }[] };
  for (const row of p.rows) {
    if (row.state === "duplicate") { res.duplicates++; continue; }
    if (row.state === "problem") { res.failed++; res.errors.push({ row: row.index, message: row.message }); continue; }
    const status = await importOnce(tx, "payouts:whatnot", row.ref, batchId, async () => {
      const id = (await tx`insert into payouts (channel_id, paid_on, amount_cents, external_ref, note) values (${ch.id}, ${row.date}, ${row.amountCents}, ${row.ref}, ${row.note}) returning id`)[0].id as string;
      return { entity: "payout", id };
    });
    if (status === "duplicate") res.duplicates++; else { res.imported++; res.totalCents += row.amountCents!; }
  }
  await finishImport(tx, batchId, { total: res.total, imported: res.imported, duplicates: res.duplicates, failed: res.failed, errors: res.errors });
  return res;
}

// ---------- connection status (the result of the last "Test connection") ----------

export type WhatnotStatus = { testedAt: string; ok: boolean; reason: string | null; detail: string | null; username: string | null; canGoLive: boolean | null; productsOnFirstPage: number | null };
export const getStatus = (tx: Tx) => getSetting<WhatnotStatus>(tx, "whatnot_status");
export const saveStatus = (tx: Tx, s: WhatnotStatus) => setSetting(tx, "whatnot_status", s);
