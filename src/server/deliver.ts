// Delivering Heads Up notices outside the app: by email, and by push to an installed iPhone/iPad (or any browser with
// Web Push). Nothing is sent unless the owner switched that kind of notice on for that channel in Settings.
// Everything works with no provider configured: the screens then say "isn't connected yet" and nothing is queued.
//
// Guarantees:
//   - one delivery row per notice per channel (a unique key in the database), so a notice is never sent twice on a channel;
//   - sending is claimed in the database first (FOR UPDATE SKIP LOCKED), so concurrent callers never pick the same row;
//   - failures are retried with a growing delay, a fixed number of times, then marked failed.
// No Next.js imports here, so tests call these functions directly.
import { createCipheriv, createECDH, createHmac, randomBytes } from "crypto";
import { importJWK, SignJWT } from "jose";
import type { Tx } from "@/lib/db";
import { asService } from "@/lib/db";
import { env } from "@/lib/env";
import { UserError } from "@/server/core";
import { PREF_KEYS, PREF_LABEL, type PrefKey } from "@/server/notify";

export type Channel = "email" | "push";
export type Kinds = Record<PrefKey, boolean>;
export type DeliveryPrefs = {
  email: { to: string; since: string | null; kinds: Kinds };
  push: { since: string | null; kinds: Kinds };
};
type Runner = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
type Fetch = typeof fetch;
export type DeliverConfig = { resendKey: string; emailFrom: string; vapidPublicKey: string; vapidPrivateKey: string; vapidSubject: string; appUrl: string };
export type DeliverOptions = { fetch?: Fetch; config?: Partial<DeliverConfig>; limit?: number };

/** The double-selling warning. It is the one kind that is on by default for email, and it is always sent as urgent. */
export const URGENT_KIND: PrefKey = "sold_elsewhere";
export const MAX_ATTEMPTS = 5;
/** Minutes to wait before attempt 2, 3, 4, 5. */
export const BACKOFF_MINUTES = [1, 5, 30, 120];
const STALE_CLAIM_MINUTES = 10;
const MAX_AGE_HOURS = 24; // an alert older than this is no longer worth interrupting her for

const config = (o?: Partial<DeliverConfig>): DeliverConfig => ({
  resendKey: env.resendKey, emailFrom: env.emailFrom, vapidPublicKey: env.vapidPublicKey, vapidPrivateKey: env.vapidPrivateKey,
  vapidSubject: env.vapidSubject || (env.emailFrom ? `mailto:${addressOnly(env.emailFrom)}` : ""), appUrl: env.appUrl, ...o,
});
function addressOnly(from: string): string { const m = /<([^>]+)>/.exec(from); return (m ? m[1] : from).trim(); }
export const emailConnected = (c: Partial<DeliverConfig> = {}) => { const x = config(c); return !!(x.resendKey && x.emailFrom); };
export const pushConnected = (c: Partial<DeliverConfig> = {}) => { const x = config(c); return !!(x.vapidPublicKey && x.vapidPrivateKey && x.vapidSubject); };

// ---------- preferences ----------
// Stored where the in-app notice preferences live: settings key "notifications", as sub-objects "email" and "push" with a
// boolean per kind. A copy is kept under settings key "notification_delivery", because the in-app preferences screen
// rewrites the whole "notifications" value when saved and would otherwise drop these.

const isEmail = (s: unknown): s is string => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 200;
function readKinds(raw: unknown, defaults: Partial<Kinds>): Kinds {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return Object.fromEntries(PREF_KEYS.map((k) => [k, typeof o[k] === "boolean" ? (o[k] as boolean) : defaults[k] ?? false])) as Kinds;
}

export async function getDeliveryPrefs(tx: Tx): Promise<DeliveryPrefs> {
  const rows = await tx<{ key: string; value: Record<string, unknown> }[]>`select key, value from settings where key in ('notifications', 'notification_delivery')`;
  const main = rows.find((r) => r.key === "notifications")?.value ?? {}, copy = rows.find((r) => r.key === "notification_delivery")?.value ?? {};
  const e = ((main.email ?? copy.email) ?? {}) as Record<string, unknown>, p = ((main.push ?? copy.push) ?? {}) as Record<string, unknown>;
  return {
    // default: the urgent double-selling warning is ON for email (it only starts once an address is saved); everything else off
    email: { to: isEmail(e.to) ? e.to : "", since: typeof e.since === "string" ? e.since : null, kinds: readKinds(e, { [URGENT_KIND]: true }) },
    push: { since: typeof p.since === "string" ? p.since : null, kinds: readKinds(p, {}) },
  };
}

