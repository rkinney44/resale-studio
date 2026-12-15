// AI assistance. Runs on the server only, so the API key never reaches a browser.
// Everything it returns is a suggestion with a confidence level; a person confirms before anything is saved as fact.
// If no key is configured, callers get { ok: false, reason: "not_configured" } and the app falls back to manual entry.
// A failure of any kind (no key, limit reached, service down, slow, or an answer that isn't the expected shape) comes back
// as { ok: false, ... }. These functions never throw, so intake, sales and fulfillment carry on by hand.
//
// Request shape checked against the provider's documentation on 2026-12-15:
//   https://platform.claude.com/docs/en/api/messages/create   (POST /v1/messages; body: model, max_tokens, system, messages;
//                                                              answer: content[], stop_reason, usage.input_tokens / output_tokens)
//   https://platform.claude.com/docs/en/api/overview          (headers: Authorization: Bearer <key>, anthropic-version, content-type)
//   https://platform.claude.com/docs/en/build-with-claude/vision       (image block; JPEG, PNG, GIF, WebP only: HEIC is not accepted)
//   https://platform.claude.com/docs/en/build-with-claude/pdf-support  (document block for PDFs)
//   https://platform.claude.com/docs/en/api/errors            (429 / 5xx / 529 overloaded; retry-after and x-should-retry)
// STATUS: Built, not yet run. No key exists in the build environment, so no real request has ever been sent.
// The model is never written into the code: it is the AI_MODEL setting.
import { z } from "zod";
import { asService } from "@/lib/db";
import { checkAiLimits, recordAiUsage, type AiKind } from "@/server/ai-usage";

export type Confidence = "high" | "medium" | "low";
export type Suggested<T = string> = { value: T | null; confidence: Confidence };
export type AiResult<T> =
  | { ok: true; data: T; model: string }
  | { ok: false; reason: "not_configured" | "failed"; message: string;
      /** true when the owner's daily or monthly limit stopped the request before it was sent */
      limited?: boolean };
export type AiOptions = { userId?: string | null };

// Read when called (not when the file loads) so a changed setting takes effect without a rebuild.
function cfg() {
  const n = (v: string | undefined, d: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : d; };
  return {
    key: process.env.ANTHROPIC_API_KEY ?? "", model: process.env.AI_MODEL ?? "",
    baseUrl: (process.env.AI_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, ""),
    version: process.env.AI_API_VERSION || "2026-10-21",
    timeoutMs: n(process.env.AI_TIMEOUT_MS, 45_000),     // one attempt
    budgetMs: n(process.env.AI_TOTAL_BUDGET_MS, 55_000), // all attempts together: a person is waiting on the screen
    attempts: Math.round(n(process.env.AI_MAX_ATTEMPTS, 3)),
    retryBaseMs: n(process.env.AI_RETRY_BASE_MS, 800),
  };
}
export function aiConfigured() { const c = cfg(); return !!c.key && !!c.model; }
/** What the AI page shows. Never includes the key. */
export function aiStatus() { const c = cfg(); return { configured: !!c.key && !!c.model, hasKey: !!c.key, model: c.model || null, apiVersion: c.version, customEndpoint: c.baseUrl !== "https://api.anthropic.com" }; }

export const NOT_CONFIGURED = "AI help isn't set up yet. Add ANTHROPIC_API_KEY and AI_MODEL in the hosting settings.";

type Img = { data: Buffer | Uint8Array; mime: string };
type Outcome = "ok" | "http_error" | "timeout" | "network" | "invalid_answer" | "refused" | "cut_short";
type Sent =
  | { ok: true; text: string; inputTokens: number; outputTokens: number; attempts: number; ms: number; status: number }
  | { ok: false; outcome: Exclude<Outcome, "ok">; message: string; status: number | null; attempts: number; ms: number; inputTokens: number | null; outputTokens: number | null };

