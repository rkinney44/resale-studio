import { requireAdmin } from "@/lib/auth";
import { env } from "@/lib/env";
import { fmtDateTime } from "@/lib/time";
import { Button, Card, CardTitle, Notice, PageHeader } from "@/components/ui";
import { DAILY_CAP, deliveryState, getPrefs, lastJobRun, PREF_KEYS, PREF_LABEL } from "@/server/notify";
import { getSetting } from "@/server/aging";
import { ActionForm } from "../../_home/action-form";
import { prefsAction } from "../actions";

export const metadata = { title: "Heads Up settings" };

export default async function NotificationSettingsPage() {
  const ctx = await requireAdmin();
  const { prefs, last, daily, weekly } = await ctx.db(async (tx) => ({
    prefs: await getPrefs(tx), last: await getSetting<{ at?: string }>(tx, "notify_last_run", {}),
    daily: await lastJobRun(tx, "cron-daily"), weekly: await lastJobRun(tx, "cron-weekly"),
  }));
  const sending = await deliveryState();
  const STEP: Record<string, string> = { notices: "Reminders", "expire-helpers": "Helper end dates", "release-holds": "Holds that ran out", snapshot: "Daily backlog snapshot", "cleanup-uploads": "Leftover upload cleanup",
    "backup-check": "Backup check", deliver: "Email and phone alerts", "prune-job-log": "Tidy this log", heartbeat: "Health signal" };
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
          <p className="mt-2 text-sm text-taupe-deep">Summaries are counts only (no dollar amounts), because everyone on the team can read them. Bank and money notices are different: only people cleared for money can see those at all.</p>
        </Card>
        <Button type="submit" size="lg" className="mt-4 w-full sm:w-auto">Save</Button>
      </ActionForm>
      <div className="mt-5 space-y-3">
        {sending === "connected"
          ? <Notice tone="sage" title="Email or phone alerts are connected">Reminders appear on the Heads Up page and on Home, and the kinds you chose in Settings are also sent out. Connected means set up; send yourself a test from Settings to see one arrive.</Notice>
          : sending === "not_connected"
            ? <Notice tone="blush" title="In the app only, for now">Reminders appear on the Heads Up page and on Home. Email and phone alerts are built but not connected to a sending service yet.</Notice>
            : <Notice tone="blush" title="In the app only, for now">Reminders appear on the Heads Up page and on Home. Email and phone notifications are not part of this version.</Notice>}
        <Notice tone={env.cronSecret ? "sage" : "amber"} title={env.cronSecret ? "Morning schedule: secret is set" : "Morning schedule: not set up"}>
          {env.cronSecret
            ? "A daily and a Monday job are configured to create these each morning. Whether the host is actually calling them can't be checked from here."
            : "The scheduled jobs need a CRON_SECRET to run. Until then, reminders are still created whenever the owner opens Home (at most once an hour)."}
          {last.at ? ` Last created from Home: ${fmtDateTime(last.at)}.` : ""}
        </Notice>
        {[{ name: "Morning job", run: daily }, { name: "Monday job", run: weekly }].map(({ name, run }) => (
          <Card key={name}>
            <CardTitle>{name}</CardTitle>
            {!run ? <p className="mt-1 text-sm text-charcoal-soft">It hasn&apos;t run here yet. That is expected until the app is live with its schedule switched on.</p> : (
              <>
                <p className="mt-1 text-sm text-charcoal-soft">Last ran {fmtDateTime(run.ranAt)}. {run.steps.every((s) => s.ok) ? "Every step finished." : `${run.steps.filter((s) => !s.ok).length} of ${run.steps.length} steps didn't finish; the others still ran.`}</p>
                <ul className="mt-2 divide-y divide-taupe-soft/70 text-sm">
                  {run.steps.map((s) => (
                    <li key={s.step} className="flex items-start justify-between gap-3 py-1.5">
                      <span className="min-w-0">{STEP[s.step] ?? s.step}{!s.ok && s.error ? <span className="block text-taupe-deep">{s.error}</span> : null}</span>
                      <span className="shrink-0 text-charcoal-soft">{s.skipped ? (/not part of this build/.test(s.skipped) ? "Not part of this app yet" : "Skipped this time") : s.ok ? "Done" : "Didn't finish"}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}