/** Owner or partner only (the settings table's own rules enforce it). Turning a channel on never sends older notices. */
export async function saveDeliveryPrefs(tx: Tx, a: { emailTo?: string; email?: Partial<Kinds>; push?: Partial<Kinds> }): Promise<DeliveryPrefs> {
  const cur = await getDeliveryPrefs(tx);
  let to = cur.email.to;
  if (a.emailTo !== undefined) {
    to = a.emailTo.trim().toLowerCase();
    if (to && !isEmail(to)) throw new UserError("Enter a full email address, or leave it empty to stop email alerts.");
  }
  const now = new Date().toISOString();
  const emailKinds = { ...cur.email.kinds, ...(a.email ?? {}) }, pushKinds = { ...cur.push.kinds, ...(a.push ?? {}) };
  const email = { ...emailKinds, to, since: to ? (cur.email.to === to && cur.email.since ? cur.email.since : now) : null };
  const push = { ...pushKinds, since: Object.values(pushKinds).some(Boolean) ? cur.push.since ?? now : null };
  const patch = tx.json({ email, push } as never);
  const r = await tx`insert into settings (key, value) values ('notifications', ${patch})
                     on conflict (key) do update set value = settings.value || excluded.value, updated_at = now() returning key`;
  if (!r.length) throw new UserError("Only the owner or a partner can change this.");
  await tx`insert into settings (key, value) values ('notification_delivery', ${patch})
           on conflict (key) do update set value = excluded.value, updated_at = now()`;
  return getDeliveryPrefs(tx);
}

// ---------- push subscriptions (each person manages their own devices; row level security enforces that) ----------

/** Only real push services, so a saved address can never point the server at something else. */
const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
export function isPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > 1000) return false;
  try { const u = new URL(endpoint); return u.protocol === "https:" && !u.username && PUSH_HOSTS.some((re) => re.test(u.hostname)); } catch { return false; }
}
const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

export type PushSubscriptionInput = { endpoint: string; keys: { p256dh: string; auth: string } };
export async function savePushSubscription(tx: Tx, userId: string, sub: PushSubscriptionInput, label?: string | null): Promise<void> {
  if (!isPushEndpoint(sub?.endpoint)) throw new UserError("This device's alert address wasn't recognized, so alerts can't be turned on here.");
  const p = typeof sub.keys?.p256dh === "string" ? unb64u(sub.keys.p256dh) : Buffer.alloc(0), a = typeof sub.keys?.auth === "string" ? unb64u(sub.keys.auth) : Buffer.alloc(0);
  if (p.length !== 65 || p[0] !== 4 || a.length !== 16) throw new UserError("This device sent incomplete alert details. Try turning alerts on again.");
  // an endpoint belongs to one device; if someone else used this device before, it becomes this person's
  await tx`delete from push_subscriptions where endpoint = ${sub.endpoint} and user_id = ${userId}`;
  const r = await tx`insert into push_subscriptions (user_id, endpoint, p256dh, auth, label) values (${userId}, ${sub.endpoint}, ${b64u(p)}, ${b64u(a)}, ${(label ?? "").slice(0, 80) || null})
                     on conflict (endpoint) do nothing returning id`;
  if (!r.length) throw new UserError("This device is already set up for alerts under another person's sign-in. Turn alerts off there first.");
}
export async function removePushSubscription(tx: Tx, userId: string, endpoint: string): Promise<number> {
  return (await tx`delete from push_subscriptions where endpoint = ${endpoint} and user_id = ${userId}`).count;
}
export async function listPushSubscriptions(tx: Tx, userId: string): Promise<{ id: string; label: string | null; created_at: Date; last_ok_at: Date | null; last_error: string | null }[]> {
  return tx`select id, label, created_at, last_ok_at, last_error from push_subscriptions where user_id = ${userId} order by created_at`;
}

