// AI assistance. Runs on the server only, so the API key never reaches a browser.
// Everything it returns is a suggestion with a confidence level; a person confirms before anything is saved as fact.
// If no key is configured, callers get { ok: false, reason: "not_configured" } and the app falls back to manual entry.
import { env } from "@/lib/env";

export type Suggested<T = string> = { value: T | null; confidence: "high" | "medium" | "low" };
export type AiResult<T> = { ok: true; data: T; model: string } | { ok: false; reason: "not_configured" | "failed"; message: string };

export function aiConfigured() { return !!env.anthropicKey && !!env.aiModel; }

type Img = { data: Buffer | Uint8Array; mime: string };

async function call<T>(system: string, user: string, images: Img[] = [], maxTokens = 1500): Promise<AiResult<T>> {
  if (!aiConfigured()) return { ok: false, reason: "not_configured", message: "AI help isn't set up yet. Add ANTHROPIC_API_KEY and AI_MODEL in the hosting settings." };
  try {
    const content: unknown[] = images.map((i) => i.mime === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from(i.data).toString("base64") } }
      : { type: "image", source: { type: "base64", media_type: i.mime, data: Buffer.from(i.data).toString("base64") } });
    content.push({ type: "text", text: user });
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.anthropicKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: env.aiModel, max_tokens: maxTokens, system, messages: [{ role: "user", content }] }),
    });
    if (!res.ok) return { ok: false, reason: "failed", message: `The AI service answered ${res.status}.` };
    const body = await res.json();
    const text: string = (body.content ?? []).filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("");
    const start = text.indexOf("{"), end = text.lastIndexOf("}");
    if (start < 0 || end < 0) return { ok: false, reason: "failed", message: "The AI answer wasn't readable." };
    return { ok: true, data: JSON.parse(text.slice(start, end + 1)) as T, model: env.aiModel };
  } catch (e) {
    return { ok: false, reason: "failed", message: e instanceof Error ? e.message : "AI request failed." };
  }
}

const HONESTY = `Only report what is actually visible or stated. If something can't be seen or read, use null with "low" confidence. Never guess a brand from style alone, never claim authenticity, never invent a size, material, model name or price. Mention every visible flaw.`;

export type Identification = {
  brand: Suggested; product_type: Suggested; style: Suggested; color: Suggested; pattern: Suggested; size: Suggested; material: Suggested;
  condition: Suggested<"new_with_tags" | "new_without_tags" | "like_new" | "good" | "fair" | "poor">; defects: Suggested;
  keywords: Suggested<string[]>; possible_product: Suggested;
};
export function identifyItem(photos: Img[]) {
  return call<Identification>(
    `You help a clothing reseller catalog items from photos. ${HONESTY} Reply with JSON only.`,
    `Look at these photos of one item. Return JSON with keys brand, product_type, style, color, pattern, size, material, condition, defects, keywords, possible_product. Each is {"value": ..., "confidence": "high"|"medium"|"low"}. "size" only if a size tag is readable. "material" only if a fabric tag is readable. "condition" is one of new_with_tags, new_without_tags, like_new, good, fair, poor. "keywords" value is an array of up to 10 search words.`,
    photos.slice(0, 8));
}

export type ListingDraft = { title: string; description: string; keywords: string[]; unverified: string[] };
export function draftListing(facts: Record<string, unknown>, channelName?: string | null) {
  return call<ListingDraft>(
    `You write honest resale listings. Use only the facts given. Do not add features, materials, measurements or claims that are not in the facts. State every listed defect plainly. No authenticity claims unless the facts include authenticity documentation. Reply with JSON only.`,
    `Write a listing${channelName ? ` for ${channelName}` : ""} from these confirmed facts:\n${JSON.stringify(facts, null, 2)}\nReturn JSON: {"title": string (max 80 characters, searchable, brand first), "description": string (short paragraphs, includes condition and defects and measurements if given), "keywords": string[], "unverified": string[] (any fact you were unsure how to state)}.`);
}

export type ReceiptExtract = {
  supplier: Suggested; purchase_date: Suggested; total_cents: Suggested<number>; merchandise_cents: Suggested<number>;
  shipping_cents: Suggested<number>; tax_cents: Suggested<number>; discount_cents: Suggested<number>; payment_method: Suggested;
  lines: { description: string; quantity: number | null; unit_price_cents: number | null; confidence: "high" | "medium" | "low" }[];
};
export function extractReceipt(file: Img) {
  return call<ReceiptExtract>(
    `You read purchase receipts and invoices for a bookkeeper. ${HONESTY} Amounts are integer cents. Dates are YYYY-MM-DD. Reply with JSON only.`,
    `Read this receipt. Return JSON with supplier, purchase_date, total_cents, merchandise_cents, shipping_cents, tax_cents, discount_cents, payment_method (each {"value","confidence"}) and "lines": [{"description","quantity","unit_price_cents","confidence"}]. Use null for anything not printed on the receipt.`,
    [file], 3000);
}