// The part of the provider's answer this app relies on. Anything else in it is ignored.
const Reply = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  stop_reason: z.string().nullable().optional(),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRY_STATUS = (s: number) => s === 408 || s === 409 || s === 429 || s >= 500;

/** One logical request with retries. Retries: no answer, timeout, 408, 409, 429 and every 5xx (529 = overloaded). Never retries a 4xx that says the request itself is wrong. */
async function send(body: Record<string, unknown>): Promise<Sent> {
  const c = cfg();
  const started = Date.now();
  let attempt = 0;
  let last: Extract<Sent, { ok: false }> = { ok: false, outcome: "network", message: "The AI service couldn't be reached.", status: null, attempts: 0, ms: 0, inputTokens: null, outputTokens: null };
  while (attempt < c.attempts) {
    attempt++;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), c.timeoutMs);
    let retryAfterMs: number | null = null, retry = false;
    try {
      const res = await fetch(`${c.baseUrl}/v1/messages`, {
        method: "POST", signal: ctl.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${c.key}`, "anthropic-version": c.version },
        body: JSON.stringify(body),
      });
      const raw = await res.text();
      if (!res.ok) {
        let type = "", detail = "";
        try { const j = JSON.parse(raw) as { error?: { type?: string; message?: string } }; type = j.error?.type ?? ""; detail = j.error?.message ?? ""; } catch { /* not JSON */ }
        last = { ...last, outcome: "http_error", status: res.status, message: `The AI service answered ${res.status}${type ? ` (${type})` : ""}${detail ? `: ${detail.slice(0, 200)}` : ""}.` };
        const hint = res.headers.get("x-should-retry");
        retry = hint === "true" || (hint !== "false" && RETRY_STATUS(res.status));
        const ra = Number(res.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
      } else {
        let json: unknown;
        try { json = JSON.parse(raw); } catch { clearTimeout(timer); return { ...last, outcome: "invalid_answer", status: res.status, message: "The AI service's answer wasn't readable.", attempts: attempt, ms: Date.now() - started }; }
        const reply = Reply.safeParse(json);
        clearTimeout(timer);
        if (!reply.success) return { ...last, outcome: "invalid_answer", status: res.status, message: "The AI service's answer wasn't in the expected form.", attempts: attempt, ms: Date.now() - started };
        const usage = { inputTokens: reply.data.usage.input_tokens, outputTokens: reply.data.usage.output_tokens };
        const base = { status: res.status, attempts: attempt, ms: Date.now() - started, ...usage };
        if (reply.data.stop_reason === "refusal") return { ok: false, outcome: "refused", message: "The AI declined to answer this one.", ...base };
        if (reply.data.stop_reason === "max_tokens") return { ok: false, outcome: "cut_short", message: "The AI's answer was cut off before it finished.", ...base };
        const text = reply.data.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
        return { ok: true, text, ...base };
      }
    } catch (e) {
      const timedOut = ctl.signal.aborted;
      last = { ...last, outcome: timedOut ? "timeout" : "network", status: null, message: timedOut ? "The AI service took too long to answer." : `The AI service couldn't be reached${e instanceof Error && e.message ? ` (${e.message.slice(0, 120)})` : ""}.` };
      retry = true;
    } finally { clearTimeout(timer); }
    if (!retry || attempt >= c.attempts) break;
    const backoff = retryAfterMs ?? c.retryBaseMs * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5);
    if (Date.now() - started + backoff + 1000 > c.budgetMs) break; // no time left for another try while someone waits
    await sleep(backoff);
  }
  return { ...last, attempts: attempt, ms: Date.now() - started };
}

/** Pull the JSON object out of the answer text (the model may wrap it in a code fence or a sentence). */
function jsonFrom(text: string): unknown {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in the answer");
  return JSON.parse(text.slice(start, end + 1));
}

type Ask = { kind: AiKind; system?: string; user: string; images?: Img[]; maxTokens: number };

