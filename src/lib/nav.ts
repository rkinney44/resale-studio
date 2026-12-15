import type { Role } from "./auth";

export type NavItem = { href: string; label: string; icon: string; fin?: boolean; admin?: boolean; group: string; blurb?: string };

// Everything beyond the five main tabs lives in the "More" menu, grouped in plain language.
export const MORE: NavItem[] = [
  { group: "Get organized", href: "/recovery", label: "Get Organized", icon: "Sparkles", blurb: "Label and shelve everything you already own" },
  { group: "Get organized", href: "/labels", label: "Labels", icon: "Tag", blurb: "Print item, bin and show labels" },
  { group: "Get organized", href: "/locations", label: "Shelves & Bins", icon: "LayoutGrid", blurb: "Your storage map" },
  { group: "Get organized", href: "/photo", label: "Photos", icon: "Camera", blurb: "Guided photo sessions" },
  { group: "Get organized", href: "/products", label: "Products", icon: "Shirt", blurb: "Styles you carry" },
  { group: "Sell", href: "/stock", label: "What's Available", icon: "Boxes", blurb: "Every item: available, on hold, sold, returned" },
  { group: "Sell", href: "/listings", label: "Listings", icon: "PenLine", blurb: "What's ready to list" },
  { group: "Sell", href: "/listings/tasks", label: "Listings to Update", icon: "ListChecks", blurb: "Quantities, pauses and take-downs to do on the marketplaces" },
  { group: "Sell", href: "/live", label: "Live Shows", icon: "Radio", blurb: "Plan and run a show" },
  { group: "Sell", href: "/whatnot", label: "Whatnot", icon: "Link2", admin: true, blurb: "Listing files, sales reports, connection" },
  { group: "Sell", href: "/channels", label: "Where I Sell", icon: "Store", blurb: "Marketplaces and their rules" },
  { group: "Sell", href: "/aging", label: "Move It Along", icon: "Hourglass", blurb: "Older inventory and ideas" },
  { group: "Buy", href: "/purchases", label: "Purchases", icon: "ShoppingBag", fin: true, blurb: "Hauls, receipts and costs" },
  { group: "Buy", href: "/planning", label: "Before I Buy", icon: "Scale", fin: true, blurb: "Check a purchase first" },
  { group: "Money", href: "/money", label: "Money", icon: "PiggyBank", fin: true, blurb: "Am I making money?" },
  { group: "Money", href: "/inbox", label: "Add from a file", icon: "FileUp", fin: true, blurb: "Receipts, reports, statements: drop in any file" },
  { group: "Money", href: "/sales", label: "Sales", icon: "Receipt", fin: true, blurb: "Everything sold" },
  { group: "Money", href: "/money/exceptions", label: "Needs Review", icon: "ClipboardCheck", fin: true, blurb: "Money records the app couldn't sort on its own" },
  { group: "Studio", href: "/work", label: "Work Session", icon: "Timer", blurb: "A focused to-do run" },
  { group: "Studio", href: "/notifications", label: "Heads Up", icon: "Bell", blurb: "Reminders and summaries" },
  { group: "Studio", href: "/data", label: "Import & Export", icon: "ArrowLeftRight", blurb: "Spreadsheets and backups" },
  { group: "Studio", href: "/ai", label: "AI Help", icon: "Sparkles", admin: true, blurb: "Status, usage and limits" },
  { group: "Studio", href: "/team", label: "Team", icon: "Users", admin: true, blurb: "Who can do what" },
  { group: "Studio", href: "/settings", label: "Settings", icon: "Settings", blurb: "Preferences" },
];

export type Mode = { key: string; label: string; href: string; blurb: string; roles: Role[] };
export const MODES: Mode[] = [
  { key: "owner", label: "Owner", href: "/", blurb: "The whole picture", roles: ["owner", "partner"] },
  { key: "assistant", label: "Inventory Assistant", href: "/recovery", blurb: "Scan, label, shelve", roles: ["owner", "partner", "inventory_assistant"] },
  { key: "photo", label: "Photography", href: "/photo", blurb: "Scan and shoot", roles: ["owner", "partner", "inventory_assistant", "photographer"] },
  { key: "listing", label: "Listing", href: "/listings", blurb: "Write and price", roles: ["owner", "partner"] },
  { key: "live", label: "Live Sale", href: "/live", blurb: "Run the show", roles: ["owner", "partner"] },
  { key: "fulfillment", label: "Fulfillment", href: "/orders", blurb: "Pick, pack, ship", roles: ["owner", "partner", "fulfillment_assistant"] },
  { key: "money", label: "Financial Dashboard", href: "/money", blurb: "Profit and cash", roles: ["owner", "partner", "accountant"] },
];

/**
 * Where someone lands right after signing in. Helpers go straight to the screen for their job; the owner, partners and
 * anyone else start on Home (which itself sends a brand-new studio's owner to /welcome).
 */
export const LANDING: Partial<Record<Role, string>> = {
  inventory_assistant: "/recovery", fulfillment_assistant: "/orders", photographer: "/photo", accountant: "/money",
};
export function landingFor(role: Role | string | null | undefined): string {
  return (role && LANDING[role as Role]) || "/";
}
