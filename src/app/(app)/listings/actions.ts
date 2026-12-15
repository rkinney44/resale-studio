"use server";
import { revalidatePath } from "next/cache";
import { can, requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { aiConfigured, draftListing } from "@/server/ai";
import { UserError } from "@/server/core";
import { parsePercentBp } from "@/server/channels";
import * as listings from "@/server/listings";

const fresh = (id?: string) => { revalidatePath("/listings"); if (id) revalidatePath(`/listings/${id}`); };

function money(input: string, label: string): number | null {
  if (input.trim() === "") return null;
  const c = parseCents(input);
  if (c === null || c < 0) throw new UserError(`${label} should be an amount like 24 or 24.50.`);
  return c;
}

export async function createDraftAction(a: { itemId?: string; productId?: string; variantId?: string | null; quantity?: number; channelId?: string | null }) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.createDraft(tx, a)));
  fresh();
  return r;
}

export type DraftForm = {
  title: string; description: string; keywords: string; price: string; minPrice: string; priceBasis?: "comps" | "owner_rule" | "manual";
  /** details that read differently on this listing than on the item; sent only when she changed one */
  details?: Partial<Record<listings.DetailField, string>>;
};
export async function saveDraftAction(id: string, f: DraftForm) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.saveDraft(tx, id, {
    title: f.title, description: f.description, keywords: f.keywords,
    priceCents: money(f.price, "The asking price"), minPriceCents: money(f.minPrice, "The lowest price you'd take"), priceBasis: f.priceBasis,
    details: f.details,
  })));
  fresh(id);
  return r;
}

/** Give a "not sure where yet" draft its place. The same checks apply as when starting a draft for that place. */
export async function setListingPlaceAction(id: string, channelId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    if (!channelId) throw new UserError("Choose a place.");
    return listings.saveDraft(tx, id, { channelId });
  }));
  fresh(id);
  return r;
}

export async function confirmAiFieldAction(id: string, field: listings.AiField) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.confirmAiField(tx, id, field)));
  fresh(id);
  return r;
}

export async function fillFromFactsAction(id: string, overwrite: boolean) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.fillFromFacts(tx, id, overwrite)));
  fresh(id);
  return r;
}

/** "Write it for me". Sends only the confirmed facts on file. The result is stored as a suggestion and marked for checking. */
export async function aiDraftAction(id: string) {
  const ctx = await requireUser();
  const r = await run(async () => {
    if (!ctx.isAdmin) throw new UserError("Only the owner or a partner can edit listings.");
    if (!aiConfigured()) throw new UserError("AI help isn't set up yet. You can still write this yourself or use “Start from the facts”.");
    const l = await ctx.db((tx) => listings.getListing(tx, id));
    if (!l) throw new UserError("Listing not found.");
    if (l.status !== "draft") throw new UserError("AI writing is for drafts.");
    const facts = listings.listingFacts(l);
    if (!facts.name && !facts.brand) throw new UserError("There aren't enough confirmed facts yet. Add the brand or name to the item first, so the AI has something true to work from.");
    const ai = await draftListing(facts, l.channel_name, { userId: ctx.userId }); // outside any database transaction; counted against her AI limit
    if (!ai.ok) throw new UserError(ai.reason === "not_configured" ? "AI help isn't set up yet. You can still write this yourself." : `The AI didn't answer this time (${ai.message}). Nothing was changed; you can try again or write it yourself.`);
    await ctx.db((tx) => listings.applyAiDraft(tx, id, ai.data, ai.model));
  });
  fresh(id);
  return r;
}

export async function approveListingAction(id: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.approveListing(tx, id, ctx.userId)));
  fresh(id);
  return r;
}
export async function markListedAction(id: string, a: { externalId: string; externalUrl: string }) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.markListed(tx, id, a)));
  fresh(id);
  return r;
}
export async function endListingAction(id: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.endListing(tx, id)));
  fresh(id); revalidatePath("/orders");
  return r;
}

export async function addCompAction(a: { listingId: string; productId: string | null; itemId: string | null; source: string; price: string; soldOn: string; url: string }) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    if (!can(ctx, "finance")) throw new UserError("Adding sold examples needs an owner or partner with money access.");
    return listings.addComp(tx, { productId: a.productId, itemId: a.itemId, source: a.source, soldPriceCents: money(a.price, "The sold price"), soldOn: a.soldOn, url: a.url });
  }));
  fresh(a.listingId);
  return r;
}
export async function deleteCompAction(listingId: string, compId: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.deleteComp(tx, compId)));
  fresh(listingId);
  return r;
}

export type RuleForm = { name: string; brand: string; category: string; multiple: string; percentOfRetail: string; minMargin: string; floor: string };
/** Add a rule, or with an id, change that rule in place. */
export async function savePriceRuleAction(f: RuleForm, id?: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    if (!can(ctx, "finance")) throw new UserError("Pricing rules need an owner or partner with money access.");
    if (id && !/^[0-9a-f-]{36}$/i.test(id)) throw new UserError("That rule wasn't found.");
    const active = id ? (await listings.listPriceRules(tx)).find((x) => x.id === id)?.active : true;
    if (id && active === undefined) throw new UserError("That rule wasn't found. It may have been removed.");
    return listings.savePriceRule(tx, {
      id, active, name: f.name, brand: f.brand, category: f.category, multipleOfCostBp: listings.parseMultipleBp(f.multiple),
      percentOfRetailBp: parsePercentBp(f.percentOfRetail, "The percent of retail"), minMarginBp: parsePercentBp(f.minMargin, "The margin"), floorCents: money(f.floor, "The lowest price"),
    });
  }));
  revalidatePath("/listings/pricing");
  return r;
}
export async function setPriceRuleActiveAction(id: string, active: boolean) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.setPriceRuleActive(tx, id, active)));
  revalidatePath("/listings/pricing");
  return r;
}
export async function deletePriceRuleAction(id: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db((tx) => listings.deletePriceRule(tx, id)));
  revalidatePath("/listings/pricing");
  return r;
}
