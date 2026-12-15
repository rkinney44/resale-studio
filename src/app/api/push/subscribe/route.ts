// Saves or removes this device's push subscription for the signed-in person. Used by the Alerts screen in Settings.
import { getCtx } from "@/lib/auth";
import { UserError } from "@/server/core";
import { removePushSubscription, savePushSubscription, saveDeliveryPrefs, getDeliveryPrefs, URGENT_KIND, type PushSubscriptionInput } from "@/server/deliver";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

async function body(req: Request): Promise<Record<string, unknown> | null> {
  const raw = await req.text();
  if (raw.length > 4096) return null;
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
}

export async function POST(req: Request) {
  const ctx = await getCtx();
  if (!ctx) return Response.json({ ok: false, error: "Not signed in." }, { status: 401, headers });
  if (!ctx.isAdmin) return Response.json({ ok: false, error: "Alerts are for the owner and partners." }, { status: 403, headers });
  const b = await body(req);
  if (!b) return Response.json({ ok: false, error: "That didn't look right. Try again." }, { status: 400, headers });
  try {
    await ctx.db(async (tx) => {
      await savePushSubscription(tx, ctx.userId, b.subscription as PushSubscriptionInput, typeof b.label === "string" ? b.label : null);
      // first device ever: switch the urgent double-selling warning on for phone alerts, since she just asked for alerts
      const prefs = await getDeliveryPrefs(tx);
      if (!prefs.push.since) await saveDeliveryPrefs(tx, { push: { [URGENT_KIND]: true } });
    });
    return Response.json({ ok: true }, { headers });
  } catch (e) {
    if (e instanceof UserError) return Response.json({ ok: false, error: e.message }, { status: 400, headers });
    console.error(e);
    return Response.json({ ok: false, error: "Alerts couldn't be turned on. Please try again." }, { status: 500, headers });
  }
}

export async function DELETE(req: Request) {
  const ctx = await getCtx();
  if (!ctx) return Response.json({ ok: false, error: "Not signed in." }, { status: 401, headers });
  const b = await body(req);
  if (!b || typeof b.endpoint !== "string") return Response.json({ ok: false, error: "That didn't look right. Try again." }, { status: 400, headers });
  await ctx.db((tx) => removePushSubscription(tx, ctx.userId, b.endpoint as string));
  return Response.json({ ok: true }, { headers });
}