// ---------- email: Resend's HTTP API with fetch ----------
// POST https://api.resend.com/emails, "Authorization: Bearer <key>", JSON body { from, to, subject, html, text }; a
// successful reply is { "id": "..." }. An "Idempotency-Key" header (up to 256 characters, remembered for 24 hours)
// makes a repeated request harmless. Source: https://resend.com/docs/api-reference/emails/send-email, read 2026-12-15.
// Built, not yet run: no Resend account has received one of these requests.

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
export type Mail = { to: string; subject: string; text: string; html?: string; idempotencyKey?: string };
export async function sendEmail(m: Mail, c: Pick<DeliverConfig, "resendKey" | "emailFrom">, f: Fetch = fetch): Promise<{ ok: true; id: string | null } | { ok: false; error: string; retry: boolean }> {
  if (!c.resendKey || !c.emailFrom) return { ok: false, error: "Email isn't connected yet.", retry: false };
  let res: Response;
  try {
    res = await f("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${c.resendKey}`, "Content-Type": "application/json", ...(m.idempotencyKey ? { "Idempotency-Key": m.idempotencyKey.slice(0, 256) } : {}) },
      body: JSON.stringify({ from: c.emailFrom, to: [m.to], subject: m.subject.slice(0, 200), text: m.text, ...(m.html ? { html: m.html } : {}) }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) { return { ok: false, error: `The email service couldn't be reached (${e instanceof Error ? e.name : "error"}).`, retry: true }; }
  if (res.ok) { const j = (await res.json().catch(() => ({}))) as { id?: string }; return { ok: true, id: j.id ?? null }; }
  const body = (await res.text().catch(() => "")).slice(0, 200);
  // 4xx other than "slow down" means the request itself is wrong (bad key, unverified sender): retrying cannot help
  return { ok: false, error: `The email service answered ${res.status}${body ? `: ${body}` : ""}`, retry: res.status === 429 || res.status >= 500 };
}

function noticeMail(n: NoticeRow, to: string, c: DeliverConfig): Mail {
  const link = c.appUrl && n.link && n.link.startsWith("/") ? `${c.appUrl}${n.link}` : c.appUrl || "";
  const urgent = n.urgent || n.kind === URGENT_KIND;
  const footer = `You're getting this because "${PREF_LABEL[n.kind as PrefKey]?.label ?? n.kind}" is switched on for email in Resale Studio (Settings, Alerts).`;
  const text = [n.title, n.body ?? "", link ? `Open it: ${link}` : "", "", footer].filter((l, i) => l !== "" || i === 3).join("\n");
  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:16px;color:#33302d"><p style="font-size:18px;margin:0 0 8px"><strong>${esc(n.title)}</strong></p>${n.body ? `<p style="margin:0 0 12px">${esc(n.body)}</p>` : ""}${link ? `<p style="margin:0 0 16px"><a href="${esc(link)}">Open Resale Studio</a></p>` : ""}<p style="font-size:13px;color:#6b655f;margin:0">${esc(footer)}</p></div>`;
  return { to, subject: `${urgent ? "Act now: " : ""}${n.title}`, text, html, idempotencyKey: `rs-notice-${n.id}-email` };
}

// ---------- push: Web Push with Node's own crypto ----------
// Message encryption is RFC 8291 ("aes128gcm" content coding from RFC 8188); the sender is identified with VAPID,
// RFC 8292 (an ES256-signed token: "Authorization: vapid t=<token>, k=<public key>"). tests/infra.test.ts checks the
// encryption against the worked example in RFC 8291 section 5 / appendix A, byte for byte, and checks the VAPID token's
// signature. Apple: Web Push works for a web app added to the Home Screen on iOS/iPadOS 16.4 or later, permission must
// be asked from a tap, and the push addresses are under *.push.apple.com
// (https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/, read 2026-12-15).
// Built, not yet run: no real push service or device has received one of these messages.

const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

/** RFC 8291: encrypt one message for one subscription. `fixed` exists only so the RFC's example can be reproduced in tests. */
export function encryptPush(plaintext: Buffer, p256dh: string, auth: string, fixed?: { salt: Buffer; privateKey: Buffer }): Buffer {
  const uaPublic = unb64u(p256dh), authSecret = unb64u(auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error("bad subscription keys");
  if (plaintext.length > 3900) throw new Error("push message too long");
  const ecdh = createECDH("prime256v1");
  if (fixed) ecdh.setPrivateKey(fixed.privateKey); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = fixed?.salt ?? randomBytes(16);
  // RFC 8291 section 3.4
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]); // 0x02: last record
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]); // RFC 8188 header, then the record
}