/** Limits, the request, the usage record. Returns the raw text; `structured` adds strict validation on top. */
async function ask(a: Ask): Promise<{ sent: Sent; model: string } | Extract<AiResult<never>, { ok: false }>> {
  const c = cfg();
  if (!c.key || !c.model) return { ok: false, reason: "not_configured", message: NOT_CONFIGURED };
  // Bookkeeping uses the server's own database access: limits must hold whichever team member's action asked,
  // and usage rows must not be writable by a signed-in user.
  try {
    const gate = await asService((tx) => checkAiLimits(tx));
    if (!gate.allowed) return { ok: false, reason: "failed", limited: true, message: gate.message };
  } catch { return { ok: false, reason: "failed", message: "The AI limits couldn't be checked just now, so nothing was sent. Manual entry still works." }; }
  const content: unknown[] = (a.images ?? []).map((i) => i.mime === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from(i.data).toString("base64") } }
    : { type: "image", source: { type: "base64", media_type: i.mime, data: Buffer.from(i.data).toString("base64") } });
  content.push({ type: "text", text: a.user });
  const sent = await send({ model: c.model, max_tokens: a.maxTokens, ...(a.system ? { system: a.system } : {}), messages: [{ role: "user", content }] });
  return { sent, model: c.model };
}
async function record(kind: AiKind, model: string, sent: Sent, outcome: Outcome, message: string | null, opts: AiOptions) {
  try {
    await asService((tx) => recordAiUsage(tx, { kind, model, ok: outcome === "ok", outcome, httpStatus: sent.status, attempts: sent.attempts, durationMs: sent.ms, inputTokens: sent.inputTokens, outputTokens: sent.outputTokens, message, userId: opts.userId ?? null }));
  } catch (e) { console.error("AI usage could not be recorded:", e instanceof Error ? e.message : e); }
}

/** Ask for JSON and accept it only if it matches the schema exactly. A malformed answer is reported, never patched up and used. */
async function structured<S extends z.ZodType>(a: Ask, schema: S, opts: AiOptions): Promise<AiResult<z.infer<S>>> {
  try {
    const r = await ask(a);
    if ("ok" in r) return r;
    const { sent, model } = r;
    if (!sent.ok) { await record(a.kind, model, sent, sent.outcome, sent.message, opts); return { ok: false, reason: "failed", message: sent.message }; }
    let parsed: unknown;
    try { parsed = jsonFrom(sent.text); }
    catch { await record(a.kind, model, sent, "invalid_answer", "not JSON", opts); return { ok: false, reason: "failed", message: "The AI's answer wasn't readable, so it was set aside." }; }
    const checked = schema.safeParse(parsed);
    if (!checked.success) {
      const why = checked.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ");
      await record(a.kind, model, sent, "invalid_answer", why, opts);
      return { ok: false, reason: "failed", message: "The AI's answer wasn't in the expected form, so it was set aside." };
    }
    await record(a.kind, model, sent, "ok", null, opts);
    return { ok: true, data: checked.data, model };
  } catch (e) {
    return { ok: false, reason: "failed", message: e instanceof Error ? e.message : "AI request failed." };
  }
}

// ---------- what a valid answer looks like ----------

const conf = z.enum(["high", "medium", "low"]);
const text = z.string().trim().max(400).transform((v) => v || null);
/** {value, confidence}. A field the model left out or set to null means "couldn't tell": null with low confidence. Wrong types are rejected. */
const suggested = <V extends z.ZodType>(value: V) => z.preprocess((v) => v ?? { value: null, confidence: "low" }, z.object({ value: value.nullable(), confidence: conf }));
const cents = z.number().int().nonnegative().max(100_000_000);

