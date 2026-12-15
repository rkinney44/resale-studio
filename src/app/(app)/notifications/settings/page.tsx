import { requireAdmin } from "@/lib/auth";
import { env } from "@/lib/env";
import { Button, Card, CardTitle, Notice, PageHeader } from "@/components/ui";
import { DAILY_CAP, getPrefs, PREF_KEYS, PREF_LABEL } from "@/server/notify";
import { getSetting } from "@/server/aging";
import { ActionForm } from "../../_home/action-form";
import { prefsAction } from "../actions";

export const metadata = { title: "Heads Up settings" };

export default async function NotificationSettingsPage() {
  const ctx = await requireAdmin();
  const { prefs, last } = await ctx.db(async (tx) => ({ prefs: await getPrefs(tx), last: await getSetting<{ at?: string }>(tx, "notify_last_run", {}) }));
  const alerts = PREF_KEYS.filter((k) => !k.endsWith("_summary")), summaries = PREF_KEYS.filter((k) => k.endsWith("_summary"));
  const Toggle = ({ k }: { k: (typeof PREF_KEYS)[number] }) => (
    <label className="flex min-h-12 cursor-pointer items-start gap-3 py-2">
      <input type="checkbox" name={k} defaultChecked={prefs[k]} className="mt-1 h-5 w-5 shrink-0 accent-[#33302d]" />
      <span><span className="font-medium">{PREF_LABEL[k].label}</span><span className="block text-sm text-charcoal-soft">{PREF_LABEL[k].hint}</span></span>
    </label>
  );
  return (
    <div>
      <PageHeader title="Choose what I get" subtitle={`Reminders are kept light on purpose: grouped together, never repeated, and no more than ${DAILY_CAP} a day besides the summaries.`} back="/notifications" />
      <ActionForm action={prefsAction}>
        <Card>
          <CardTitle>Reminders</CardTitle>
          <div className="mt-1 divide-y divide-taupe-soft/70">{alerts.map((k) => <Toggle key={k} k={k} />)}</div>
        </Card>
        <Card className="mt-3">
          <CardTitle>Summaries</CardTitle>
          <div className="mt-1 divide-y divide-taupe-soft/70">{summaries.map((k) => <Toggle key={k} k={k} />)}</div>
          <p className="mt-2 text-sm text-taupe-deep">Summaries are counts only (no dollar amounts), because everyone on the team can read this list.</p>
        </Card>
        <Button type="submit" size="lg" className="mt-4 w-full sm:w-auto">Save</Button>
      </ActionForm>
      <div className="mt-5 space-y-3">
        <Notice tone="blush" title="In the app only, for now">Reminders appear on the Heads Up page and on Home. Email and phone notifications are not built yet.</Notice>
        <Notice tone={env.cronSecret ? "sage" : "amber"} title={env.cronSecret ? "Morning schedule: secret is set" : "Morning schedule: not set up"}>
          {env.cronSecret
            ? "A daily and a Monday job are configured to create these each morning. Whether the host is actually calling them can't be checked from here."
            : "The scheduled jobs need a CRON_SECRET to run. Until then, reminders are still created whenever the owner opens Home (at most once an hour)."}
          {last.at ? ` Last created from Home: ${new Date(last.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" })}.` : ""}
        </Notice>
      </div>
    </div>
  );
}
