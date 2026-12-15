"use server";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { run } from "@/lib/action";
import { parseCents } from "@/lib/money";
import { UserError } from "@/server/core";
import { createChannel, parsePercentBp, updateChannel } from "@/server/channels";

export type ChannelForm = {
  name: string; enabled: boolean; account_status: string; commercial_eligible: string; supported_categories: string; quantity_rules: string;
  quantity_listings: string; photo_requirements: string; requires_individual_photos: boolean; listing_restrictions: string;
  fee_percent: string; processing_percent: string; processing_fixed: string; fee_notes: string; fees_verified: boolean;
  api_available: string; integration_mode: string; reporting_notes: string; crosslist_allowed: string; last_policy_review: string;
};

export async function updateChannelAction(key: string, f: ChannelForm) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => {
    const fixed = f.processing_fixed.trim() === "" ? null : parseCents(f.processing_fixed);
    if (f.processing_fixed.trim() !== "" && (fixed === null || fixed < 0)) throw new UserError("The fixed fee should be an amount like 0.30.");
    const c = await updateChannel(tx, key, {
      ...f, fee_percent_bp: parsePercentBp(f.fee_percent, "The marketplace fee"), processing_percent_bp: parsePercentBp(f.processing_percent, "The payment processing fee"),
      processing_fixed_cents: fixed,
    });
    return { enabled: c.enabled };
  }));
  revalidatePath("/channels"); revalidatePath(`/channels/${key}`); revalidatePath("/listings");
  return r;
}

export async function createChannelAction(name: string) {
  const ctx = await requireUser();
  const r = await run(() => ctx.db(async (tx) => ({ key: (await createChannel(tx, name)).key })));
  revalidatePath("/channels");
  return r;
}
