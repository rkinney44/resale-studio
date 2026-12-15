import { requireAdmin } from "@/lib/auth";
import { env } from "@/lib/env";
import { fmtDateTime } from "@/lib/time";
import { emailConnected, getDeliveryPrefs, listPushSubscriptions, pushConnected, recentDeliveries, URGENT_KIND } from "@/server/deliver";
import { PREF_KEYS, PREF_LABEL } from "@/server/notify";
import { Badge, Card, CardTitle, EmptyState, Field, Input, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { ActionForm } from "../../data/_ui/action-form";
import { saveAlertsAction, sendTestAction } from "../actions";
import { PushToggle } from "./push-toggle";

export const metadata = { title: "Alerts" };

const STATUS: Record<string, { label: string; tone: "sage" | "amber" | "rose" | "neutral" }> = {
  sent: { label: "Sent", tone: "sage" }, pending: { label: "Waiting to send", tone: "amber" }, sending: { label: "Sending", tone: "amber" }, failed: { label: "Not sent", tone: "rose" },
};

export default async function AlertsPage() {
  const ctx = await requireAdmin();
  const { prefs, devices, recent } = await ctx.db(async (tx) => ({
    prefs: await getDeliveryPrefs(tx), devices: await listPushSubscriptions(tx, ctx.userId), recent: await recentDeliveries(tx, 12),
  }));
  const email = emailConnected(), push = pushConnected();
  return (
    <div>
      <PageHeader title="Alerts" subtitle="Get the important notices even when the app is closed." back="/settings" />

      <Card>
        <div className="flex items-center justify-between gap-3"><CardTitle>Email</CardTitle>{email ? <Badge tone="sage">Connected</Badge> : <Badge>Not connected</Badge>}</div>
        {!email && <div className="mt-2"><Notice tone="amber">Email isn&apos;t connected yet. You can choose your settings now; nothing is emailed until whoever looks after the site connects an email service.</Notice></div>}
        <div className="mt-3 flex items-center justify-between gap-3"><CardTitle>This phone or tablet</CardTitle>{push ? <Badge tone="sage">Connected</Badge> : <Badge>Not connected</Badge>}</div>
        {push
          ? <PushToggle vapidPublicKey={env.vapidPublicKey} devices={devices.length} />
          : <div className="mt-2"><Notice tone="amber">Phone alerts aren&apos;t connected yet. Email works without them.</Notice></div>}
      </Card>

      <SectionTitle>What to send</SectionTitle>
      <Card>
        <ActionForm action={saveAlertsAction} submit="Save" className="space-y-4">
          <Field label="Send email alerts to" hint="Leave empty for no email. Notices never include dollar amounts.">
            <Input name="email_to" type="email" autoComplete="email" defaultValue={prefs.email.to} placeholder={ctx.profile.email ?? ""} />
          </Field>
          <ul className="divide-y divide-taupe-soft">
            {PREF_KEYS.map((k) => (
              <li key={k} className="py-3">
                <div className="font-medium">{PREF_LABEL[k].label}{k === URGENT_KIND && <span className="ml-2 align-middle"><Badge tone="rose">Urgent</Badge></span>}</div>
                <div className="text-sm text-charcoal-soft">{PREF_LABEL[k].hint}</div>
                <div className="mt-2 flex gap-6">
                  <label className="flex min-h-11 items-center gap-2"><input type="checkbox" name={`email:${k}`} defaultChecked={prefs.email.kinds[k]} className="h-5 w-5 accent-[var(--color-sage-deep)]" /><span>Email</span></label>
                  <label className="flex min-h-11 items-center gap-2"><input type="checkbox" name={`push:${k}`} defaultChecked={prefs.push.kinds[k]} className="h-5 w-5 accent-[var(--color-sage-deep)]" /><span>Phone</span></label>
                </div>
              </li>
            ))}
          </ul>
        </ActionForm>
        <p className="mt-3 text-sm text-charcoal-soft">Only notices created after you switch a kind on are sent. Each notice is sent once per way of reaching you. Which notices appear inside the app is chosen under Heads Up.</p>
      </Card>

      <SectionTitle>Send me a test</SectionTitle>
      <Card>
        <div className="flex flex-wrap gap-3">
          <ActionForm action={sendTestAction} submit="Send a test email" pending="Sending…" variant="secondary"><input type="hidden" name="channel" value="email" /></ActionForm>
          <ActionForm action={sendTestAction} submit="Send a test to my devices" pending="Sending…" variant="secondary"><input type="hidden" name="channel" value="push" /></ActionForm>
        </div>
        <p className="mt-3 text-sm text-charcoal-soft">A test tells you exactly what the email or phone service answered. It is the only real proof that alerts reach you.</p>
      </Card>

      <SectionTitle>Recently sent</SectionTitle>
      {recent.length === 0 ? (
        <EmptyState title="Nothing sent yet" body="When a notice goes out by email or to a phone, it is listed here with whether it arrived at the service." />
      ) : (
        <ul className="divide-y divide-taupe-soft rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper px-4">
          {recent.map((d) => (
            <li key={d.id} className="py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0"><div className="font-medium">{d.title}</div><div className="text-sm text-charcoal-soft">{d.channel === "email" ? "Email" : "Phone"} · {fmtDateTime(d.sent_at ?? d.created_at)}{d.attempts > 1 ? ` · ${d.attempts} tries` : ""}</div></div>
                <Badge tone={STATUS[d.status]?.tone ?? "neutral"}>{STATUS[d.status]?.label ?? d.status}</Badge>
              </div>
              {d.status !== "sent" && d.last_error && <div className="mt-1 text-sm text-charcoal-soft">{d.last_error}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