export const CONDITION_VALUES = ["new_with_tags", "new_without_tags", "like_new", "good", "fair", "poor", "for_parts"] as const;
export const IdentificationSchema = z.object({
  brand: suggested(text), product_type: suggested(text), subcategory: suggested(text), style: suggested(text), color: suggested(text), pattern: suggested(text),
  size: suggested(text), material: suggested(text), condition: suggested(z.enum(CONDITION_VALUES)), defects: suggested(z.string().trim().max(1000).transform((v) => v || null)),
  keywords: suggested(z.array(z.string().trim().min(1).max(60)).max(20)), possible_product: suggested(text),
});
export type Identification = z.infer<typeof IdentificationSchema>;

export const ListingDraftSchema = z.object({
  title: z.string().trim().min(1).max(200), description: z.string().trim().min(1).max(6000),
  keywords: z.array(z.string().trim().min(1).max(60)).max(30).default([]), unverified: z.array(z.string().trim().max(300)).max(30).default([]),
  /** how sure the AI is that each part says only what the facts support. Missing means low. */
  confidence: z.preprocess((v) => v ?? {}, z.object({ title: conf.default("low"), description: conf.default("low"), keywords: conf.default("low") })),
});
export type ListingDraft = z.infer<typeof ListingDraftSchema>;

export const ReceiptSchema = z.object({
  supplier: suggested(text), purchase_date: suggested(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)), total_cents: suggested(cents), merchandise_cents: suggested(cents),
  shipping_cents: suggested(cents), tax_cents: suggested(cents), discount_cents: suggested(cents), payment_method: suggested(text),
  lines: z.array(z.object({ description: z.string().trim().max(400), quantity: z.number().nonnegative().nullable(), unit_price_cents: cents.nullable(), confidence: conf })).max(300).default([]),
});
export type ReceiptExtract = z.infer<typeof ReceiptSchema>;

// ---------- the three jobs ----------

const HONESTY = `Only report what is actually visible or stated. If something can't be seen or read, use null with "low" confidence. Never guess a brand from style alone, never claim authenticity, never invent a size, material, model name, measurement or price. Mention every visible flaw.`;

export function identifyItem(photos: Img[], opts: AiOptions = {}) {
  return structured({
    kind: "identify", maxTokens: 1500, images: photos.slice(0, 8),
    system: `You help a clothing reseller catalog items from photos. ${HONESTY} Reply with JSON only.`,
    user: `Look at these photos of one item. Return JSON with keys brand, product_type, subcategory, style, color, pattern, size, material, condition, defects, keywords, possible_product. Each is {"value": ..., "confidence": "high"|"medium"|"low"}.
Read the labels first. "brand" comes from a brand label, tag or printed logo you can actually read: copy the name exactly as printed and use "high" only when the text is clearly legible; if no brand text is readable use null. "size" is the text printed on the size tag exactly as written (for example "M", "8", "32x30", "EU 38"), only if a size tag is readable. "material" only if a fabric or care tag is readable, copied as printed.
"product_type" is the general category a marketplace would file it under (for example Dresses, Jeans, Sneakers, Handbags). "subcategory" is the more specific kind within that (for example Midi wrap dress, High-rise skinny), or null.
"condition" is a suggestion from what the photos show, one of new_with_tags (tags visibly attached), new_without_tags, like_new, good, fair, poor, for_parts; photos can hide wear, so never use "high" confidence for condition unless tags are visibly attached. "defects" lists every flaw you can see, or null if none are visible (that is not a promise there are none).
"keywords" value is an array of up to 10 search words buyers would type, taken only from what is visible.`,
  }, IdentificationSchema, opts);
}

export function draftListing(facts: Record<string, unknown>, channelName?: string | null, opts: AiOptions = {}) {
  return structured({
    kind: "listing", maxTokens: 1500,
    system: `You write honest resale listings. Use only the facts given. Do not add features, materials, measurements or claims that are not in the facts. State every listed defect plainly. No authenticity claims unless the facts include authenticity documentation. Reply with JSON only.`,
    user: `Write a listing${channelName ? ` for ${channelName}` : ""} from these confirmed facts:\n${JSON.stringify(facts, null, 2)}\nReturn JSON: {"title": string (max 80 characters, searchable, brand first), "description": string (short paragraphs, includes condition and defects and measurements if given), "keywords": string[], "unverified": string[] (any fact you were unsure how to state), "confidence": {"title": "high"|"medium"|"low", "description": "high"|"medium"|"low", "keywords": "high"|"medium"|"low"} (how sure you are that each part says only what the facts support; use "low" when the facts were thin)}.`,
  }, ListingDraftSchema, opts);
}