/** RFC 8292: the Authorization header value for one push service origin. */
export async function vapidAuthorization(endpoint: string, c: Pick<DeliverConfig, "vapidPublicKey" | "vapidPrivateKey" | "vapidSubject">, now = new Date()): Promise<string> {
  const pub = unb64u(c.vapidPublicKey), d = unb64u(c.vapidPrivateKey);
  if (pub.length !== 65 || pub[0] !== 4 || d.length !== 32) throw new Error("VAPID keys are not in the expected form (make them with scripts/gen-vapid.mjs)");
  if (!/^(mailto:|https:\/\/)/.test(c.vapidSubject)) throw new Error("VAPID_SUBJECT must start with mailto: or https://");
  const key = await importJWK({ kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: b64u(d) }, "ES256");
  const iat = Math.floor(now.getTime() / 1000);
  const token = await new SignJWT({ aud: new URL(endpoint).origin, exp: iat + 12 * 3600, sub: c.vapidSubject }).setProtectedHeader({ typ: "JWT", alg: "ES256" }).sign(key);
  return `vapid t=${token}, k=${c.vapidPublicKey}`;
}

export type PushResult = { ok: true } | { ok: false; error: string; gone: boolean; retry: boolean };
export async function sendPush(sub: { endpoint: string; p256dh: string; auth: string }, payload: { title: string; body?: string | null; url?: string | null; tag?: string }, c: DeliverConfig, o: { urgent?: boolean; fetch?: Fetch } = {}): Promise<PushResult> {
  if (!pushConnected(c)) return { ok: false, error: "Phone alerts aren't connected yet.", gone: false, retry: false };
  if (!isPushEndpoint(sub.endpoint)) return { ok: false, error: "Not a push service address.", gone: true, retry: false };
  let res: Response;
  try {
    const json = JSON.stringify({ title: payload.title.slice(0, 120), body: (payload.body ?? "").slice(0, 400), url: payload.url && payload.url.startsWith("/") ? payload.url : "/", tag: payload.tag ?? "resale-studio" });
    const body = encryptPush(Buffer.from(json, "utf8"), sub.p256dh, sub.auth);
    res = await (o.fetch ?? fetch)(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: await vapidAuthorization(sub.endpoint, c), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
        TTL: String(o.urgent ? 6 * 3600 : 12 * 3600), Urgency: o.urgent ? "high" : "normal",
        ...(payload.tag ? { Topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) } : {}),
      },
      body: new Uint8Array(body), signal: AbortSignal.timeout(8000),
    });
  } catch (e) { return { ok: false, error: `The push service couldn't be reached (${e instanceof Error ? e.message.slice(0, 120) : "error"}).`, gone: false, retry: true }; }
  if (res.status >= 200 && res.status < 300) return { ok: true };
  const gone = res.status === 404 || res.status === 410; // the device unsubscribed or the app was removed
  return { ok: false, error: `The push service answered ${res.status}.`, gone, retry: res.status === 429 || res.status >= 500 };
}

// ---------- the queue ----------

type NoticeRow = { id: string; kind: string; title: string; body: string | null; link: string | null; urgent: boolean; created_at: Date };
type Claimed = { id: number; notification_id: string; channel: Channel; attempts: number };
export type DeliverResult = { queued: number; sent: number; retrying: number; failed: number; channels: Channel[] };

function asRunner(db: Tx | Runner | undefined): Runner {
  if (!db) return asService;
  // a transaction object is also callable, so tell them apart by a method only a transaction has
  if (typeof (db as unknown as { savepoint?: unknown }).savepoint === "function") return (fn) => fn(db as Tx);
  return db as Runner;
}

/**
 * Send what is due. Pass nothing (uses the privileged connection, each step in its own short transaction: best for
 * concurrency), a runner such as `asService`, or an open transaction (everything then happens inside it).
 * Safe to call from several places at once and as often as you like.
 */
