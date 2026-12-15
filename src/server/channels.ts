// "Where I sell": the marketplaces she uses and the rules she has confirmed for each.
// Nothing here is prefilled from memory. Fees and policies stay "not set" until she enters them.
import type { Tx } from "@/lib/db";
import { UserError } from "@/server/core";

export type Channel = {
  id: string; key: string; name: string; enabled: boolean;
  account_status: "not_set_up" | "active" | "restricted" | "suspended" | "closed" | "historical";
  commercial_eligible: "yes" | "no" | "unknown";
  supported_categories: string | null; quantity_rules: string | null; quantity_listings: "yes" | "no" | "unknown";
  photo_requirements: string | null; requires_individual_photos: boolean; listing_restrictions: string | null;
  fee_percent_bp: number; processing_percent_bp: number; processing_fixed_cents: number; fee_notes: string | null; fees_verified: boolean;
  api_available: "yes" | "no" | "limited" | "unknown"; integration_mode: "manual" | "csv" | "api";
  reporting_notes: string | null; crosslist_allowed: "yes" | "no" | "unknown"; last_policy_review: string | null; sort: number;
};

const COLS = `id, key, name, enabled, account_status, commercial_eligible, supported_categories, quantity_rules, quantity_listings,
  photo_requirements, requires_individual_photos, listing_restrictions, fee_percent_bp, processing_percent_bp, processing_fixed_cents,
  fee_notes, fees_verified, api_available, integration_mode, reporting_notes, crosslist_allowed, last_policy_review::text as last_policy_review, sort`;

export const ACCOUNT_STATUS: Record<Channel["account_status"], string> = {
  not_set_up: "Not set up yet", active: "Active", restricted: "Restricted", suspended: "Suspended", closed: "Closed", historical: "Past sales only",
};
export const INTEGRATION_MODE: Record<Channel["integration_mode"], string> = { manual: "By hand", csv: "Spreadsheet files", api: "Connected" };
export const YES_NO: Record<"yes" | "no" | "unknown", string> = { yes: "Yes", no: "No", unknown: "Not sure yet" };
export const API_AVAILABLE: Record<Channel["api_available"], string> = { yes: "Yes", no: "No", limited: "Limited", unknown: "Not sure yet" };

export async function listChannels(tx: Tx): Promise<Channel[]> {
  return tx<Channel[]>`select ${tx.unsafe(COLS)} from channels order by sort, name`;
}
export async function getChannel(tx: Tx, key: string): Promise<Channel | null> {
  return (await tx<Channel[]>`select ${tx.unsafe(COLS)} from channels where key = ${key}`)[0] ?? null;
}
export async function getChannelById(tx: Tx, id: string): Promise<Channel | null> {
  return (await tx<Channel[]>`select ${tx.unsafe(COLS)} from channels where id = ${id}`)[0] ?? null;
}

/** "12.9" (percent) to 1290 basis points, with no floats. Blank is null. Throws on anything that isn't 0 to 100 with up to 2 decimals. */
export function parsePercentBp(input: string | null | undefined, label = "The percent"): number | null {
  const s = String(input ?? "").trim().replace(/%$/, "").trim();
  if (s === "") return null;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) throw new UserError(`${label} should be a number like 12.9.`);
  const [whole, frac = ""] = s.split(".");
  const n = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  if (n > 10000) throw new UserError(`${label} can't be more than 100.`);
  return n;
}
/** 1290 basis points to "12.9". */
export function fmtPercent(basisPoints: number): string {
  const whole = Math.floor(basisPoints / 100), frac = basisPoints % 100;
  return frac === 0 ? String(whole) : `${whole}.${String(frac).padStart(2, "0").replace(/0$/, "")}`;
}

type FeeFields = Pick<Channel, "fee_percent_bp" | "processing_percent_bp" | "processing_fixed_cents" | "fees_verified">;
/** Fees count as "set" once she has entered a number or confirmed that zero is right. Until then the app says "not set", never 0%. */
export function feesSet(ch: FeeFields | null | undefined): boolean {
  return !!ch && (ch.fees_verified || ch.fee_percent_bp > 0 || ch.processing_percent_bp > 0 || ch.processing_fixed_cents > 0);
}

type StatusFields = Pick<Channel, "name" | "enabled" | "account_status">;
/** A hard stop: the account is restricted, suspended or closed, so the app will not help prepare listings there. */
export function restrictionReason(ch: StatusFields): string | null {
  if (ch.account_status === "restricted") return `Your ${ch.name} account is marked restricted, so listings can't be prepared for it here. Sort it out with ${ch.name} directly, then update the account status.`;
  if (ch.account_status === "suspended") return `Your ${ch.name} account is marked suspended, so listings can't be prepared for it here. This app won't help work around a suspension.`;
  if (ch.account_status === "closed") return `Your ${ch.name} account is marked closed, so listings can't be prepared for it.`;
  return null;
}
/** Why this place can't take a new listing right now, or null when it can. */
export function listingBlockReason(ch: StatusFields): string | null {
  const hard = restrictionReason(ch);
  if (hard) return hard;
  if (ch.account_status === "historical") return `${ch.name} is kept for past sales only.`;
  if (ch.account_status === "not_set_up") return `${ch.name} isn't set up yet. Open it under Where I Sell and set the account status.`;
  if (!ch.enabled) return `${ch.name} is turned off. Turn it on under Where I Sell to list there.`;
  return null;
}

/** Gentle reminder state for the policy review date. */
export function policyReview(lastReview: string | null, today: Date = new Date()): { state: "never" | "stale" | "ok"; days: number | null } {
  if (!lastReview) return { state: "never", days: null };
  const days = Math.floor((Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - Date.parse(`${lastReview.slice(0, 10)}T00:00:00Z`)) / 86400000);
  return { state: days > 90 ? "stale" : "ok", days };
}