export function extractReceipt(file: Img, opts: AiOptions = {}) {
  return structured({
    kind: "receipt", maxTokens: 3000, images: [file],
    system: `You read purchase receipts and invoices for a bookkeeper. ${HONESTY} Amounts are integer cents. Dates are YYYY-MM-DD. Reply with JSON only.`,
    user: `Read this receipt. Return JSON with supplier, purchase_date, total_cents, merchandise_cents, shipping_cents, tax_cents, discount_cents, payment_method (each {"value","confidence"}) and "lines": [{"description","quantity","unit_price_cents","confidence"}]. Use null for anything not printed on the receipt.`,
  }, ReceiptSchema, opts);
}

// ---------- reading any bookkeeping document ("Add from a file") ----------

export const DOC_TYPES = ["purchase_receipt", "expense_receipt", "sales_report", "payout_statement", "refund", "sales_tax_payment", "owner_money", "other"] as const;
export type DocType = (typeof DOC_TYPES)[number];
export const TXN_KINDS = ["purchase", "expense", "sale", "refund", "payout", "owner_money", "tax_payment", "other"] as const;
export type TxnKind = (typeof TXN_KINDS)[number];
const TxnSchema = z.object({
  kind: z.preprocess((v) => (typeof v === "string" && (TXN_KINDS as readonly string[]).includes(v) ? v : "other"), z.enum(TXN_KINDS)),
  date: suggested(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)), counterparty: suggested(text),
  total_cents: suggested(cents), merchandise_cents: suggested(cents), shipping_cents: suggested(cents), tax_cents: suggested(cents),
  fees_cents: suggested(cents), discount_cents: suggested(cents),
  /** true only when the fee amount is printed on the document itself (never worked out) */
  fees_printed: z.boolean().nullable().default(false).transform((v) => v === true),
  order_number: suggested(text), item_number: suggested(text), item_title: suggested(text), payment_method: suggested(text),
  /** owner money only: money she put in, or took out */
  direction: suggested(z.enum(["in", "out"])),
  lines: z.array(z.object({ description: z.string().trim().max(400), quantity: z.number().nonnegative().nullable(), unit_price_cents: cents.nullable(), confidence: conf })).max(300).default([]),
});
export const DocumentSchema = z.object({
  doc_type: suggested(z.enum(DOC_TYPES)),
  transactions: z.array(TxnSchema).max(50).default([]),
  /** what the AI could not read, in a few words (blurry, cut off, handwriting ...) */
  unreadable: z.string().trim().max(500).nullable().optional().transform((v) => v || null),
});
export type DocumentExtract = z.infer<typeof DocumentSchema>;
export type DocumentTxn = z.infer<typeof TxnSchema>;

/**
 * Read a photo, PDF or plain text of any money document: what kind of document it is, and every transaction on it.
 * Same honesty rules and limits as receipts. Anything not printed comes back null, never worked out or guessed.
 */
