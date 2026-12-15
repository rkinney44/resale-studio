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
import { todayISO } from "@/lib/time";
import * as core from "@/server/core";
import { UserError, estimateFees, startImport, importOnce, finishImport } from "@/server/core";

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
  /** per row (by its SKU): the price or condition she chose on screen */
  overrides?: Record<string, { priceCents?: number | null; condition?: string | null }> | null;
};
/** A value Whatnot requires (help.whatnot.com article 7440530071821) that this app can't work out: she chooses it. */
export type NeedsChoice = { sku: string; title: string; field: "category" | "subCategory" | "shippingProfile" | "price" | "condition"; label: string; options?: string[] };
export type ExportResult = { headers: string[]; rows: string[][]; csv: string; filename: string; itemCount: number; warnings: string[]; profile: CsvProfile; needsChoice: NeedsChoice[] };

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
  const needsChoice: NeedsChoice[] = [];
  const subsFor = category ? profile.values.subCategories[category] ?? [] : [];
  const rows = lines.map((line) => {
    const i = line.rep;
    const sku = line.grouped ? variantSku(i.product_code!, [i.size, i.color, i.pattern, i.v_material, i.v_style]) : i.item_code;
    if (skus.has(sku)) warnings.push(`Two rows share the item number ${sku} (same product and size in different conditions). Sales of it will need matching by hand.`);
    skus.add(sku);
    const ov = o.overrides?.[sku] ?? null;
    const prices = [...new Set(line.members.map(priceOf))];
    const price = ov?.priceCents ?? prices.find((p) => p !== null) ?? null;
    if (price === null) noPrice.push(sku); else if (prices.length > 1 && ov?.priceCents == null) mixedPrice.push(sku);
    const allowed = (subCategory && profile.values.conditions[subCategory]) || (category && profile.values.conditions[category]) || null;
    const chosenCondition = ov?.condition && allowed?.includes(ov.condition) ? ov.condition : null;
    const condition = chosenCondition ?? conditionFor(profile, i.condition, category, subCategory);
    if (i.condition && !condition) noCondition.push(sku);
    let title = buildTitle(line.grouped ? { ...i, listing_title: null } : i, true);
    if (o.lotInTitle !== false && o.showId && !line.grouped && i.lot_number != null) title = `#${i.lot_number} ${title}`;
    // what Whatnot requires on every row and this app can't work out: ask instead of leaving it blank
    if (!category) needsChoice.push({ sku, title, field: "category", label: "Category", options: profile.values.categories });
    if (category && subsFor.length && !subCategory) needsChoice.push({ sku, title, field: "subCategory", label: "Sub category", options: subsFor });
    if (!o.shippingProfile) needsChoice.push({ sku, title, field: "shippingProfile", label: "Shipping weight", options: profile.values.shippingProfiles });
    if (price === null) needsChoice.push({ sku, title, field: "price", label: o.type === "auction" ? "Starting bid" : "Price" });
    if (allowed && !condition) needsChoice.push({ sku, title, field: "condition", label: "Condition", options: allowed });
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
  const stamp = todayISO();
  return { headers, rows, csv: toCsv(headers, rows), filename: `whatnot-${o.type === "auction" ? "auctions" : "buy-it-now"}-${stamp}.csv`, itemCount: items.length, warnings, profile, needsChoice };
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

// ---------- reading a Whatnot report (Financial report, Weekly Orders report, or any sales file) ----------
//
// Every row of the file is handled on purpose, by its row type:
//  - ORDER_EARNINGS: a sale (core.recordSale), or the real numbers for a sale already recorded (a live show tap, an API pull).
//  - ORDER_REFUND: core.recordRefund on the sale of that order.
//  - SHIPPING_CHARGE, ORDER_REFUND_SHIPPING_COSTS, CARRIER_ADJUSTMENT, CARRIER_ADJUSTMENT_REFUND, TIP: core.recordAdjustment.
//  - APPEALED_ORDER_REFUND(_SHIPPING_COSTS), any type this app doesn't know, and any row it can't match or can't read:
//    core.raiseException with the raw row, a plain summary and a stable dedupe key. Nothing is skipped silently.
// What Whatnot documents (developers.whatnot.com/reports, read 2026-12-15): transaction_amount is signed, "negative for
// charges and refunds"; coupon_cost is negative when a coupon was applied. The sign of the fee columns is NOT documented,
// so fees are read as costs and, when the row carries its own total (transaction_amount), checked against it. When a row
// can't be checked, the preview says how it was read and the import waits for her confirmation.

export type SalesField = "orderId" | "sku" | "title" | "lot" | "price" | "discount" | "shippingCharged" | "marketplaceFee" | "marketplaceFeeTax"
  | "processingFee" | "processingFeeTax" | "shippingCost" | "net" | "buyer" | "soldAt" | "kind" | "quantity" | "lineId" | "message";
export type SalesMapping = Partial<Record<SalesField, string | null>>;
/** Every column this app can use from a sales file. The first hints are the names in Whatnot's Financial report, then its Weekly Orders report. */
export const SALES_FIELDS: { key: SalesField; label: string; required?: boolean; hints: string[] }[] = [
  { key: "orderId", label: "Order number", required: true, hints: ["order_id", "order id", "order number", "order #", "order no", "order"] },
  { key: "sku", label: "Item number (SKU)", hints: ["sku", "seller sku", "item number", "item sku", "product sku"] },
  { key: "title", label: "Listing title", hints: ["listing_title", "listing title", "product name", "item name", "title", "product", "item", "listing"] },
  { key: "lot", label: "Auction or show label number", hints: ["lot", "lot number", "lot #", "auction number", "auction #", "auction no", "label number"] },
  { key: "price", label: "Sold price", required: true, hints: ["original_item_price", "original item price", "sold price", "sale price", "item price", "winning bid", "price", "subtotal"] },
  { key: "discount", label: "Coupon or discount", hints: ["coupon_cost", "coupon cost", "coupon", "discount", "seller discount"] },
  { key: "shippingCharged", label: "Shipping the buyer paid you", hints: ["shipping charged", "buyer shipping", "shipping paid by buyer"] },
  { key: "marketplaceFee", label: "Whatnot fee (commission)", hints: ["commission_fee", "commission fee", "commission", "marketplace fee", "whatnot fee", "seller fee"] },
  { key: "marketplaceFeeTax", label: "Tax on the Whatnot fee", hints: ["commission_tax", "tax on commission", "commission tax"] },
  { key: "processingFee", label: "Payment processing fee", hints: ["processing_fee", "payment processing fee", "processing fee", "processing"] },
  { key: "processingFeeTax", label: "Tax on the processing fee", hints: ["processing_fee_tax", "tax on payment processing fee", "processing fee tax"] },
  { key: "shippingCost", label: "Shipping you paid", hints: ["seller_shipping_charge", "seller shipping charge", "shipping fee", "seller shipping", "shipping cost", "label cost"] },
  { key: "net", label: "What you were paid for the line", hints: ["transaction_amount", "transaction amount", "net", "net earnings", "earnings", "seller earnings"] },
  { key: "buyer", label: "Buyer", hints: ["buyer_name", "buyer name", "buyer", "buyer username", "username", "customer"] },
  { key: "soldAt", label: "Sold date", hints: ["order_placed_at_utc", "order placed at utc", "order placed at", "order date", "sold at", "sold date", "placed at", "transaction_completed_at_utc", "transaction completed at utc", "date"] },
  { key: "kind", label: "Line type", hints: ["transaction_type", "transaction type"] },
  { key: "quantity", label: "Quantity", hints: ["quantity_sold", "quantity sold", "quantity", "qty"] },
  { key: "lineId", label: "Line id", hints: ["ledger_transaction_id", "ledger transaction id", "order item id", "order_item_id", "line id", "transaction id"] },
  { key: "message", label: "Whatnot's note", hints: ["transaction_message", "transaction message", "message"] },
];
/** Columns Whatnot documents for its Financial report (developers.whatnot.com/reports, read 2026-12-15). Used only to recognize that file. */
export const FINANCIAL_REPORT_COLUMNS = ["transaction_completed_at_utc", "order_placed_at_utc", "seller_id", "transaction_type", "transaction_message", "order_id", "listing_title", "listing_description",
  "product_category", "buy_format", "sale_type", "quantity_sold", "sku", "cost_of_goods", "livestream_id", "livestream_title", "buyer_name", "buyer_state", "buyer_country", "shipment_id",
  "transaction_currency", "transaction_amount", "buyer_paid", "original_item_price", "coupon_cost", "post_coupon_price", "seller_shipping_charge", "commission_fee", "commission_tax",
  "processing_fee", "processing_fee_tax", "ledger_transaction_id"];

export type ReportFormat = "whatnot_financial_report" | "whatnot_weekly_orders_report" | "unknown";
export function detectSalesMapping(headers: string[]): { mapping: SalesMapping; format: ReportFormat } {
  const byNorm = new Map(headers.map((h) => [norm(h), h]));
  const used = new Set<string>();
  const mapping: SalesMapping = {};
  for (const f of SALES_FIELDS) {
    const hit = f.hints.map((h) => byNorm.get(norm(h))).find((h) => h && !used.has(h));
    mapping[f.key] = hit ?? null;
    if (hit) used.add(hit);
  }
  const has = (cols: string[]) => cols.every((c) => byNorm.has(norm(c)));
  // same columns with snake_case names (Financial report) or spaced names (Weekly Orders report, help.whatnot.com article 36772664621837)
  const isReport = has(["order_id", "transaction_type", "original_item_price", "commission_fee", "processing_fee", "ledger_transaction_id"]);
  const format: ReportFormat = isReport && headers.some((h) => h.includes("_")) ? "whatnot_financial_report"
    : has(["order id", "transaction type", "original item price", "commission fee", "payment processing fee"]) ? "whatnot_weekly_orders_report" : isReport ? "whatnot_financial_report" : "unknown";
  return { mapping, format };
}

/** The row types Whatnot documents for transaction_type. Anything else is "unknown" and goes to Needs review. */
export type RowType = "sale" | "refund" | "refund_shipping" | "appealed_refund" | "appealed_refund_shipping" | "shipping_charge" | "carrier_adjustment" | "carrier_adjustment_refund" | "tip" | "unknown";
const ROW_TYPES: Record<string, RowType> = {
  "order earnings": "sale", "order refund": "refund", "order refund shipping costs": "refund_shipping",
  "appealed order refund": "appealed_refund", "appealed order refund shipping costs": "appealed_refund_shipping",
  "shipping charge": "shipping_charge", "carrier adjustment": "carrier_adjustment", "carrier adjustment refund": "carrier_adjustment_refund",
  "tip": "tip", "tips": "tip",
};
export const ROW_TYPE_LABEL: Record<RowType, string> = {
  sale: "Sales", refund: "Refunds", refund_shipping: "Refunded shipping", appealed_refund: "Appealed refunds", appealed_refund_shipping: "Appealed refund shipping",
  shipping_charge: "Shipping charges", carrier_adjustment: "Carrier adjustments", carrier_adjustment_refund: "Carrier adjustment refunds", tip: "Tips", unknown: "Unknown row types",
};
export const rowTypeOf = (raw: string | null): RowType => (raw === null ? "sale" : ROW_TYPES[norm(raw)] ?? "unknown");

export type SalesRowState = "new_sale" | "update_sale" | "duplicate" | "refund" | "adjustment" | "already_counted" | "unmatched" | "review" | "problem";
export type MoneyEffect = { revenueCents: number; feesCents: number; shippingCents: number };
export type SalesRow = {
  /** row number in the file, counting the first data row as 1 */
  index: number;
  rowType: RowType; rawType: string | null;
  orderId: string | null; sku: string | null; title: string | null; lot: number | null; buyer: string | null; soldAt: string | null; quantity: number;
  priceCents: number | null; discountCents: number; shippingChargedCents: number | null;
  marketplaceFeeCents: number | null; processingFeeCents: number | null; shippingCostCents: number | null;
  /** transaction_amount: signed, from her side (Whatnot: negative for charges and refunds) */
  amountCents: number | null;
  /** the stable key of this line: never the same for a refund and the sale it refunds */
  key: string;
  state: SalesRowState; matchedBy: "item_number" | "product_number" | "show_label" | "by_hand" | "order" | "earlier_import" | null;
  items: { id: string; code: string; name: string }[];
  /** set for "one of these" sales: the product and size/color sold; the unit is scanned at picking */
  unbound: { productId: string; variantId: string | null; label: string; available: number } | null;
  /** sales this row fills in (update_sale) or refunds (refund) */
  saleIds: string[];
  showId: string | null;
  /** a recorded sale with a different price than the file. Changed only when she picks "Use Whatnot's number". */
  priceDiffersCents: number | null;
  adjustment: { kind: "tip" | "shipping_adjustment" | "carrier_adjustment"; amountCents: number } | null;
  refund: { amountCents: number } | null;
  /** how this app read the row's money, in plain words */
  interpretation: string | null;
  /** the documentation doesn't settle how to read this row: the import waits for her confirmation */
  needsConfirm: boolean;
  /** what this row does to revenue, fees and seller-paid shipping when imported */
  effect: MoneyEffect;
  /** for rows that go to Needs review */
  review: { kind: string; summary: string; dedupeKey: string; alreadyThere: boolean } | null;
  assumption: string | null;
  message: string;
  raw: Record<string, string>;
};
export type SalesPreview = {
  headers: string[]; mapping: SalesMapping; format: ReportFormat; missing: SalesField[];
  rows: SalesRow[];
  counts: Record<SalesRowState, number>;
  /** per row type: how many rows and their transaction amounts */
  byType: { type: RowType; label: string; rows: number; amountCents: number }[];
  /** what the whole import does to revenue, fees and seller-paid shipping */
  net: MoneyEffect;
  needsConfirm: number;
  priceDifferences: number;
  hasFees: boolean;
};
export type SalesImportInput = {
  text: string; mapping?: SalesMapping | null; showId?: string | null;
  /** row index -> item number typed by the owner */ manual?: Record<string, string> | null;
};
export type SalesCommitInput = SalesImportInput & {
  filename?: string | null; userId?: string | null;
  /** she read the "how this row was read" notes and agrees */ confirmed?: boolean;
  /** rows whose recorded price should become Whatnot's number, or "all" */ useFilePrices?: "all" | number[] | null;
};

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
/** Short stable fingerprint of a row's cells, for rows that carry no line id. */
function fingerprint(r: Record<string, string>): string {
  const s = Object.keys(r).sort().map((k) => `${k}=${r[k]}`).join("\u0001");
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = Math.imul(h2 ^ c, 2246822519) >>> 0; }
  return `${h1.toString(36)}${h2.toString(36)}`;
}
const money = (c: number) => `$${(Math.abs(c) / 100).toFixed(2)}`;
const zero = (): MoneyEffect => ({ revenueCents: 0, feesCents: 0, shippingCents: 0 });
/** The key both the file and the API use for one unit of one Whatnot order line, so the two can never both create a sale for it. */
export function orderLineKeys(orderId: string, sku: string | null, title: string | null, quantity: number, occurrence: number): string[] {
  const what = norm(sku || title || "line").replace(/ /g, "-") || "line";
  return Array.from({ length: Math.max(1, quantity) }, (_, u) => `${orderId}|${what}|${occurrence}|${u + 1}`);
}
export const LINE_KIND = "whatnot:line";

type Avail = { id: string; item_code: string; display_name: string; status: string };
type MatchCtx = { taken: Set<string>; takenUnbound: Map<string, number>; claimedSales: Set<string>; channelId: string; showId: string | null };
type LineMatch = {
  state: "new_sale" | "update_sale" | "duplicate" | "unmatched" | "problem";
  matchedBy: SalesRow["matchedBy"]; items: Avail[]; unbound: SalesRow["unbound"]; saleIds: string[]; showId: string | null; message: string;
  existing: { id: string; gross_cents: number; discount_cents: number; fees_estimated: boolean }[];
};

/**
 * Work out what one sold line (from a report row or an API order item) is: which physical item, or "one of these"
 * when several identical units could be it, or an existing sale to fill in. Shared by the file import and the API pull.
 * Never picks an arbitrary unit: with more than one available unit of a product and size/color, the sale waits for a scan.
 */
async function matchSaleLine(tx: Tx, c: MatchCtx, l: { orderId: string; sku: string | null; title: string | null; lot: number | null; quantity: number; manual: string | null; lineKeys: string[] }): Promise<LineMatch> {
  const out: LineMatch = { state: "unmatched", matchedBy: null, items: [], unbound: null, saleIds: [], showId: null, message: "", existing: [] };
  // already made from another source (an API pull or an earlier file) for this very order line
  const prior = await tx<{ entity_id: string | null }[]>`select entity_id from import_keys where kind = ${LINE_KIND} and key in ${tx(l.lineKeys)}`;
  if (prior.length) {
    const ids = prior.map((p) => p.entity_id).filter((x): x is string => !!x);
    const ex = ids.length ? await tx<LineMatch["existing"]>`select id, gross_cents::int, discount_cents::int, fees_estimated from sales where id in ${tx(ids)} and status in ('completed','partially_refunded')` : [];
    out.existing = ex; out.saleIds = ex.map((e) => e.id); out.matchedBy = "earlier_import";
    if (ex.length && ex.some((e) => e.fees_estimated)) { out.state = "update_sale"; out.message = "Already recorded from Whatnot's order list. The real fees will be filled in."; }
    else { out.state = "duplicate"; out.message = "This order line is already recorded. Nothing changes."; }
    return out;
  }
  const byCode = (code: string) => tx<Avail[]>`select id, item_code, display_name, status from v_items where item_code = ${code}`;
  let found: Avail[] = [];
  if (l.manual) {
    const k = classifyScan(l.manual);
    found = k.kind === "item" ? await byCode(k.value) : [];
    if (!found.length) { out.message = `${l.manual} isn't one of your item numbers.`; return out; }
    out.matchedBy = "by_hand";
  }
  if (!found.length && l.sku) {
    const k = classifyScan(l.sku);
    if (k.kind === "item") { found = await byCode(k.value); if (found.length) out.matchedBy = "item_number"; }
    else {
      const m = /^(PRD-\d+)(?:-(.+))?$/i.exec(l.sku.trim());
      if (m) {
        const variants = await tx<{ product_id: string; product_code: string; variant_id: string | null; size: string | null; color: string | null; pattern: string | null; material: string | null; style: string | null }[]>`
          select p.id as product_id, p.product_code, v.id as variant_id, v.size, v.color, v.pattern, v.material, v.style
          from products p left join variants v on v.product_id = p.id where p.product_code = ${m[1].toUpperCase()}`;
        const want = l.sku.trim().toUpperCase();
        const hit = variants.filter((v) => variantSku(v.product_code, [v.size, v.color, v.pattern, v.material, v.style]) === want);
        if (hit.length === 1) {
          const h = hit[0];
          out.matchedBy = "product_number";
          // a sale of this product already on this order (recorded by hand, or during a show): fill it in
          const ex = (await tx<(LineMatch["existing"][number])[]>`
            select s.id, s.gross_cents::int, s.discount_cents::int, s.fees_estimated from sales s left join orders o on o.id = s.order_id
            where s.channel_id = ${c.channelId} and s.status in ('completed','partially_refunded') and s.product_id = ${h.product_id} and s.variant_id is not distinct from ${h.variant_id}
              and (s.external_ref = ${l.orderId} or o.external_order_id = ${l.orderId}) order by s.created_at`).filter((s) => !c.claimedSales.has(s.id));
          if (ex.length >= l.quantity) {
            out.existing = ex.slice(0, l.quantity); out.saleIds = out.existing.map((e) => e.id);
            out.state = out.existing.some((e) => e.fees_estimated) ? "update_sale" : "duplicate";
            out.message = out.state === "update_sale" ? "Already recorded. The real fees will be filled in." : "Already recorded with Whatnot's numbers. Nothing changes.";
            return out;
          }
          const pool = await tx<Avail[]>`
            select i.id, i.item_code, i.display_name, i.status from v_items i
            where i.product_id = ${h.product_id} and i.variant_id is not distinct from ${h.variant_id} and i.status in ('in_stock','listed','processing') order by i.item_seq`;
          const unboundSold = (await tx`select count(*)::int as n from order_lines where item_id is null and product_id = ${h.product_id} and variant_id is not distinct from ${h.variant_id} and status in ('completed','partially_refunded')`)[0].n as number;
          const vkey = `${h.product_id}|${h.variant_id ?? ""}`;
          const free = pool.filter((i) => !c.taken.has(i.id));
          const available = free.length - unboundSold - (c.takenUnbound.get(vkey) ?? 0);
          const label = (await tx`select coalesce(display_name, ${l.sku}) as d from v_availability where product_id = ${h.product_id} and variant_id is not distinct from ${h.variant_id}`)[0]?.d as string ?? l.sku;
          if (available < l.quantity) { out.message = `${l.sku}: the file shows ${l.quantity} sold but ${Math.max(0, available)} ${available === 1 ? "is" : "are"} available here. Find the units or fix the count, then match it.`; return out; }
          if (available === 1 && l.quantity === 1 && free.length === 1) { found = free; } // exactly one unit can be it: that is not a guess
          else {
            out.unbound = { productId: h.product_id, variantId: h.variant_id, label, available };
            out.state = "new_sale";
            out.message = `Sold as "one of these" (${available} ${label} available). No unit is chosen now: you'll scan the one you actually pick.`;
            return out;
          }
        }
      }
    }
  }
  if (!found.length && l.lot !== null && c.showId) {
    found = await tx<Avail[]>`select i.id, i.item_code, i.display_name, i.status from show_items si join v_items i on i.id = si.item_id where si.show_id = ${c.showId} and si.lot_number = ${l.lot}`;
    if (found.length) out.matchedBy = "show_label";
  }
  if (!found.length) {
    out.message = l.sku ? `No item with the number ${l.sku}.` : l.lot !== null && !c.showId ? `Looks like show label #${l.lot}. Choose which show this file is from, or match by hand.` : "No item number on this row. Match it by hand.";
    return out;
  }
  out.items = found;
  if (l.quantity > 1) { out.state = "problem"; out.message = `The file shows ${l.quantity} sold, but ${found[0].item_code} is one physical item. Fix the quantity or match the others by hand.`; return out; }
  if (found.some((i) => c.taken.has(i.id))) { out.state = "problem"; out.message = `${found[0].item_code} is already matched to an earlier row in this file.`; return out; }
  const item = found[0];
  out.showId = (await tx`
    select si.show_id from show_items si join shows s on s.id = si.show_id
    where si.item_id = ${item.id} and (${c.showId}::uuid is null and s.status in ('live','ended') or si.show_id = ${c.showId})
    order by s.ended_at desc nulls first limit 1`)[0]?.show_id ?? null;
  const sale = (await tx`select s.id, s.channel_id, s.show_id, s.gross_cents::int, s.discount_cents::int, s.fees_estimated, s.external_ref, o.external_order_id
                         from sales s left join orders o on o.id = s.order_id where s.item_id = ${item.id} and s.status in ('completed','partially_refunded')`)[0];
  if (sale) {
    const sameOrder = (sale.external_ref === null && sale.external_order_id === null) || sale.external_ref === l.orderId || sale.external_order_id === l.orderId;
    if (sale.channel_id === c.channelId && sameOrder) {
      out.existing = [{ id: sale.id, gross_cents: sale.gross_cents, discount_cents: sale.discount_cents, fees_estimated: sale.fees_estimated }];
      out.saleIds = [sale.id]; out.showId = sale.show_id ?? out.showId;
      out.state = sale.fees_estimated || sale.external_ref === null ? "update_sale" : "duplicate";
      out.message = out.state === "update_sale" ? "Already recorded (during the show or by hand). The real fees and order number will be filled in." : "Already recorded with Whatnot's numbers. Nothing changes.";
      return out;
    }
    out.state = "problem"; out.message = `${item.item_code} already has a sale recorded${sale.external_ref ? ` (order ${sale.external_ref})` : ""}${sale.channel_id !== c.channelId ? " somewhere else" : ""}. It may have sold twice.`;
    return out;
  }
  const blocked = found.find((i) => !["in_stock", "listed", "processing", "returned", "missing"].includes(i.status));
  if (blocked) { out.state = "problem"; out.message = `${blocked.item_code} isn't available to sell (${blocked.status === "reserved" ? "on hold" : blocked.status.replace(/_/g, " ")}).`; return out; }
  out.state = "new_sale"; out.message = "New sale.";
  return out;
}

/** Read a report and work out what each row would do. Changes nothing. */
export async function previewSalesImport(tx: Tx, a: SalesImportInput): Promise<SalesPreview> {
  const { headers, rows: raw } = parseCsv(a.text);
  if (!headers.length) throw new UserError("That file is empty.");
  const detected = detectSalesMapping(headers);
  const mapping: SalesMapping = { ...detected.mapping };
  for (const [k, v] of Object.entries(a.mapping ?? {})) mapping[k as SalesField] = v && headers.includes(v) ? v : v === null || v === "" ? null : mapping[k as SalesField];
  const missing = SALES_FIELDS.filter((f) => f.required && !mapping[f.key]).map((f) => f.key);
  const counts: Record<SalesRowState, number> = { new_sale: 0, update_sale: 0, duplicate: 0, refund: 0, adjustment: 0, already_counted: 0, unmatched: 0, review: 0, problem: 0 };
  const hasFees = !!(mapping.marketplaceFee || mapping.processingFee);
  const empty: SalesPreview = { headers, mapping, format: detected.format, missing, rows: [], counts, byType: [], net: zero(), needsConfirm: 0, priceDifferences: 0, hasFees };
  if (missing.length) return empty;

  const ch = await whatnotChannel(tx);
  const get = (r: Record<string, string>, f: SalesField) => { const h = mapping[f]; const v = h ? r[h] : undefined; return v === undefined || v === "" ? null : v; };
  const ctx: MatchCtx = { taken: new Set(), takenUnbound: new Map(), claimedSales: new Set(), channelId: ch.id, showId: a.showId ?? null };
  const seenKeys = new Map<string, number>(), seenLines = new Map<string, number>();
  const out: SalesRow[] = [];
  // sale rows of each order in this file, so refunds and shipping rows can find them before anything is saved
  const fileSales = new Map<string, SalesRow[]>();

  for (let n = 0; n < raw.length; n++) {
    const r = raw[n];
    const rawType = mapping.kind ? get(r, "kind") : null;
    const rowType = mapping.kind ? (rawType === null ? "unknown" : rowTypeOf(rawType)) : "sale";
    const title = get(r, "title"), lotRaw = get(r, "lot"), lineId = get(r, "lineId"), orderId = get(r, "orderId");
    const row: SalesRow = {
      index: n + 1, rowType, rawType, orderId, sku: get(r, "sku"), title, buyer: get(r, "buyer"),
      lot: lotRaw && /^\D*(\d{1,6})\D*$/.test(lotRaw) ? Number(lotRaw.replace(/\D/g, "")) : lotFromTitle(title),
      soldAt: parseWhen(get(r, "soldAt"), mapping.soldAt), quantity: Math.max(1, Math.trunc(Number(get(r, "quantity") ?? "1")) || 1),
      priceCents: null, discountCents: 0, shippingChargedCents: absOrNull(fileMoneyToCents(get(r, "shippingCharged"))),
      marketplaceFeeCents: null, processingFeeCents: null, shippingCostCents: absOrNull(fileMoneyToCents(get(r, "shippingCost"))),
      amountCents: fileMoneyToCents(get(r, "net")),
      key: "", state: "problem", matchedBy: null, items: [], unbound: null, saleIds: [], showId: null, priceDiffersCents: null, adjustment: null, refund: null,
      interpretation: null, needsConfirm: false, effect: zero(), review: null, assumption: null, message: "", raw: r,
    };
    out.push(row);
    // a stable name per row type: a refund row never shares a key with the sale row of the same order
    const typeTag = rowType === "sale" ? "" : `${rowType}:`;
    const base = rowType === "sale" ? `${orderId ?? "no-order"}|${lineId ?? row.sku ?? (row.lot !== null ? `lot${row.lot}` : null) ?? title ?? "line"}`
      : `${typeTag}${orderId ?? "no-order"}|${lineId ?? fingerprint(r)}`;
    const seen = (seenKeys.get(base) ?? 0) + 1; seenKeys.set(base, seen);
    row.key = seen === 1 ? base : `${base}#${seen}`;
    const toReview = async (kind: string, summary: string, state: SalesRowState = "review") => {
      const dedupeKey = `whatnot:${row.key}`;
      const there = (await tx`select 1 from finance_exceptions where dedupe_key = ${dedupeKey} and status = 'open'`).length > 0;
      row.state = state; row.review = { kind, summary, dedupeKey, alreadyThere: there };
      row.message = there ? `${summary} (Already in Needs review.)` : `${summary} This row goes to Needs review.`;
    };

    if (rowType === "sale") {
      row.priceCents = absOrNull(fileMoneyToCents(get(r, "price")));
      const coupon = fileMoneyToCents(get(r, "discount"));
      const mf = fileMoneyToCents(get(r, "marketplaceFee")), mft = fileMoneyToCents(get(r, "marketplaceFeeTax"));
      const pf = fileMoneyToCents(get(r, "processingFee")), pft = fileMoneyToCents(get(r, "processingFeeTax"));
      if (mf !== null || mft !== null) row.marketplaceFeeCents = Math.abs(mf ?? 0) + Math.abs(mft ?? 0);
      if (pf !== null || pft !== null) row.processingFeeCents = Math.abs(pf ?? 0) + Math.abs(pft ?? 0);
      const fileKeys = [row.key, ...Array.from({ length: row.quantity }, (_, u) => `${row.key}|${u + 1}`)];
      if ((await tx`select 1 from import_keys where kind = 'sales:whatnot' and key in ${tx(fileKeys)} limit 1`).length) { row.state = "duplicate"; row.message = "Already imported. Skipped."; continue; }
      if (!orderId) { await toReview("unreadable_row", "A sale row with no order number.", "problem"); continue; }
      if (row.priceCents === null) { await toReview("unreadable_row", `Order ${orderId}: no sold price on this row.`, "problem"); continue; }
      if (coupon !== null && coupon > 0 && detected.format !== "unknown") { await toReview("unreadable_row", `Order ${orderId}: the coupon is a positive amount (${money(coupon)}). Whatnot documents coupons as negative, so this row can't be read safely.`, "problem"); continue; }
      row.discountCents = Math.abs(coupon ?? 0);
      const costs = () => row.discountCents + (row.marketplaceFeeCents ?? 0) + (row.processingFeeCents ?? 0) + (row.shippingCostCents ?? 0);
      const fits = (gross: number) => row.amountCents !== null && Math.abs(gross - costs() - row.amountCents) <= 2;
      if (row.quantity > 1) {
        // Whatnot doesn't say whether the price on a multi-quantity line is per item or for the whole line: the row's own total decides
        if (fits(row.priceCents * row.quantity) && !fits(row.priceCents)) { row.priceCents *= row.quantity; row.assumption = `Price was per item; ${row.quantity} sold.`; }
        else if (!fits(row.priceCents)) { row.assumption = `${row.quantity} sold on one line. The price was treated as the total for all ${row.quantity}.`; row.needsConfirm = true; }
      }
      if (row.discountCents > row.priceCents) { await toReview("unreadable_row", `Order ${orderId}: the coupon is larger than the price.`, "problem"); continue; }
      const feeText = `fees ${money((row.marketplaceFeeCents ?? 0) + (row.processingFeeCents ?? 0))} (commission ${money(row.marketplaceFeeCents ?? 0)}, processing ${money(row.processingFeeCents ?? 0)}, tax on fees included)`;
      if (hasFees) {
        if (row.amountCents !== null) {
          if (!fits(row.priceCents)) { await toReview("numbers_dont_add_up", `Order ${orderId}: price ${money(row.priceCents)} minus coupon, ${feeText} and shipping ${money(row.shippingCostCents ?? 0)} doesn't come to what Whatnot paid (${money(row.amountCents)}). It can't be read safely.`, "problem"); continue; }
          row.interpretation = `Checked against Whatnot's own total: price ${money(row.priceCents)} − coupon ${money(row.discountCents)} − ${feeText} − shipping ${money(row.shippingCostCents ?? 0)} = ${money(row.amountCents)} paid to you.`;
        } else {
          row.interpretation = `Read as: price ${money(row.priceCents)}, coupon ${money(row.discountCents)}, ${feeText}, shipping you paid ${money(row.shippingCostCents ?? 0)}. This file has no total to check the fee signs against.`;
          row.needsConfirm = true;
        }
      }
      const occ = (seenLines.get(`${orderId}|${norm(row.sku || title || "")}`) ?? 0) + 1; seenLines.set(`${orderId}|${norm(row.sku || title || "")}`, occ);
      const manual = a.manual?.[String(row.index)]?.trim() || null;
      const m = await matchSaleLine(tx, ctx, { orderId, sku: row.sku, title, lot: row.lot, quantity: row.quantity, manual, lineKeys: orderLineKeys(orderId, row.sku, title, row.quantity, occ) });
      row.matchedBy = m.matchedBy; row.items = m.items.map((i) => ({ id: i.id, code: i.item_code, name: i.display_name })); row.unbound = m.unbound; row.saleIds = m.saleIds; row.showId = m.showId; row.message = m.message;
      if (m.state === "unmatched" || m.state === "problem") { await toReview(m.state === "unmatched" ? "unmatched_order" : "sale_problem", `Order ${orderId}${title ? ` (${title})` : ""}: ${m.message}`, m.state); continue; }
      row.state = m.state;
      if (m.state === "duplicate") { row.interpretation = null; row.needsConfirm = false; continue; }
      for (const i of m.items) ctx.taken.add(i.id);
      for (const s of m.saleIds) ctx.claimedSales.add(s);
      if (m.unbound) { const k = `${m.unbound.productId}|${m.unbound.variantId ?? ""}`; ctx.takenUnbound.set(k, (ctx.takenUnbound.get(k) ?? 0) + row.quantity); }
      const fees = hasFees ? (row.marketplaceFeeCents ?? 0) + (row.processingFeeCents ?? 0) : null;
      if (m.state === "update_sale") {
        const filePrice = row.priceCents - row.discountCents, recorded = m.existing.reduce((x, e) => x + e.gross_cents - e.discount_cents, 0);
        if (filePrice !== recorded) row.priceDiffersCents = recorded;
        const old = m.saleIds.length ? (await tx`select coalesce(sum(marketplace_fee_cents + processing_fee_cents),0)::int as f, coalesce(sum(shipping_cost_cents),0)::int as s from sales where id in ${tx(m.saleIds)}`)[0] : { f: 0, s: 0 };
        row.effect = { revenueCents: 0, feesCents: fees === null ? 0 : fees - old.f, shippingCents: row.shippingCostCents === null ? 0 : row.shippingCostCents - old.s };
      } else {
        const est = estimateFees(ch, row.priceCents - row.discountCents + (row.shippingChargedCents ?? 0));
        row.effect = { revenueCents: row.priceCents - row.discountCents + (row.shippingChargedCents ?? 0), feesCents: fees ?? est.marketplace + est.processing, shippingCents: row.shippingCostCents ?? 0 };
        if (!hasFees) row.message += " This file has no fee columns, so fees will be estimates.";
      }
      (fileSales.get(orderId) ?? fileSales.set(orderId, []).get(orderId)!).push(row);
      continue;
    }

    // ---- everything that isn't a sale: amounts are transaction_amount, signed from her side ----
    if (rowType === "unknown") { await toReview("unknown_row_type", `A "${rawType ?? "blank"}" line${orderId ? ` for order ${orderId}` : ""}${row.amountCents !== null ? ` of ${row.amountCents < 0 ? "−" : ""}${money(row.amountCents)}` : ""}. Whatnot's documentation doesn't list this type, so nothing was assumed.`); continue; }
    if (rowType === "appealed_refund" || rowType === "appealed_refund_shipping") {
      await toReview("appealed_refund", `An appealed refund${orderId ? ` on order ${orderId}` : ""}${row.amountCents !== null ? ` of ${row.amountCents < 0 ? "−" : ""}${money(row.amountCents)}` : ""}. Whatnot doesn't document what an appeal does to your money, so check it in Whatnot and record it from Needs review.`);
      continue;
    }
    if (row.amountCents === null) { await toReview("unreadable_row", `A ${ROW_TYPE_LABEL[rowType].toLowerCase()} line${orderId ? ` for order ${orderId}` : ""} with no amount.`, "problem"); continue; }
    const doneKind = rowType === "refund" ? "whatnot:refund" : "whatnot:adjustment";
    if ((await tx`select 1 from import_keys where kind = ${doneKind} and key = ${row.key}`).length) { row.state = "duplicate"; row.message = "Already imported. Skipped."; continue; }
    const amt = row.amountCents;

    if (rowType === "refund") {
      if (amt >= 0) { await toReview("unreadable_row", `A refund${orderId ? ` on order ${orderId}` : ""} with a positive amount (${money(amt)}). Whatnot documents refunds as negative, so it wasn't assumed.`, "problem"); continue; }
      if (!orderId) { await toReview("unmatched_refund", `A refund of ${money(amt)} with no order number.`); continue; }
      const inFile = (fileSales.get(orderId) ?? []).filter((s) => s.state === "new_sale" || s.state === "update_sale");
      const inDb = await tx<{ id: string; paid: number; refunded: number }[]>`
        select s.id, (s.gross_cents - s.discount_cents + s.shipping_charged_cents)::int as paid, coalesce((select sum(amount_cents) from refunds f where f.sale_id = s.id),0)::int as refunded
        from sales s left join orders o on o.id = s.order_id
        where s.channel_id = ${ch.id} and s.status in ('completed','partially_refunded','refunded') and (s.external_ref = ${orderId} or o.external_order_id = ${orderId})`;
      const units = inFile.reduce((x, s) => x + (s.state === "new_sale" ? s.quantity : 0), 0) + inDb.length;
      if (units === 0) { await toReview("unmatched_refund", `A refund of ${money(amt)} on order ${orderId}, but that order's sale isn't recorded here. Import the sale first, or match it from Needs review.`); continue; }
      if (units > 1) { await toReview("ambiguous_refund", `A refund of ${money(amt)} on order ${orderId}, which has ${units} items. The report doesn't say which item was refunded. Choose the sale in Needs review.`); continue; }
      const room = inDb.length ? inDb[0].paid - inDb[0].refunded : (inFile[0].priceCents ?? 0) - inFile[0].discountCents;
      if (-amt > room) { await toReview("refund_too_large", `A refund of ${money(amt)} on order ${orderId} is more than is left to refund (${money(room)}).`); continue; }
      row.state = "refund"; row.matchedBy = "order"; row.saleIds = inDb.map((s) => s.id);
      row.refund = { amountCents: -amt };
      row.interpretation = `Whatnot took back ${money(amt)}. Recorded as a refund of ${money(amt)} to the buyer, with no fees given back and the item not marked as returned (the report doesn't say either).`;
      row.needsConfirm = true;
      row.effect = { revenueCents: amt, feesCents: 0, shippingCents: 0 };
      row.message = `Refund on order ${orderId}${inDb.length ? "" : " (its sale is in this file)"}.`;
      continue;
    }
    if (rowType === "tip") {
      if (amt <= 0) { await toReview("unreadable_row", `A tip of ${amt < 0 ? "−" : ""}${money(amt)}. A tip should be money to you.`, "problem"); continue; }
      row.state = "adjustment"; row.adjustment = { kind: "tip", amountCents: amt }; row.effect = { revenueCents: amt, feesCents: 0, shippingCents: 0 };
      row.interpretation = `A tip of ${money(amt)}${row.buyer ? ` from ${row.buyer}` : ""}. Adds to revenue.`; row.message = "Tip.";
      continue;
    }
    if (rowType === "carrier_adjustment" || rowType === "carrier_adjustment_refund") {
      if (rowType === "carrier_adjustment_refund" && amt < 0) { await toReview("unreadable_row", `A carrier adjustment refund that takes money (${money(amt)}). That contradicts its name, so it wasn't assumed.`, "problem"); continue; }
      row.state = "adjustment"; row.adjustment = { kind: "carrier_adjustment", amountCents: amt }; row.effect = { revenueCents: 0, feesCents: 0, shippingCents: -amt };
      row.interpretation = amt < 0 ? `The carrier charged ${money(amt)} more after the package was weighed. Adds to what shipping cost you.` : `The carrier gave back ${money(amt)}. Lowers what shipping cost you.`;
      row.message = "Carrier adjustment.";
      continue;
    }
    // shipping_charge and refund_shipping
    const orderSales = orderId ? (fileSales.get(orderId) ?? []) : [];
    const onSaleRow = orderSales.reduce((x, s) => x + (s.shippingCostCents ?? 0), 0);
    const recordedShip = orderId && !orderSales.length ? (await tx`select coalesce(sum(s.shipping_cost_cents),0)::int as n from sales s left join orders o on o.id = s.order_id where s.channel_id = ${ch.id} and s.status <> 'canceled' and (s.external_ref = ${orderId} or o.external_order_id = ${orderId})`)[0].n as number : 0;
    if (rowType === "shipping_charge" && amt < 0 && (onSaleRow === -amt || (!orderSales.length && recordedShip === -amt))) {
      row.state = "already_counted";
      row.interpretation = `A shipping label of ${money(amt)}. The sale row of order ${orderId} already carries the same shipping (${money(amt)}), so it is not added a second time.`;
      row.needsConfirm = true; row.message = "Same as the shipping on the sale row.";
      continue;
    }
    if (rowType === "shipping_charge" && (onSaleRow > 0 || recordedShip > 0)) {
      await toReview("shipping_mismatch", `A shipping charge of ${amt < 0 ? "−" : ""}${money(amt)} on order ${orderId}, but the sale already shows ${money(onSaleRow || recordedShip)} of shipping. It isn't clear whether this is extra or the same label.`);
      continue;
    }
    row.state = "adjustment"; row.adjustment = { kind: "shipping_adjustment", amountCents: amt }; row.effect = { revenueCents: 0, feesCents: 0, shippingCents: -amt };
    row.interpretation = rowType === "shipping_charge"
      ? `A shipping charge of ${amt < 0 ? "−" : ""}${money(amt)}${orderId ? ` for order ${orderId}` : ""}, recorded as shipping you paid${amt > 0 ? " (a credit, because it is positive)" : ""}.`
      : `Shipping costs on a refund (${amt < 0 ? "−" : ""}${money(amt)}), recorded as a shipping adjustment. Whatnot doesn't describe this row type further.`;
    row.needsConfirm = true; row.message = rowType === "shipping_charge" ? "Shipping charge." : "Shipping on a refund.";
  }

  for (const r of out) counts[r.state]++;
  const byType = new Map<RowType, { rows: number; amountCents: number }>();
  for (const r of out) { const b = byType.get(r.rowType) ?? { rows: 0, amountCents: 0 }; b.rows++; b.amountCents += r.amountCents ?? 0; byType.set(r.rowType, b); }
  const acting = out.filter((r) => ["new_sale", "update_sale", "refund", "adjustment"].includes(r.state));
  const net = acting.reduce((x, r) => ({ revenueCents: x.revenueCents + r.effect.revenueCents, feesCents: x.feesCents + r.effect.feesCents, shippingCents: x.shippingCents + r.effect.shippingCents }), zero());
  return {
    headers, mapping, format: detected.format, missing, rows: out, counts,
    byType: [...byType.entries()].map(([type, v]) => ({ type, label: ROW_TYPE_LABEL[type], ...v })),
    net, needsConfirm: out.filter((r) => r.needsConfirm && ["new_sale", "update_sale", "refund", "adjustment", "already_counted"].includes(r.state)).length,
    priceDifferences: out.filter((r) => r.priceDiffersCents !== null).length, hasFees,
  };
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


type Snap = Record<string, unknown>;
async function saleSnap(tx: Tx, id: string): Promise<Snap> {
  return (await tx`select marketplace_fee_cents::int, processing_fee_cents::int, fees_estimated, shipping_cost_cents::int, shipping_charged_cents::int, external_ref, order_id, gross_cents::int, discount_cents::int, status from sales where id = ${id}`)[0] as Snap;
}
async function orderSnap(tx: Tx, ids: (string | null)[]): Promise<Snap[]> {
  const list = ids.filter((x): x is string => !!x);
  return list.length ? (await tx`select id, status, external_order_id, buyer, packing_notes from orders where id in ${tx([...new Set(list)])} order by id`) as unknown as Snap[] : [];
}
async function showItemSnap(tx: Tx, itemId: string | null, showId: string | null): Promise<Snap | null> {
  if (!itemId || !showId) return null;
  return ((await tx`select id, result, sold_price_cents::int, external_order_ref, buyer, recorded_at from show_items where show_id = ${showId} and item_id = ${itemId}`)[0] as Snap) ?? null;
}
async function logRow(tx: Tx, batchId: string, r: { index: number; source?: "file" | "api"; type: string; key: string; action: string; entity?: string | null; entityId?: string | null; before?: unknown; after?: unknown; summary?: string | null; keys?: { kind: string; key: string }[] }) {
  await tx`insert into whatnot_import_rows (batch_id, row_index, source, row_type, row_key, action, entity, entity_id, before, after, summary)
           values (${batchId}, ${r.index}, ${r.source ?? "file"}, ${r.type}, ${r.key}, ${r.action}, ${r.entity ?? null}, ${r.entityId ?? null},
                   ${r.before === undefined ? null : tx.json(r.before as never)}, ${tx.json({ ...((r.after ?? {}) as object), keys: r.keys ?? [] } as never)}, ${r.summary ?? null})`;
}

export type SalesImportResult = {
  batchId: string; total: number; created: number; updated: number; duplicates: number; unmatched: number; refunds: number; adjustments: number; alreadyCounted: number;
  reviewed: number; failed: number; pricesUsed: number;
  errors: { row: number; message: string }[];
  priceDifferences: { row: number; itemCode: string; recordedCents: number; fileCents: number; used: boolean }[];
  unmatchedRows: { row: number; orderId: string | null; title: string | null; sku: string | null; message: string }[];
  net: MoneyEffect;
};

/**
 * Raise a review item for a row, remember that this import raised it (so a rollback can set it aside), and return its id.
 * A row already in Needs review is not raised twice.
 */
const ROLLED_BACK_NOTE = "The import that raised this was rolled back.";
const mappingFor = new Map<string, SalesMapping>();
async function reviewRow(tx: Tx, batchId: string, r: SalesRow, source: "whatnot_report" | "whatnot_api" = "whatnot_report"): Promise<string> {
  const rv = r.review!;
  const prior = (await tx`select id, status, resolution from finance_exceptions where dedupe_key = ${rv.dedupeKey}`)[0];
  // set aside only because its import was rolled back: the row is back, so the review item is too
  if (prior && prior.status === "dismissed" && prior.resolution === ROLLED_BACK_NOTE) await tx`update finance_exceptions set status = 'open', resolution = null, resolved_by = null, resolved_at = null where id = ${prior.id}`;
  const existed = prior && !(prior.status === "dismissed" && prior.resolution === ROLLED_BACK_NOTE) ? (prior.id as string) : undefined;
  const id = await core.raiseException(tx, { source, kind: rv.kind, summary: rv.summary, raw: { row: r.index, type: r.rawType, values: r.raw, key: r.key, mapping: mappingFor.get(batchId) ?? null }, amountCents: r.amountCents ?? r.priceCents, externalRef: r.orderId, dedupeKey: rv.dedupeKey });
  if (!existed) await logRow(tx, batchId, { index: r.index, type: r.rawType ?? r.rowType, key: r.key, action: "exception", entity: "finance_exceptions", entityId: id, summary: rv.summary });
  return id;
}

/**
 * Commit a report. Every sale goes through core.recordSale, refunds through core.recordRefund, tips and shipping through
 * core.recordAdjustment, everything else to core.raiseException. Re-importing the same file changes nothing.
 * Rows whose reading the documentation doesn't settle need `confirmed`.
 */
export async function commitSalesImport(tx: Tx, a: SalesCommitInput): Promise<SalesImportResult> {
  const preview = await previewSalesImport(tx, a);
  if (preview.missing.length) throw new UserError(`Match these columns first: ${preview.missing.map((m) => SALES_FIELDS.find((f) => f.key === m)!.label).join(", ")}.`);
  if (preview.needsConfirm > 0 && !a.confirmed) throw new UserError(`${preview.needsConfirm} ${preview.needsConfirm === 1 ? "row needs" : "rows need"} your OK on how ${preview.needsConfirm === 1 ? "it was" : "they were"} read. Check the notes on those rows, then tick "These look right" and import again.`);
  const ch = await whatnotChannel(tx);
  const batchId = await startImport(tx, { kind: "whatnot_sales", filename: a.filename ?? null, mapping: { mapping: preview.mapping, showId: a.showId ?? null, format: preview.format }, userId: a.userId ?? null });
  const res: SalesImportResult = { batchId, total: preview.rows.length, created: 0, updated: 0, duplicates: 0, unmatched: 0, refunds: 0, adjustments: 0, alreadyCounted: 0, reviewed: 0, failed: 0, pricesUsed: 0,
    errors: [], priceDifferences: [], unmatchedRows: [], net: zero() };
  mappingFor.set(batchId, preview.mapping);
  const explicitFees = preview.hasFees;
  const usePrice = (r: SalesRow) => a.useFilePrices === "all" || (Array.isArray(a.useFilePrices) && a.useFilePrices.includes(r.index));
  const madeFor = new Map<number, string[]>(); // row index -> sales made by it, for refunds on the same order in this file
  const add = (e: MoneyEffect) => { res.net.revenueCents += e.revenueCents; res.net.feesCents += e.feesCents; res.net.shippingCents += e.shippingCents; };
  const occ = new Map<string, number>();

  // sales first, so a refund or a shipping line further down the file finds its sale
  const order = [...preview.rows.filter((r) => r.rowType === "sale"), ...preview.rows.filter((r) => r.rowType !== "sale")];
  for (const row of order) {
    if (row.rowType === "sale" && row.orderId) { const k = `${row.orderId}|${norm(row.sku || row.title || "")}`; occ.set(k, (occ.get(k) ?? 0) + 1); }
    if (row.state === "duplicate") { res.duplicates++; continue; }
    if (row.review) {
      await tx.savepoint((sp) => reviewRow(sp, batchId, row));
      if (row.state === "unmatched") { res.unmatched++; res.unmatchedRows.push({ row: row.index, orderId: row.orderId, title: row.title, sku: row.sku, message: row.message }); }
      else res.reviewed++;
      continue;
    }
    try {
      await tx.savepoint(async (sp) => {
        if (row.rowType === "sale") {
          const q = row.unbound ? row.quantity : row.state === "update_sale" ? row.saleIds.length : row.items.length;
          const split = (cents: number | null) => (cents === null ? Array.from({ length: q }, () => null) : allocate(cents, Array.from({ length: q }, () => 1)));
          const price = split(row.priceCents), disc = split(row.discountCents), shipC = split(row.shippingChargedCents), mf = split(row.marketplaceFeeCents), pf = split(row.processingFeeCents), shipS = split(row.shippingCostCents);
          const lineKeys = orderLineKeys(row.orderId!, row.sku, row.title, q, occ.get(`${row.orderId}|${norm(row.sku || row.title || "")}`) ?? 1);
          const made: string[] = [];
          for (let u = 0; u < q; u++) {
            const key = q === 1 ? row.key : `${row.key}|${u + 1}`;
            const keys = [{ kind: "sales:whatnot", key }, { kind: LINE_KIND, key: lineKeys[u] }];
            const status = await importOnce(sp, "sales:whatnot", key, batchId, async () => {
              if (row.state === "update_sale") {
                const sid = row.saleIds[u];
                const before = { sale: await saleSnap(sp, sid), orders: [] as Snap[], show: null as Snap | null };
                const s0 = (await sp`select item_id, show_id from sales where id = ${sid}`)[0];
                const existingOrder = (await sp`select id from orders where channel_id = ${ch.id} and external_order_id = ${row.orderId}`)[0]?.id ?? null;
                before.orders = await orderSnap(sp, [before.sale.order_id as string | null, existingOrder]);
                before.show = await showItemSnap(sp, s0.item_id, s0.show_id);
                await applyActualsToSale(sp, sid, { marketplaceFeeCents: explicitFees ? mf[u] ?? 0 : null, processingFeeCents: explicitFees ? pf[u] ?? 0 : null, shippingCostCents: shipS[u], shippingChargedCents: shipC[u], externalOrderId: row.orderId, buyer: row.buyer });
                const after = { sale: await saleSnap(sp, sid), orders: await orderSnap(sp, [before.sale.order_id as string | null, existingOrder]), show: await showItemSnap(sp, s0.item_id, s0.show_id) };
                await logRow(sp, batchId, { index: row.index, type: row.rawType ?? "ORDER_EARNINGS", key, action: "sale_updated", entity: "sales", entityId: sid, before, after, keys, summary: `Filled in Whatnot's numbers for order ${row.orderId}.` });
                await sp`insert into import_keys (kind, key, batch_id, entity, entity_id) values (${LINE_KIND}, ${lineKeys[u]}, ${batchId}, 'sale', ${sid}) on conflict do nothing`;
                made.push(sid);
                return { entity: "sale", id: sid };
              }
              const itemId = row.unbound ? null : row.items[u].id;
              const showBefore = await showItemSnap(sp, itemId, row.showId);
              const m = await core.recordSale(sp, {
                ...(row.unbound ? { productId: row.unbound.productId, variantId: row.unbound.variantId } : { itemId }),
                channelId: ch.id, showId: row.showId, soldAt: row.soldAt, grossCents: price[u]!, discountCents: disc[u] ?? 0, shippingChargedCents: shipC[u] ?? 0,
                marketplaceFeeCents: explicitFees ? mf[u] ?? 0 : undefined, processingFeeCents: explicitFees ? pf[u] ?? 0 : undefined, shippingCostCents: shipS[u] ?? 0,
                externalRef: row.orderId, order: { externalOrderId: row.orderId, buyer: row.buyer }, userId: a.userId ?? null,
              });
              if (row.showId && itemId) await sp`update show_items set result = 'sold', sold_price_cents = ${price[u]! - (disc[u] ?? 0)}, external_order_ref = ${row.orderId}, buyer = coalesce(${row.buyer}, buyer), recorded_at = coalesce(recorded_at, now())
                                                where show_id = ${row.showId} and item_id = ${itemId}`;
              await logRow(sp, batchId, { index: row.index, type: row.rawType ?? "ORDER_EARNINGS", key, action: "sale_created", entity: "sales", entityId: m.saleId, before: { show: showBefore, showId: row.showId, itemId }, keys,
                summary: `${row.unbound ? `Sale of one ${row.unbound.label} (unit chosen at picking)` : `Sale of ${row.items[u].code}`}, order ${row.orderId}.` });
              await sp`insert into import_keys (kind, key, batch_id, entity, entity_id) values (${LINE_KIND}, ${lineKeys[u]}, ${batchId}, 'sale', ${m.saleId}) on conflict do nothing`;
              made.push(m.saleId);
              return { entity: "sale", id: m.saleId };
            });
            if (status === "duplicate") throw new UserError("Already imported.");
          }
          madeFor.set(row.index, made);
          // a review item raised for this row by an earlier import is now settled
          await sp`update finance_exceptions set status = 'resolved', resolution = 'Matched on a later import of the report.', resolved_at = now(), sale_id = ${made[0] ?? null} where dedupe_key = ${`whatnot:${row.key}`} and status = 'open'`;
          if (row.state === "update_sale" && row.priceDiffersCents !== null) {
            const filePrice = row.priceCents! - row.discountCents;
            const used = usePrice(row);
            if (used) {
              const parts = allocate(row.priceCents!, made.map(() => 1)), dparts = allocate(row.discountCents, made.map(() => 1));
              for (let u = 0; u < made.length; u++) {
                const before = await saleSnap(sp, made[u]);
                await core.updateSale(sp, made[u], { grossCents: parts[u], discountCents: dparts[u] }, { reason: `Used Whatnot's number from the report${a.filename ? ` ${a.filename}` : ""} (row ${row.index}).`, userId: a.userId ?? null });
                await logRow(sp, batchId, { index: row.index, type: "PRICE", key: `${row.key}|price|${u + 1}`, action: "price_used", entity: "sales", entityId: made[u], before, after: await saleSnap(sp, made[u]) });
              }
              res.pricesUsed++;
              add({ revenueCents: filePrice - row.priceDiffersCents, feesCents: 0, shippingCents: 0 });
            } else {
              const ex = await core.raiseException(sp, { source: "whatnot_report", kind: "price_difference", amountCents: filePrice - row.priceDiffersCents, externalRef: row.orderId, dedupeKey: `whatnot:price:${row.key}`,
                summary: `Order ${row.orderId}: recorded at ${money(row.priceDiffersCents)}, Whatnot's report says ${money(filePrice)}. The recorded price was kept.`,
                raw: { row: row.index, sale_ids: made, recorded_cents: row.priceDiffersCents, file_price_cents: row.priceCents, file_discount_cents: row.discountCents, values: row.raw } });
              await sp`update finance_exceptions set sale_id = ${made[0]} where id = ${ex}`;
              await logRow(sp, batchId, { index: row.index, type: "PRICE", key: `${row.key}|price`, action: "exception", entity: "finance_exceptions", entityId: ex });
            }
            res.priceDifferences.push({ row: row.index, itemCode: row.items[0]?.code ?? row.unbound?.label ?? "", recordedCents: row.priceDiffersCents, fileCents: filePrice, used });
          }
          if (row.state === "update_sale") res.updated++; else res.created += q;
          add(row.effect);
          return;
        }
        if (row.state === "already_counted") {
          await importOnce(sp, "whatnot:adjustment", row.key, batchId, async () => { await logRow(sp, batchId, { index: row.index, type: row.rawType ?? row.rowType, key: row.key, action: "already_counted", summary: row.interpretation, keys: [{ kind: "whatnot:adjustment", key: row.key }] }); });
          res.alreadyCounted++;
          return;
        }
        if (row.state === "refund") {
          let saleId: string | null = row.saleIds[0] ?? null;
          if (!saleId) { const sameOrder = preview.rows.find((s) => s.rowType === "sale" && s.orderId === row.orderId && madeFor.has(s.index)); saleId = sameOrder ? madeFor.get(sameOrder.index)![0] : null; }
          if (!saleId) throw new UserError("Its sale wasn't recorded, so the refund went to Needs review.");
          const status = await importOnce(sp, "whatnot:refund", row.key, batchId, async () => {
            const f = await core.recordRefund(sp, { saleId: saleId!, amountCents: row.refund!.amountCents, refundedAt: completedAt(row) ?? undefined, externalRef: row.key, reason: `Whatnot report: ${row.rawType ?? "refund"}`, userId: a.userId ?? null });
            await logRow(sp, batchId, { index: row.index, type: row.rawType ?? "ORDER_REFUND", key: row.key, action: "refund", entity: "refunds", entityId: f.refundId, keys: [{ kind: "whatnot:refund", key: row.key }], summary: `Refund of ${money(row.refund!.amountCents)} on order ${row.orderId}.` });
            return { entity: "refund", id: f.refundId };
          });
          if (status === "duplicate") throw new UserError("Already imported.");
          res.refunds++; add(row.effect);
          return;
        }
        if (row.state === "adjustment") {
          const status = await importOnce(sp, "whatnot:adjustment", row.key, batchId, async () => {
            const adj = await core.recordAdjustment(sp, { kind: row.adjustment!.kind, amountCents: row.adjustment!.amountCents, channelId: ch.id, orderRef: row.orderId, externalRef: `whatnot:${row.key}`,
              happenedAt: completedAt(row) ?? undefined, note: `Whatnot report: ${row.rawType ?? row.rowType}${row.raw[preview.mapping.message ?? ""] ? ` (${row.raw[preview.mapping.message!]})` : ""}`, userId: a.userId ?? null });
            if (!adj.duplicate) await logRow(sp, batchId, { index: row.index, type: row.rawType ?? row.rowType, key: row.key, action: "adjustment", entity: "sale_adjustments", entityId: adj.id, keys: [{ kind: "whatnot:adjustment", key: row.key }], summary: row.interpretation });
            return { entity: "sale_adjustment", id: adj.id };
          });
          if (status === "duplicate") throw new UserError("Already imported.");
          res.adjustments++; add(row.effect);
          return;
        }
        throw new UserError(row.message || "This row couldn't be imported.");
      });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      if (/^Already imported/.test(e.message)) { res.duplicates++; continue; }
      // a row that failed on the way in goes to Needs review with the reason, never dropped
      row.review = { kind: "import_failed", summary: `Row ${row.index}${row.orderId ? ` (order ${row.orderId})` : ""} couldn't be recorded: ${e.message}`, dedupeKey: `whatnot:${row.key}`, alreadyThere: false };
      await tx.savepoint((sp) => reviewRow(sp, batchId, row));
      res.failed++; res.errors.push({ row: row.index, message: e.message });
    }
  }
  await finishImport(tx, batchId, { total: res.total, imported: res.created + res.updated + res.refunds + res.adjustments, duplicates: res.duplicates, failed: res.failed + res.unmatched + res.reviewed,
    errors: [...res.errors, ...res.unmatchedRows.map((u) => ({ row: u.row, message: u.message }))] });
  mappingFor.delete(batchId);
  return res;
}
/** When the money moved: Whatnot's transaction_completed_at_utc (or the Weekly Orders report's spelling), else the order date. */
function completedAt(row: SalesRow): string | null {
  const h = Object.keys(row.raw).find((k) => ["transaction completed at utc", "transaction_completed_at_utc"].includes(k.toLowerCase().replace(/_/g, " ").trim()) || norm(k) === "transaction completed at utc");
  return (h ? parseWhen(row.raw[h] || null, "utc") : null) ?? row.soldAt;
}

// ---------- rolling back a whole import ----------

export type RollbackLine = { id: string; row: number; action: string; summary: string | null; ok: boolean; reason: string | null };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function rollbackCheck(tx: Tx, r: { action: string; entity_id: string | null; before: Snap | null; after: Snap | null }, batchId: string): Promise<string | null> {
  if (r.action === "sale_created") {
    const s = (await tx`select s.status, o.status as order_status, o.shipped_at, (select count(*)::int from refunds f where f.sale_id = s.id and f.id not in (select entity_id from whatnot_import_rows w where w.batch_id = ${batchId} and w.action = 'refund' and w.status = 'applied' and w.entity_id is not null)) as refunds from sales s left join orders o on o.id = s.order_id where s.id = ${r.entity_id}`)[0];
    if (!s) return "The sale is no longer there.";
    if (s.status === "canceled") return null;
    if (s.refunds) return "This sale has a refund on it now. Undo the refund first.";
    if (s.order_status && (s.shipped_at || ["shipped", "delivered"].includes(s.order_status))) return `Its order is already ${String(s.order_status).replace(/_/g, " ")}. Record a refund or return instead.`;
    return null;
  }
  if (r.action === "sale_updated" || r.action === "price_used") {
    const now = await saleSnap(tx, r.entity_id!);
    const want = (r.after as { sale?: Snap } | null)?.sale ?? r.after;
    const strip = (x: Snap | undefined | null) => { if (!x) return x; const { keys: _k, ...rest } = x as Snap & { keys?: unknown }; void _k; return rest; };
    if (!same(strip(now), strip(want as Snap))) return "The sale was changed after the import (a fix, a refund or another import), so its old numbers can't be put back safely.";
    return null;
  }
  return null;
}

/** What a rollback of this import would do, row by row. Changes nothing. */
export async function previewRollback(tx: Tx, batchId: string): Promise<{ batch: { id: string; filename: string | null; status: string; created_at: Date }; lines: RollbackLine[] }> {
  const batch = (await tx<{ id: string; filename: string | null; status: string; created_at: Date }[]>`select id, filename, status, created_at from import_batches where id = ${batchId} and kind in ('whatnot_sales','whatnot_api')`)[0];
  if (!batch) throw new UserError("That import wasn't found.");
  const rows = await tx<{ id: string; row_index: number; action: string; entity_id: string | null; before: Snap | null; after: Snap | null; summary: string | null; status: string }[]>`
    select id, row_index, action, entity_id, before, after, summary, status from whatnot_import_rows where batch_id = ${batchId} order by seq desc`;
  const lines: RollbackLine[] = [];
  for (const r of rows) {
    if (r.status === "rolled_back") continue;
    let reason: string | null = null;
    if (r.action === "refund") {
      const f = (await tx`select f.id, f.restocked, i.status as item_status from refunds f join sales s on s.id = f.sale_id left join items i on i.id = s.item_id where f.id = ${r.entity_id}`)[0];
      if (f && f.restocked && ["sold", "shipped"].includes(f.item_status)) reason = "The item from this refund has been sold again.";
    } else reason = await rollbackCheck(tx, r, batchId);
    lines.push({ id: r.id, row: r.row_index, action: r.action, summary: r.summary, ok: reason === null, reason });
  }
  return { batch, lines };
}

/**
 * Undo a whole Whatnot import. Sales it created are undone with core.cancelSale (item, order and listings put back),
 * sales it filled in get their old numbers back, prices it changed go back through core.updateSale, refunds through
 * core.reverseRefund, adjustments are removed, and review items it raised are set aside. A row that is no longer safe
 * to undo is left alone and kept with the reason. The import's keys are released so the file can be imported again.
 */
export async function rollbackImport(tx: Tx, batchId: string, o: { reason?: string | null; userId?: string | null } = {}): Promise<{ undone: number; blocked: RollbackLine[] }> {
  const reason = (o.reason ?? "").trim() || "The Whatnot import was rolled back.";
  const { lines } = await previewRollback(tx, batchId);
  const blocked: RollbackLine[] = [];
  let undone = 0;
  for (const l of lines) {
    const r = (await tx<{ action: string; entity_id: string | null; before: Snap | null; after: (Snap & { keys?: { kind: string; key: string }[] }) | null }[]>`select action, entity_id, before, after from whatnot_import_rows where id = ${l.id}`)[0];
    try {
      await tx.savepoint(async (sp) => {
        const recheck = l.action === "refund" ? (l.ok ? null : l.reason) : await rollbackCheck(sp, r, batchId);
        if (recheck) throw new UserError(recheck);
        if (r.action === "sale_created") {
          if ((await sp`select status from sales where id = ${r.entity_id}`)[0]?.status !== "canceled") await core.cancelSale(sp, r.entity_id!, { reason, userId: o.userId ?? null });
          const b = r.before as { show: Snap | null } | null;
          if (b?.show) await sp`update show_items set result = ${b.show.result as string}, sold_price_cents = ${b.show.sold_price_cents as number | null}, external_order_ref = ${b.show.external_order_ref as string | null}, buyer = ${b.show.buyer as string | null}, recorded_at = ${b.show.recorded_at ? new Date(b.show.recorded_at as string) : null} where id = ${b.show.id as string}`;
        } else if (r.action === "sale_updated") {
          const b = r.before as { sale: Snap; orders: Snap[]; show: Snap | null };
          for (const ord of b.orders) await sp`update orders set status = ${ord.status as string}, external_order_id = ${ord.external_order_id as string | null}, buyer = ${ord.buyer as string | null}, packing_notes = ${ord.packing_notes as string | null} where id = ${ord.id as string}`;
          await sp`update sales set marketplace_fee_cents = ${b.sale.marketplace_fee_cents as number}, processing_fee_cents = ${b.sale.processing_fee_cents as number}, fees_estimated = ${b.sale.fees_estimated as boolean},
                     shipping_cost_cents = ${b.sale.shipping_cost_cents as number}, shipping_charged_cents = ${b.sale.shipping_charged_cents as number}, external_ref = ${b.sale.external_ref as string | null}, order_id = ${b.sale.order_id as string | null}
                   where id = ${r.entity_id}`;
          if (b.show) await sp`update show_items set external_order_ref = ${b.show.external_order_ref as string | null}, buyer = ${b.show.buyer as string | null} where id = ${b.show.id as string}`;
        } else if (r.action === "price_used") {
          const b = r.before as Snap;
          await core.updateSale(sp, r.entity_id!, { grossCents: b.gross_cents as number, discountCents: b.discount_cents as number }, { reason, userId: o.userId ?? null });
        } else if (r.action === "refund") {
          if ((await sp`select 1 from refunds where id = ${r.entity_id}`).length) await core.reverseRefund(sp, r.entity_id!, { reason, userId: o.userId ?? null });
        } else if (r.action === "adjustment") {
          if ((await sp`select 1 from sale_adjustments where id = ${r.entity_id}`).length) await core.deleteAdjustment(sp, r.entity_id!, { reason, userId: o.userId ?? null });
        } else if (r.action === "exception") {
          await sp`update finance_exceptions set status = 'dismissed', resolution = ${ROLLED_BACK_NOTE}, resolved_by = ${o.userId ?? null}, resolved_at = now() where id = ${r.entity_id} and status = 'open'`;
        } else if (r.action === "shipment") {
          const b = r.before as Snap;
          await sp`update orders set tracking = ${b.tracking as string | null}, carrier = ${b.carrier as string | null} where id = ${r.entity_id}`;
        }
        for (const k of r.after?.keys ?? []) await sp`delete from import_keys where kind = ${k.kind} and key = ${k.key} and batch_id = ${batchId}`;
        await sp`update whatnot_import_rows set status = 'rolled_back', status_reason = ${reason} where id = ${l.id}`;
      });
      undone++;
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      await tx`update whatnot_import_rows set status = 'blocked', status_reason = ${e.message} where id = ${l.id}`;
      blocked.push({ ...l, ok: false, reason: e.message });
    }
  }
  if (!blocked.length) await tx`update import_batches set status = 'rolled_back' where id = ${batchId}`;
  return { undone, blocked };
}

/** Recent Whatnot imports, newest first, with what each did. Money access only. */
export async function listImports(tx: Tx, limit = 20) {
  return tx<{ id: string; kind: string; filename: string | null; status: string; created_at: Date; rows_total: number; rows_imported: number; rows_failed: number; acted: number; blocked: number }[]>`
    select b.id, b.kind, b.filename, b.status, b.created_at, b.rows_total, b.rows_imported, b.rows_failed,
           (select count(*)::int from whatnot_import_rows r where r.batch_id = b.id and r.status = 'applied') as acted,
           (select count(*)::int from whatnot_import_rows r where r.batch_id = b.id and r.status = 'blocked') as blocked
    from import_batches b where b.kind in ('whatnot_sales','whatnot_api') order by b.created_at desc limit ${limit}`;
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

// ---------- Needs review: Whatnot exceptions and the discrepancies this app finds ----------

export type ReviewAction = "match_item" | "match_sale" | "adjustment" | "use_price" | "expected";
export type ReviewItem = {
  key: string; source: "exception" | "listing" | "show"; kind: string; title: string; detail: string;
  amountCents: number | null; exceptionId: string | null; saleId: string | null; itemCode: string | null; listingId: string | null; orderRef: string | null;
  createdAt: Date | null; actions: ReviewAction[]; link: { href: string; label: string } | null;
};
const EXC_ACTIONS: Record<string, ReviewAction[]> = {
  unmatched_order: ["match_item", "expected"], sale_problem: ["match_item", "expected"],
  unmatched_refund: ["match_sale", "expected"], ambiguous_refund: ["match_sale", "expected"], refund_too_large: ["match_sale", "adjustment", "expected"],
  appealed_refund: ["match_sale", "adjustment", "expected"], unknown_row_type: ["adjustment", "match_sale", "expected"], shipping_mismatch: ["adjustment", "expected"],
  numbers_dont_add_up: ["match_item", "adjustment", "expected"], unreadable_row: ["adjustment", "expected"], import_failed: ["match_item", "adjustment", "expected"],
  price_difference: ["use_price", "expected"], cancelled_on_whatnot: ["expected"], shipping_cost_differs: ["adjustment", "expected"],
  unit_mismatch: ["expected"], oversold: ["expected"],
};
const EXC_TITLE: Record<string, string> = {
  unmatched_order: "A Whatnot order with no match here", sale_problem: "A Whatnot sale that couldn't be recorded", unmatched_refund: "A refund with no sale here",
  ambiguous_refund: "Which item was refunded?", refund_too_large: "A refund larger than the sale", appealed_refund: "An appealed refund", unknown_row_type: "A row type Whatnot doesn't document",
  shipping_mismatch: "Shipping that doesn't line up", numbers_dont_add_up: "A sale whose numbers don't add up", unreadable_row: "A row that couldn't be read", import_failed: "A row that failed to import",
  price_difference: "Whatnot's price differs from yours", cancelled_on_whatnot: "Canceled on Whatnot", shipping_cost_differs: "Shipping cost differs from Whatnot's",
  unit_mismatch: "A different item was sent", oversold: "Sold more than were on hand",
};

/** Everything about Whatnot that needs a person. Money items only when fin. */
export async function needsReview(tx: Tx, o: { fin: boolean }): Promise<ReviewItem[]> {
  const out: ReviewItem[] = [];
  const marks = new Set((await tx`select key from whatnot_review_marks`).map((m) => m.key as string));
  const ch = (await tx`select id from channels where key = 'whatnot'`)[0]?.id as string | undefined;
  if (o.fin) {
    const ex = await tx<{ id: string; kind: string; summary: string; amount_cents: number | null; external_ref: string | null; sale_id: string | null; created_at: Date }[]>`
      select e.id, e.kind, e.summary, e.amount_cents::int, e.external_ref, e.sale_id, e.created_at from finance_exceptions e left join sales s on s.id = e.sale_id
      where e.status = 'open' and (e.source in ('whatnot_report','whatnot_api') or (e.kind in ('unit_mismatch','oversold') and s.channel_id = ${ch ?? null}))
      order by e.created_at desc limit 500`;
    for (const e of ex) out.push({ key: `exc:${e.id}`, source: "exception", kind: e.kind, title: EXC_TITLE[e.kind] ?? "Something in a Whatnot report", detail: e.summary, amountCents: e.amount_cents,
      exceptionId: e.id, saleId: e.sale_id, itemCode: null, listingId: null, orderRef: e.external_ref, createdAt: e.created_at, actions: EXC_ACTIONS[e.kind] ?? ["adjustment", "match_sale", "expected"],
      link: e.sale_id ? { href: `/sales/${e.sale_id}`, label: "Open the sale" } : null });
  }
  if (ch) {
    // sold on Whatnot but still up somewhere else (money-free: order lines and orders)
    const elsewhere = await tx<{ listing_id: string; item_code: string; channel_name: string | null; status: string }[]>`
      select l.id as listing_id, i.item_code, c.name as channel_name, l.status from order_lines ol join orders od on od.id = ol.order_id join items i on i.id = ol.item_id
      join listings l on l.item_id = i.id and l.channel_id is distinct from ${ch} left join channels c on c.id = l.channel_id
      where od.channel_id = ${ch} and ol.status in ('completed','partially_refunded') and l.status in ('active','delist_needed')`;
    for (const r of elsewhere) {
      const key = `listed_elsewhere:${r.listing_id}`;
      if (marks.has(key)) continue;
      out.push({ key, source: "listing", kind: "listed_elsewhere", title: "Sold on Whatnot, still listed elsewhere", detail: `${r.item_code} sold on Whatnot but is still ${r.status === "delist_needed" ? "waiting to be taken down" : "listed"} on ${r.channel_name ?? "another marketplace"}. Take that listing down so it can't sell twice.`,
        amountCents: null, exceptionId: null, saleId: null, itemCode: r.item_code, listingId: r.listing_id, orderRef: null, createdAt: null, actions: ["expected"], link: { href: "/listings/tasks", label: "Listings to update" } });
    }
    // a Whatnot listing whose quantity disagrees with the units that are actually available
    const qty = await tx<{ id: string; title: string | null; quantity: number; available: number }[]>`
      select l.id, l.title, l.quantity, (select count(*)::int from listing_items li join items i on i.id = li.item_id where li.listing_id = l.id and i.status in ('in_stock','listed','processing')) as available
      from listings l where l.channel_id = ${ch} and l.status = 'active' and exists (select 1 from listing_items li where li.listing_id = l.id)`;
    for (const r of qty) {
      if (r.quantity === r.available) continue;
      const key = `qty:${r.id}:${r.quantity}:${r.available}`;
      if (marks.has(key)) continue;
      out.push({ key, source: "listing", kind: "quantity_mismatch", title: "Whatnot quantity doesn't match what you have", detail: `"${r.title ?? "A Whatnot listing"}" says ${r.quantity}, but ${r.available} ${r.available === 1 ? "unit is" : "units are"} available here. Change the quantity on Whatnot to ${r.available}.`,
        amountCents: null, exceptionId: null, saleId: null, itemCode: null, listingId: r.id, orderRef: null, createdAt: null, actions: ["expected"], link: { href: `/listings/${r.id}`, label: "Open the listing" } });
    }
  }
  if (o.fin) {
    // the reverse after a show: recorded here, but a Whatnot report imported after the show didn't include it
    const missing = await tx<{ sale_id: string; item_code: string | null; show_title: string; gross: number }[]>`
      select s.id as sale_id, i.item_code, sh.title as show_title, (s.gross_cents - s.discount_cents)::int as gross from sales s join shows sh on sh.id = s.show_id left join items i on i.id = s.item_id
      where s.status in ('completed','partially_refunded') and s.fees_estimated and sh.status in ('ended','reconciled') and sh.ended_at is not null
        and exists (select 1 from import_batches b where b.kind in ('whatnot_sales','whatnot_api') and b.status = 'committed' and b.created_at > sh.ended_at + interval '1 hour')`;
    for (const r of missing) {
      const key = `not_in_report:${r.sale_id}`;
      if (marks.has(key)) continue;
      out.push({ key, source: "show", kind: "not_in_report", title: "Recorded in a show, missing from Whatnot's report", detail: `${r.item_code ?? "A sale"} (${money(r.gross)}) from "${r.show_title}" still has estimated fees after a Whatnot report was imported. Whatnot may not have charged it, or it is in a later report.`,
        amountCents: r.gross, exceptionId: null, saleId: r.sale_id, itemCode: r.item_code, listingId: null, orderRef: null, createdAt: null, actions: ["expected"], link: { href: `/sales/${r.sale_id}`, label: "Open the sale" } });
    }
  }
  return out;
}
/** For the Home page: how many Whatnot things need a person. */
export async function needsReviewCount(tx: Tx, o: { fin: boolean }): Promise<number> { return (await needsReview(tx, o)).length; }

async function openWhatnotException(tx: Tx, id: string) {
  const e = (await tx<{ id: string; kind: string; status: string; raw: { values?: Record<string, string>; mapping?: SalesMapping; key?: string; sale_ids?: string[]; file_price_cents?: number; file_discount_cents?: number } | null; amount_cents: number | null; external_ref: string | null; source: string }[]>`
    select id, kind, status, raw, amount_cents::int, external_ref, source from finance_exceptions where id = ${id}`)[0];
  if (!e) throw new UserError("That review item wasn't found.");
  if (e.status !== "open") throw new UserError("That one was already taken care of.");
  return e;
}

/** "Match to an item": record the report row again with the item she chose. */
export async function resolveMatchItem(tx: Tx, exceptionId: string, itemCode: string, userId: string | null): Promise<{ saleIds: string[] }> {
  const e = await openWhatnotException(tx, exceptionId);
  const values = e.raw?.values;
  if (!values) throw new UserError("This review item has no report row to match. Record the sale under Sales instead.");
  const headers = Object.keys(values);
  const text = toCsv(headers, [headers.map((h) => values[h])]);
  const r = await commitSalesImport(tx, { text, mapping: e.raw?.mapping ?? null, manual: { "1": itemCode }, confirmed: true, filename: "Matched from Needs review", userId });
  const made = (await tx`select entity_id from whatnot_import_rows where batch_id = ${r.batchId} and action in ('sale_created','sale_updated')`).map((x) => x.entity_id as string);
  if (!made.length) throw new UserError(r.errors[0]?.message ?? r.unmatchedRows[0]?.message ?? "That item couldn't be matched.");
  if ((await tx`select 1 from finance_exceptions where id = ${exceptionId} and status = 'open'`).length)
    await core.resolveException(tx, exceptionId, { resolution: `Matched to ${itemCode}.`, userId, linkedEntity: "sales", linkedId: made[0], saleId: made[0] });
  return { saleIds: made };
}

/** "Match to a sale": a refund goes onto that sale; any other row becomes an adjustment tied to it. */
export async function resolveMatchSale(tx: Tx, exceptionId: string, saleId: string, userId: string | null): Promise<{ kind: "refund" | "adjustment" }> {
  const e = await openWhatnotException(tx, exceptionId);
  const amount = e.amount_cents;
  if (amount === null || amount === 0) throw new UserError("This row has no amount to put on a sale.");
  const sale = (await tx`select id from sales where id = ${saleId}`)[0];
  if (!sale) throw new UserError("Sale not found.");
  if (["unmatched_refund", "ambiguous_refund", "refund_too_large", "appealed_refund"].includes(e.kind) && amount < 0) {
    const f = await core.recordRefund(tx, { saleId, amountCents: -amount, externalRef: e.raw?.key ? `${e.raw.key}` : `exc:${exceptionId}`, reason: "Whatnot report refund, matched from Needs review", userId });
    await core.resolveException(tx, exceptionId, { resolution: "Recorded as a refund on the chosen sale.", userId, linkedEntity: "refunds", linkedId: f.refundId, saleId });
    return { kind: "refund" };
  }
  const kind = /shipping/.test(e.kind) ? "shipping_adjustment" : "other";
  const adj = await core.recordAdjustment(tx, { saleId, kind, amountCents: amount, externalRef: `whatnot:exc:${exceptionId}`, note: "From a Whatnot report row, matched in Needs review", userId, exceptionId });
  await core.resolveException(tx, exceptionId, { resolution: "Recorded as an adjustment on the chosen sale.", userId, linkedEntity: "sale_adjustments", linkedId: adj.id, saleId });
  return { kind: "adjustment" };
}

/** "Record as an adjustment": she says what kind it is; the amount is signed from her side. */
export async function resolveAsAdjustment(tx: Tx, exceptionId: string, a: { kind: core.AdjustmentKind; amountCents?: number | null; saleId?: string | null; note?: string | null }, userId: string | null) {
  const e = await openWhatnotException(tx, exceptionId);
  const amount = a.amountCents ?? e.amount_cents;
  if (amount === null || amount === undefined) throw new UserError("Enter the amount. Use a minus sign for money that was taken from you.");
  const ch = await whatnotChannel(tx);
  const adj = await core.recordAdjustment(tx, { saleId: a.saleId ?? null, orderRef: e.external_ref, channelId: ch.id, kind: a.kind, amountCents: amount, externalRef: `whatnot:exc:${exceptionId}`, note: a.note ?? "From Needs review", userId, exceptionId });
  await core.resolveException(tx, exceptionId, { resolution: `Recorded as ${core.ADJUSTMENT_KINDS.find((k) => k.key === a.kind)?.label.toLowerCase() ?? "an adjustment"} of ${amount < 0 ? "−" : ""}${money(amount)}.`, userId, linkedEntity: "sale_adjustments", linkedId: adj.id, saleId: adj.saleId });
  return adj;
}

/** "Use Whatnot's number" for a price difference left from an import. Goes through core.updateSale with a reason. */
export async function useWhatnotPrice(tx: Tx, exceptionId: string, userId: string | null): Promise<{ changed: number }> {
  const e = await openWhatnotException(tx, exceptionId);
  if (e.kind !== "price_difference" || !e.raw?.sale_ids?.length || e.raw.file_price_cents == null) throw new UserError("This review item isn't a price difference.");
  const ids = e.raw.sale_ids;
  const parts = allocate(e.raw.file_price_cents, ids.map(() => 1)), d = allocate(e.raw.file_discount_cents ?? 0, ids.map(() => 1));
  for (let u = 0; u < ids.length; u++) await core.updateSale(tx, ids[u], { grossCents: parts[u], discountCents: d[u] }, { reason: "Used Whatnot's number from its report (Needs review).", userId });
  await core.resolveException(tx, exceptionId, { resolution: "Used Whatnot's number.", userId, linkedEntity: "sales", linkedId: ids[0], saleId: ids[0] });
  return { changed: ids.length };
}

/** "Mark expected": she says why it's fine. For a report item the review item is set aside; for a listing or show finding the mark hides it. */
export async function markExpected(tx: Tx, key: string, reason: string, userId: string | null): Promise<void> {
  const why = (reason ?? "").trim();
  if (why.length < 3) throw new UserError("Say briefly why this is expected. It's kept with the record.");
  if (key.startsWith("exc:")) { await core.resolveException(tx, key.slice(4), { resolution: `Expected: ${why}`, status: "dismissed", userId }); return; }
  await tx`insert into whatnot_review_marks (key, reason, marked_by) values (${key}, ${why.slice(0, 500)}, ${userId}) on conflict (key) do update set reason = excluded.reason, marked_by = excluded.marked_by, marked_at = now()`;
}

// ---------- orders and shipments pulled through Whatnot's API: the same pipeline and the same keys as the file ----------

export type ApiOrder = {
  order: { externalOrderId: string; status: string; buyer: string | null; orderedAt: string | null };
  items: { externalItemId: string; sku: string | null; title: string | null; quantity: number; unitPriceCents: number | null }[];
};
export type ApiIngestResult = { batchId: string; orders: number; created: number; updated: number; duplicates: number; reviewed: number; skipped: { orderId: string; reason: string }[] };

/**
 * Record orders read from Whatnot's API. Orders carry no fees, so new sales get estimated fees until the Financial report
 * fills them in. Each unit claims the same order-line key the file import uses (orderLineKeys), so the API and the file
 * can never both create a sale for one line: whichever comes second fills in or skips.
 */
export async function ingestApiOrders(tx: Tx, orders: ApiOrder[], o: { userId?: string | null } = {}): Promise<ApiIngestResult> {
  const ch = await whatnotChannel(tx);
  const batchId = await startImport(tx, { kind: "whatnot_api", filename: "Whatnot orders (API)", userId: o.userId ?? null });
  const res: ApiIngestResult = { batchId, orders: orders.length, created: 0, updated: 0, duplicates: 0, reviewed: 0, skipped: [] };
  const ctx: MatchCtx = { taken: new Set(), takenUnbound: new Map(), claimedSales: new Set(), channelId: ch.id, showId: null };
  let index = 0;
  for (const { order, items } of orders) {
    const oid = order.externalOrderId;
    if (!["pending_fulfillment", "completed"].includes(order.status)) {
      const have = (await tx`select count(*)::int as n from sales s left join orders od on od.id = s.order_id where s.channel_id = ${ch.id} and s.status <> 'canceled' and (s.external_ref = ${oid} or od.external_order_id = ${oid})`)[0].n as number;
      if (order.status === "cancelled" && have > 0) {
        const id = await core.raiseException(tx, { source: "whatnot_api", kind: "cancelled_on_whatnot", externalRef: oid, dedupeKey: `whatnot:api:cancelled:${oid}`, raw: { order, items },
          summary: `Whatnot says order ${oid} was canceled, but its sale is recorded here. Undo the sale if the buyer won't get the item.` });
        await logRow(tx, batchId, { index: ++index, source: "api", type: "API_ORDER", key: `api:${oid}`, action: "exception", entity: "finance_exceptions", entityId: id });
        res.reviewed++;
      } else res.skipped.push({ orderId: oid, reason: order.status === "pending" ? "Still pending on Whatnot. It will be read again next time." : `Whatnot status: ${order.status.replace(/_/g, " ")}. Nothing to record.` });
      continue;
    }
    const occ = new Map<string, number>();
    for (const it of items) {
      index++;
      const k = `${oid}|${norm(it.sku || it.title || "")}`; const n = (occ.get(k) ?? 0) + 1; occ.set(k, n);
      const q = Math.max(1, it.quantity || 1);
      const lineKeys = orderLineKeys(oid, it.sku, it.title, q, n);
      const m = await matchSaleLine(tx, ctx, { orderId: oid, sku: it.sku, title: it.title, lot: lotFromTitle(it.title), quantity: q, manual: null, lineKeys });
      const review = async (kind: string, summary: string) => {
        const id = await core.raiseException(tx, { source: "whatnot_api", kind, summary, externalRef: oid, amountCents: it.unitPriceCents === null ? null : it.unitPriceCents * q, dedupeKey: `whatnot:api:${oid}|${it.externalItemId}`, raw: { order, item: it } });
        await logRow(tx, batchId, { index, source: "api", type: "API_ORDER_ITEM", key: `api:${oid}|${it.externalItemId}`, action: "exception", entity: "finance_exceptions", entityId: id, summary });
        res.reviewed++;
      };
      if (m.state === "duplicate" || m.matchedBy === "earlier_import") { res.duplicates++; continue; }
      if (m.state === "unmatched" || m.state === "problem") { await review(m.state === "unmatched" ? "unmatched_order" : "sale_problem", `Whatnot order ${oid}${it.title ? ` (${it.title})` : ""}: ${m.message}`); continue; }
      if (it.unitPriceCents === null) { await review("unreadable_row", `Whatnot order ${oid}: no price on the order item.`); continue; }
      try {
        await tx.savepoint(async (sp) => {
          if (m.state === "update_sale") {
            for (let u = 0; u < m.saleIds.length; u++) {
              const sid = m.saleIds[u];
              const before = { sale: await saleSnap(sp, sid), orders: await orderSnap(sp, [(await saleSnap(sp, sid)).order_id as string | null]), show: null };
              await applyActualsToSale(sp, sid, { externalOrderId: oid, buyer: order.buyer });
              await sp`insert into import_keys (kind, key, batch_id, entity, entity_id) values (${LINE_KIND}, ${lineKeys[u]}, ${batchId}, 'sale', ${sid}) on conflict do nothing`;
              await logRow(sp, batchId, { index, source: "api", type: "API_ORDER_ITEM", key: lineKeys[u], action: "sale_updated", entity: "sales", entityId: sid, before, after: { sale: await saleSnap(sp, sid) }, keys: [{ kind: LINE_KIND, key: lineKeys[u] }] });
              ctx.claimedSales.add(sid);
            }
            res.updated++;
            return;
          }
          for (let u = 0; u < q; u++) {
            const status = await importOnce(sp, LINE_KIND, lineKeys[u], batchId, async () => {
              const made = await core.recordSale(sp, {
                ...(m.unbound ? { productId: m.unbound.productId, variantId: m.unbound.variantId } : { itemId: m.items[u].id }),
                channelId: ch.id, soldAt: order.orderedAt, grossCents: it.unitPriceCents!, externalRef: oid, order: { externalOrderId: oid, buyer: order.buyer }, userId: o.userId ?? null,
              });
              await logRow(sp, batchId, { index, source: "api", type: "API_ORDER_ITEM", key: lineKeys[u], action: "sale_created", entity: "sales", entityId: made.saleId, before: { show: null }, keys: [{ kind: LINE_KIND, key: lineKeys[u] }],
                summary: `Sale from Whatnot order ${oid} (fees estimated until the Financial report is imported).` });
              return { entity: "sale", id: made.saleId };
            });
            if (status === "imported") res.created++; else res.duplicates++;
          }
          for (const i of m.items) ctx.taken.add(i.id);
          if (m.unbound) { const key = `${m.unbound.productId}|${m.unbound.variantId ?? ""}`; ctx.takenUnbound.set(key, (ctx.takenUnbound.get(key) ?? 0) + q); }
        });
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        await review("import_failed", `Whatnot order ${oid} couldn't be recorded: ${e.message}`);
      }
    }
  }
  await finishImport(tx, batchId, { total: index, imported: res.created + res.updated, duplicates: res.duplicates, failed: res.reviewed });
  return res;
}

export type ApiShipment = { id: string; status: string; carrier: string | null; trackingCode: string | null; sellerPaidCents: number | null; orderIds: string[] };
/**
 * Fulfillment records from Whatnot's shipments: the tracking number goes onto the order when the order has none.
 * Seller-paid shipping is compared, never added (the Financial report is where shipping money comes from), and a
 * difference goes to Needs review.
 */
export async function ingestApiShipments(tx: Tx, shipments: ApiShipment[], o: { userId?: string | null } = {}): Promise<{ batchId: string; tracked: number; differences: number }> {
  const ch = await whatnotChannel(tx);
  const batchId = await startImport(tx, { kind: "whatnot_api", filename: "Whatnot shipments (API)", userId: o.userId ?? null });
  let tracked = 0, differences = 0, index = 0;
  for (const sh of shipments) {
    index++;
    const ids = [...new Set(sh.orderIds)];
    if (!ids.length) continue;
    const orders = await tx<{ id: string; tracking: string | null; carrier: string | null }[]>`select id, tracking, carrier from orders where channel_id = ${ch.id} and external_order_id in ${tx(ids)}`;
    for (const od of orders) {
      if (sh.trackingCode && !od.tracking) {
        await tx`update orders set tracking = ${sh.trackingCode}, carrier = coalesce(carrier, ${sh.carrier}) where id = ${od.id}`;
        await logRow(tx, batchId, { index, source: "api", type: "API_SHIPMENT", key: `shipment:${sh.id}:${od.id}`, action: "shipment", entity: "orders", entityId: od.id, before: { tracking: od.tracking, carrier: od.carrier }, summary: `Tracking ${sh.trackingCode} from Whatnot.` });
        tracked++;
      }
    }
    if (sh.sellerPaidCents !== null && orders.length) {
      const have = (await tx`select coalesce(sum(shipping_cost_cents),0)::int as n from sales where order_id in ${tx(orders.map((x) => x.id))} and status <> 'canceled'`)[0].n as number;
      if (have !== sh.sellerPaidCents) {
        const id = await core.raiseException(tx, { source: "whatnot_api", kind: "shipping_cost_differs", amountCents: sh.sellerPaidCents - have, externalRef: ids[0], dedupeKey: `whatnot:api:shipment:${sh.id}:${sh.sellerPaidCents}`, raw: sh,
          summary: `Whatnot's shipment ${sh.id} shows ${money(sh.sellerPaidCents)} of shipping you paid; ${money(have)} is recorded here. If the report hasn't been imported yet, import it; otherwise record the difference.` });
        await logRow(tx, batchId, { index, source: "api", type: "API_SHIPMENT", key: `shipment:${sh.id}`, action: "exception", entity: "finance_exceptions", entityId: id });
        differences++;
      }
    }
  }
  await finishImport(tx, batchId, { total: shipments.length, imported: tracked, duplicates: 0, failed: differences });
  return { batchId, tracked, differences };
}

// ---------- what the sync status panel shows ----------

export type SyncCapability = "read_orders" | "read_shipments" | "push_quantities" | "push_products" | "test";
export type SyncLog = Partial<Record<SyncCapability, { lastOkAt: string | null; lastError: string | null; lastTriedAt: string }>>;
export const getSyncLog = async (tx: Tx) => (await getSetting<SyncLog>(tx, "whatnot_sync_log")) ?? {};
/** Note how a real call went. A capability shows as Automatic only after a real successful call. */
export async function noteSync(tx: Tx, cap: SyncCapability, r: { ok: boolean; error?: string | null }) {
  const log = await getSyncLog(tx);
  const prev = log[cap];
  log[cap] = { lastTriedAt: new Date().toISOString(), lastOkAt: r.ok ? new Date().toISOString() : prev?.lastOkAt ?? null, lastError: r.ok ? null : r.error ?? "Failed" };
  await setSetting(tx, "whatnot_sync_log", log);
}