export type ChannelInput = {
  name: string; enabled: boolean; account_status: string; commercial_eligible: string;
  supported_categories?: string | null; quantity_rules?: string | null; quantity_listings: string;
  photo_requirements?: string | null; requires_individual_photos: boolean; listing_restrictions?: string | null;
  fee_percent_bp: number | null; processing_percent_bp: number | null; processing_fixed_cents: number | null; fee_notes?: string | null; fees_verified: boolean;
  api_available: string; integration_mode: string; reporting_notes?: string | null; crosslist_allowed: string; last_policy_review?: string | null;
};

const oneOf = (v: string, allowed: readonly string[], label: string) => { if (!allowed.includes(v)) throw new UserError(`Choose an option for ${label}.`); return v; };
const clean = (v: string | null | undefined) => { const s = (v ?? "").trim(); return s === "" ? null : s; };

export async function updateChannel(tx: Tx, key: string, a: ChannelInput): Promise<Channel> {
  const name = a.name.trim();
  if (!name) throw new UserError("Give this place a name.");
  const status = oneOf(a.account_status, Object.keys(ACCOUNT_STATUS), "account status");
  const review = clean(a.last_policy_review);
  if (review && !/^\d{4}-\d{2}-\d{2}$/.test(review)) throw new UserError("Pick a date for the last time you checked the rules.");
  if (review && Date.parse(`${review}T00:00:00Z`) > Date.now() + 86400000) throw new UserError("The last review date can't be in the future.");
  if ((a.processing_fixed_cents ?? 0) < 0) throw new UserError("The fixed fee can't be negative.");
  // a restricted, suspended or closed account can't stay switched on for listing
  const enabled = a.enabled && !["restricted", "suspended", "closed", "historical"].includes(status);
  const rows = await tx`
    update channels set
      name = ${name}, enabled = ${enabled}, account_status = ${status},
      commercial_eligible = ${oneOf(a.commercial_eligible, ["yes", "no", "unknown"], "business selling")},
      supported_categories = ${clean(a.supported_categories)}, quantity_rules = ${clean(a.quantity_rules)},
      quantity_listings = ${oneOf(a.quantity_listings, ["yes", "no", "unknown"], "quantity listings")},
      photo_requirements = ${clean(a.photo_requirements)}, requires_individual_photos = ${a.requires_individual_photos},
      listing_restrictions = ${clean(a.listing_restrictions)},
      fee_percent_bp = ${a.fee_percent_bp ?? 0}, processing_percent_bp = ${a.processing_percent_bp ?? 0},
      processing_fixed_cents = ${a.processing_fixed_cents ?? 0}, fee_notes = ${clean(a.fee_notes)}, fees_verified = ${a.fees_verified},
      api_available = ${oneOf(a.api_available, ["yes", "no", "limited", "unknown"], "official connection")},
      integration_mode = ${oneOf(a.integration_mode, ["manual", "csv", "api"], "how you work with it")},
      reporting_notes = ${clean(a.reporting_notes)},
      crosslist_allowed = ${oneOf(a.crosslist_allowed, ["yes", "no", "unknown"], "listing elsewhere too")},
      last_policy_review = ${review}
    where key = ${key} returning id`;
  if (!rows.length) throw new UserError("That couldn't be saved. Only the owner or a partner can change where you sell.");
  return (await getChannel(tx, key))!;
}

/** Add a place of her own (a local boutique, a pop-up, another app). Starts blank: no fees or rules are assumed. */
export async function createChannel(tx: Tx, rawName: string): Promise<Channel> {
  const name = rawName.trim();
  if (!name) throw new UserError("Give this place a name.");
  if (name.length > 60) throw new UserError("That name is a bit long. Keep it under 60 characters.");
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "place";
  if ((await tx`select 1 from channels where lower(name) = lower(${name})`).length) throw new UserError(`You already have a place called ${name}.`);
  let key = base;
  for (let n = 2; (await tx`select 1 from channels where key = ${key}`).length; n++) key = `${base}-${n}`;
  const sort = (await tx`select coalesce(max(sort), 0)::int + 1 as n from channels`)[0].n as number;
  const rows = await tx`insert into channels (key, name, sort) values (${key}, ${name}, ${sort}) returning key`;
  return (await getChannel(tx, rows[0].key))!;
}

// ---------- automatic or by hand ----------

/**
 * Marketplaces where this app itself changes live listings (quantity, take-downs, price). A place is only listed here
 * once an integration really performs those updates and has been verified. None does today, so this is empty and every
 * place reads "you update this one by hand", whatever its "how you work with it" setting says.
 */
const LISTING_UPDATES_AUTOMATIC: ReadonlySet<string> = new Set<string>();

export type ListingSync = { automatic: boolean; label: string; detail: string };
/** Does this app update listings on this marketplace by itself? The honest answer, for the indicator on every screen. */
export function listingSync(ch: Pick<Channel, "key" | "name" | "integration_mode"> | null | undefined): ListingSync {
  if (ch && LISTING_UPDATES_AUTOMATIC.has(ch.key)) return { automatic: true, label: "Updates automatically", detail: `This app changes your ${ch.name} listings for you.` };
  const name = ch?.name ?? "this marketplace";
  return {
    automatic: false, label: "You update this one by hand",
    detail: ch?.integration_mode === "api"
      ? `${name} is marked as connected, but nothing in this app changes its listings yet. Quantities, prices and take-downs are still yours to do there; the app tells you when.`
      : `Nothing in this app changes your ${name} listings. When a quantity, price or take-down is needed, it shows up under Listings to update.`,
  };
}