export function readDocument(file: Img | { text: string }, opts: AiOptions = {}) {
  const isText = "text" in file;
  return structured({
    kind: "document", maxTokens: 6000, images: isText ? [] : [file],
    system: `You read bookkeeping documents for a one-person clothing resale business. ${HONESTY} Amounts are integer cents, always positive. Dates are YYYY-MM-DD. Never add up, subtract or estimate an amount yourself: copy only amounts that are printed. Reply with JSON only.`,
    user: `${isText ? `This is the text of a document:\n"""\n${file.text.slice(0, 20000)}\n"""\n` : ""}Say what this document is and list every money transaction on it.
Return JSON: {"doc_type": {"value": one of ${DOC_TYPES.map((d) => `"${d}"`).join(", ")}, "confidence": "high"|"medium"|"low"},
 "transactions": [ {"kind": one of ${TXN_KINDS.map((d) => `"${d}"`).join(", ")},
   "date", "counterparty" (store, supplier, marketplace or bank as printed), "total_cents", "merchandise_cents", "shipping_cents", "tax_cents", "fees_cents", "discount_cents",
   "order_number", "item_number" (a code like ITM-000123 if printed), "item_title", "payment_method", "direction" ("in" or "out", owner money only)
   (each of those {"value": ..., "confidence": "high"|"medium"|"low"}),
   "fees_printed": true only if a fee amount is printed on the document,
   "lines": [{"description","quantity","unit_price_cents","confidence"}] } ],
 "unreadable": a few words about anything you could not read, or null}.
"purchase" is stock bought to resell. "expense" is a business cost that is not stock (packaging, supplies, software, ads). "sale" is something she sold. "payout" is money a marketplace or processor sent to her bank.
One receipt is usually one transaction. A sales report or statement can have many: list each one. Use null for anything not printed.`,
  }, DocumentSchema, opts);
}

/** Map spreadsheet columns to one of the app's importers. Only the header row and a few sample rows are ever sent. */
export const SHEET_ROUTES = ["whatnot_report", "bank_lines", "inventory", "purchases", "sales", "none"] as const;
export const SheetGuessSchema = z.object({
  route: suggested(z.enum(SHEET_ROUTES)),
  reason: z.string().trim().max(300).nullable().optional().transform((v) => v || null),
});
export type SheetGuess = z.infer<typeof SheetGuessSchema>;
export function guessSpreadsheet(headers: string[], sample: string[][], opts: AiOptions = {}) {
  const table = [headers, ...sample.slice(0, 5)].map((r) => r.map((c) => String(c ?? "").slice(0, 60)).join(" | ")).join("\n");
  return structured({
    kind: "document", maxTokens: 400,
    system: `You sort spreadsheets for a bookkeeping app. ${HONESTY} Reply with JSON only.`,
    user: `Here are the column names and first rows of a spreadsheet:\n${table}\nWhich of these is it? "whatnot_report" (a Whatnot sales or financial report), "bank_lines" (a bank or credit card statement: date, description, amount), "inventory" (a list of items owned), "purchases" (stock purchases: supplier, date, cost), "sales" (items sold: item number, date, price), or "none" if it is none of these or you can't tell.
Return JSON: {"route": {"value": ..., "confidence": "high"|"medium"|"low"}, "reason": a short reason}.`,
  }, SheetGuessSchema, opts);
}

export type AiTestResult =
  | { ok: true; model: string; reply: string; inputTokens: number; outputTokens: number; ms: number; attempts: number }
  | { ok: false; reason: "not_configured" | "failed"; message: string; status?: number | null; ms?: number; attempts?: number; limited?: boolean };
/** "Test AI now": one tiny text request, and the real outcome. It counts toward the limits like any other request. */
export async function testAi(opts: AiOptions = {}): Promise<AiTestResult> {
  try {
    const r = await ask({ kind: "test", maxTokens: 20, user: "Reply with the single word: ready" });
    if ("ok" in r) return r;
    const { sent, model } = r;
    if (!sent.ok) { await record("test", model, sent, sent.outcome, sent.message, opts); return { ok: false, reason: "failed", message: sent.message, status: sent.status, ms: sent.ms, attempts: sent.attempts }; }
    await record("test", model, sent, "ok", null, opts);
    return { ok: true, model, reply: sent.text.trim().slice(0, 80), inputTokens: sent.inputTokens, outputTokens: sent.outputTokens, ms: sent.ms, attempts: sent.attempts };
  } catch (e) { return { ok: false, reason: "failed", message: e instanceof Error ? e.message : "AI request failed." }; }
}