export async function deliverPending(db?: Tx | Runner, o: DeliverOptions = {}): Promise<DeliverResult> {
  const run = asRunner(db), c = config(o.config), f = o.fetch ?? fetch;
  const out: DeliverResult = { queued: 0, sent: 0, retrying: 0, failed: 0, channels: [] };
  const can: Record<Channel, boolean> = { email: emailConnected(c), push: pushConnected(c) };
  if (!can.email && !can.push) return out;
  const prefs = await run((tx) => getDeliveryPrefs(tx));
  if (!prefs.email.to || !prefs.email.since) can.email = false;
  if (!prefs.push.since) can.push = false;

  // 1. queue: one row per notice per channel for kinds that are switched on, created after the channel was switched on
  for (const ch of ["email", "push"] as Channel[]) {
    if (!can[ch]) continue;
    const kinds = PREF_KEYS.filter((k) => prefs[ch].kinds[k]);
    if (!kinds.length) { can[ch] = false; continue; }
    out.channels.push(ch);
    const since = new Date(prefs[ch].since!);
    out.queued += (await run((tx) => tx`
      insert into notification_deliveries (notification_id, channel)
      select n.id, ${ch} from notifications n
      where n.kind in ${tx(kinds)} and n.created_at >= ${since} and n.created_at > now() - make_interval(hours => ${MAX_AGE_HOURS})
      on conflict (notification_id, channel) do nothing`)).count;
  }
  if (!out.channels.length) return out;

  // 2. claim. A push that was interrupted mid-send is not retried (it may have arrived); an email is, because the
  //    email service ignores a repeat with the same idempotency key.
  const claimed = await run(async (tx) => {
    await tx`update notification_deliveries set status = 'failed', last_error = 'Interrupted while sending. Not retried, so it cannot arrive twice.'
             where channel = 'push' and status = 'sending' and claimed_at < now() - make_interval(mins => ${STALE_CLAIM_MINUTES})`;
    return tx<Claimed[]>`
      update notification_deliveries d set status = 'sending', claimed_at = now(), attempts = d.attempts + 1
      where d.id in (
        select x.id from notification_deliveries x join notifications n on n.id = x.notification_id
        where x.channel in ${tx(out.channels)}
          and ((x.status = 'pending' and x.next_attempt_at <= now()) or (x.status = 'sending' and x.claimed_at < now() - make_interval(mins => ${STALE_CLAIM_MINUTES})))
        order by (n.urgent or n.kind = ${URGENT_KIND}) desc, x.id
        limit ${o.limit ?? 20} for update of x skip locked)
      returning d.id, d.notification_id, d.channel, d.attempts`;
  });
  if (!claimed.length) return out;

  const notices = new Map((await run((tx) => tx<NoticeRow[]>`select id, kind, title, body, link, urgent, created_at from notifications where id in ${tx(claimed.map((x) => x.notification_id))}`)).map((n) => [n.id, n]));
  const subs = claimed.some((x) => x.channel === "push")
    ? await run((tx) => tx<{ id: string; endpoint: string; p256dh: string; auth: string }[]>`
        select s.id, s.endpoint, s.p256dh, s.auth from push_subscriptions s join profiles p on p.user_id = s.user_id
        where p.active and p.role in ('owner', 'partner') and (p.expires_on is null or p.expires_on >= app.today())`)
    : [];

  // 3. send (outside any claim transaction), then 4. record
  for (const d of claimed) {
    const n = notices.get(d.notification_id);
    let ok = false, retry = false, error = "";
    if (!n) { error = "The notice no longer exists."; }
    else if (Date.now() - new Date(n.created_at).getTime() > MAX_AGE_HOURS * 3600000) { error = "Too old to be worth sending."; }
    else if (d.channel === "email") {
      const r = await sendEmail(noticeMail(n, prefs.email.to, c), c, f);
      ok = r.ok; if (!r.ok) { error = r.error; retry = r.retry; }
    } else {
      if (!subs.length) { error = "No phone or tablet has alerts turned on."; }
      const urgent = !!n && (n.urgent || n.kind === URGENT_KIND);
      for (const s of subs) {
        const r = await sendPush(s, { title: n.title, body: n.body, url: n.link, tag: `n-${n.id}` }, c, { urgent, fetch: f });
        if (r.ok) { ok = true; await run((tx) => tx`update push_subscriptions set last_ok_at = now(), last_error = null where id = ${s.id}`); }
        else {
          error = r.error; retry = retry || r.retry;
          if (r.gone) await run((tx) => tx`delete from push_subscriptions where id = ${s.id}`);
          else await run((tx) => tx`update push_subscriptions set last_error = ${r.error} where id = ${s.id}`);
        }
      }
      if (ok) retry = false; // it reached at least one device: sending again would repeat it there
    }
    if (ok) {
      await run((tx) => tx`update notification_deliveries set status = 'sent', sent_at = now(), last_error = null where id = ${d.id}`);
      out.sent++;
    } else if (retry && d.attempts < MAX_ATTEMPTS) {
      const wait = BACKOFF_MINUTES[Math.min(d.attempts - 1, BACKOFF_MINUTES.length - 1)];
      await run((tx) => tx`update notification_deliveries set status = 'pending', next_attempt_at = now() + make_interval(mins => ${wait}), last_error = ${error.slice(0, 300)} where id = ${d.id}`);
      out.retrying++;
    } else {
      await run((tx) => tx`update notification_deliveries set status = 'failed', last_error = ${error.slice(0, 300)} where id = ${d.id}`);
      out.failed++;
    }
  }
  return out;
}

