// Plain constants shared by inventory pages (server and browser) and src/server/inventory.ts. No imports, no side effects.

export const CONDITIONS = [
  { value: "new_with_tags", label: "New with tags" },
  { value: "new_without_tags", label: "New, no tags" },
  { value: "like_new", label: "Like new" },
  { value: "good", label: "Good" },
  { value: "fair", label: "Fair" },
  { value: "poor", label: "Poor" },
  { value: "for_parts", label: "For parts" },
] as const;
export const CONDITION_VALUES: string[] = CONDITIONS.map((c) => c.value);
export const conditionLabel = (v: string | null | undefined) => CONDITIONS.find((c) => c.value === v)?.label ?? "Not set";

export const STATUS_LABEL: Record<string, string> = {
  reserved_label: "Label not used yet",
  in_stock: "In stock",
  processing: "Being prepped",
  listed: "Listed",
  reserved: "On hold",
  sold: "Sold, not shipped",
  shipped: "Shipped",
  returned: "Returned",
  missing: "Missing",
  donated: "Donated",
  disposed: "Disposed",
  removed: "Removed",
};
export const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;
export type Tone = "neutral" | "sage" | "blush" | "amber" | "rose";
export const statusTone = (s: string): Tone =>
  s === "in_stock" || s === "processing" ? "sage" : s === "listed" || s === "reserved" ? "blush" : s === "sold" ? "amber" : s === "missing" ? "rose" : "neutral";

/** Filter chips on the inventory screen. "all" leaves out unused preprinted labels. */
export const STATUS_GROUPS: { key: string; label: string; statuses: string[] }[] = [
  { key: "in_stock", label: "In stock", statuses: ["in_stock", "processing"] },
  { key: "listed", label: "Listed", statuses: ["listed", "reserved"] },
  { key: "sold", label: "Sold", statuses: ["sold", "shipped"] },
  { key: "returned", label: "Returned", statuses: ["returned"] },
  { key: "missing", label: "Missing", statuses: ["missing"] },
  { key: "gone", label: "Donated or disposed", statuses: ["donated", "disposed", "removed"] },
];

/** What a person may set by hand. Selling, shipping and returns have their own screens. */
export const MANUAL_STATUSES = ["in_stock", "missing", "donated", "disposed"] as const;
export type ManualStatus = (typeof MANUAL_STATUSES)[number];
export function allowedStatusChanges(current: string): ManualStatus[] {
  if (["reserved_label", "sold", "shipped"].includes(current)) return [];
  const out: ManualStatus[] = [];
  if (["missing", "donated", "disposed", "returned", "removed", "processing"].includes(current)) out.push("in_stock");
  for (const s of ["missing", "donated", "disposed"] as const) if (s !== current) out.push(s);
  return out;
}
export const MANUAL_STATUS_ACTION: Record<ManualStatus, string> = {
  in_stock: "Back in stock",
  missing: "Can't find it",
  donated: "Donated",
  disposed: "Disposed",
};

export const PHOTO_TEMPLATES = [
  { value: "apparel", label: "Clothing" },
  { value: "footwear", label: "Shoes" },
  { value: "handbag", label: "Bags" },
  { value: "general", label: "Everything else" },
] as const;
export const PHOTO_TEMPLATE_VALUES: string[] = PHOTO_TEMPLATES.map((t) => t.value);

export const MEASUREMENT_HINTS: Record<string, string[]> = {
  apparel: ["Bust", "Waist", "Hips", "Length", "Sleeve", "Inseam"],
  footwear: ["Insole length", "Heel height", "Width"],
  handbag: ["Width", "Height", "Depth", "Strap drop"],
  general: ["Width", "Height", "Depth", "Weight"],
};

export const COMMON_SIZES = ["XS", "S", "M", "L", "XL", "XXL", "One size"];

export const PAGE_SIZE = 48;