const g = globalThis as unknown as { __rsDeliverAt?: number };
/**
 * The cheap check for "after every page load": does nothing at all unless a channel is connected, and then runs at
 * most once every 30 seconds per server instance. Never throws.
 */
export async function deliverIfDue(minGapMs = 30000): Promise<DeliverResult | null> {
  if (!emailConnected() && !pushConnected()) return null;
  const now = Date.now();
  if (g.__rsDeliverAt && now - g.__rsDeliverAt < minGapMs) return null;
  g.__rsDeliverAt = now;
  try { return await deliverPending(); } catch (e) { console.error("notice delivery failed:", e instanceof Error ? e.message : e); return null; }
}

/** Urgent notices that should have gone out and have not (waiting, stuck or failed) in the last two days. For the health check. */
export async function undeliveredUrgent(tx: Tx): Promise<number> {
  return (await tx`
    select count(*)::int as n from notification_deliveries d join notifications n on n.id = d.notification_id
    where (n.urgent or n.kind = ${URGENT_KIND}) and d.status <> 'sent' and d.created_at > now() - interval '48 hours'
      and (d.status = 'failed' or d.created_at < now() - interval '15 minutes')`)[0].n as number;
}

export type DeliveryLine = { id: number; channel: Channel; status: string; attempts: number; last_error: string | null; sent_at: Date | null; created_at: Date; title: string };
export async function recentDeliveries(tx: Tx, limit = 15): Promise<DeliveryLine[]> {
  return tx<DeliveryLine[]>`select d.id, d.channel, d.status, d.attempts, d.last_error, d.sent_at, d.created_at, n.title
                            from notification_deliveries d join notifications n on n.id = d.notification_id order by d.id desc limit ${limit}`;
}

/** "Send me a test": goes straight out, is not a notice, and reports exactly what the service answered. */
export async function sendTest(tx: Tx, userId: string, channel: Channel, o: DeliverOptions = {}): Promise<string> {
  const c = config(o.config), f = o.fetch ?? fetch;
  if (channel === "email") {
    if (!emailConnected(c)) throw new UserError("Email isn't connected yet. Whoever looks after the site sets RESEND_API_KEY and EMAIL_FROM.");
    const to = (await getDeliveryPrefs(tx)).email.to;
    if (!to) throw new UserError("Save the email address for alerts first.");
    const r = await sendEmail({ to, subject: "Test from Resale Studio", text: "This is a test. Email alerts from Resale Studio can reach this address.\n\nNothing needs doing." }, c, f);
    if (!r.ok) throw new UserError(`The test email wasn't accepted. ${r.error}`);
    return `Sent to ${to}. It can take a minute to arrive; check the spam folder too.`;
  }
  if (!pushConnected(c)) throw new UserError("Phone alerts aren't connected yet. Whoever looks after the site sets the VAPID keys.");
  const subs = await tx<{ id: string; endpoint: string; p256dh: string; auth: string }[]>`select id, endpoint, p256dh, auth from push_subscriptions where user_id = ${userId}`;
  if (!subs.length) throw new UserError("Alerts aren't turned on for any of your devices yet. Turn them on from this device first.");
  let ok = 0; let last = "";
  for (const s of subs) {
    const r = await sendPush(s, { title: "Test from Resale Studio", body: "Alerts can reach this device.", url: "/settings/alerts", tag: "test" }, c, { fetch: f });
    if (r.ok) { ok++; await tx`update push_subscriptions set last_ok_at = now(), last_error = null where id = ${s.id}`; }
    else { last = r.error; if (r.gone) await tx`delete from push_subscriptions where id = ${s.id}`; else await tx`update push_subscriptions set last_error = ${r.error} where id = ${s.id}`; }
  }
  if (!ok) throw new UserError(`The test alert wasn't accepted. ${last}`);
  return `Sent to ${ok} of your ${subs.length === 1 ? "device" : `${subs.length} devices`}. It should appear in a few seconds.`;
}
