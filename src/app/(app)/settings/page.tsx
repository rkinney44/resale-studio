import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { env } from "@/lib/env";
import { getFile, putFile } from "@/lib/storage";
import { aiConfigured } from "@/server/ai";
import { orphanCleanupLive } from "@/server/notify";
import { FORMATS, ITEM_FORMATS, getLabelSettings } from "@/server/labels";
import { fmtDate } from "@/lib/time";
import { getStudioSettings, ROLE_INFO, systemCheck, TIMEZONES, type Check } from "@/server/team";
import { Badge, buttonClass, Card, CardTitle, Field, Input, Notice, PageHeader, SectionTitle, Select } from "@/components/ui";
import { ActionForm } from "../data/_ui/action-form";
import { saveAccountingAction, saveBusinessAction, saveLabelAction, saveTimeZoneAction } from "./actions";

export const metadata = { title: "Settings" };

function State({ state }: { state: Check["state"] }) {
  return state === "ok" ? <Badge tone="sage">Working</Badge> : state === "off" ? <Badge>Not set up</Badge> : <Badge tone="rose">Needs attention</Badge>;
}

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ check?: string }> }) {
  const ctx = await requireUser();
  const { check } = await searchParams;
  const admin = ctx.isAdmin;
  const data = admin ? await ctx.db(async (tx) => ({
    studio: await getStudioSettings(tx),
    label: await getLabelSettings(tx),
    cleanupLive: await orphanCleanupLive(tx),
    // the check writes a small test file, so it only runs when asked for
    checks: check === "1" ? await systemCheck(tx, { storage: { put: putFile, get: getFile }, aiConfigured: aiConfigured() }) : null,
  })) : null;
  const ai = aiConfigured();

  return (
    <div>
      <PageHeader title="Settings" subtitle={admin ? "Your studio, your way." : "Your account."} />

      <Card>
        <CardTitle>Your account</CardTitle>
        <p className="mt-1">{ctx.profile.display_name || ctx.profile.email}</p>
        <p className="text-sm text-charcoal-soft">{ctx.profile.email} · {ROLE_INFO[ctx.profile.role].label}</p>
        <Link href="/settings/password" className={buttonClass("secondary", "md", "mt-3")}>Change my password</Link>
      </Card>

      <Card className="mt-3">
        <CardTitle>Install on your phone</CardTitle>
        <p className="mt-1 text-sm text-charcoal-soft">Put Resale Studio on your home screen so it opens like an app, full screen.</p>
        <h3 className="mt-3 font-medium">iPhone or iPad</h3>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>Open this site in <strong>Safari</strong>.</li>
          <li>Tap the <strong>Share</strong> button (the square with an arrow pointing up).</li>
          <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
          <li>Tap <strong>Add</strong>. Open it from the new icon and sign in once more.</li>
        </ol>
        <h3 className="mt-3 font-medium">Android</h3>
        <p className="mt-1">In Chrome, open the menu (three dots) and tap <strong>Add to Home screen</strong> or <strong>Install app</strong>.</p>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-charcoal-soft">
          <li>Scanning with the camera only works on the secure address (it starts with https://). Your live site has that. The first time, tap Allow when asked about the camera.</li>
          <li>The app needs an internet connection. Without one it shows a short “You&apos;re offline” message. Everything you already saved is safe, and your records are never stored on the phone.</li>
        </ul>
      </Card>

      {admin && data && (
        <>
          <SectionTitle>Business</SectionTitle>
          <Card>
            <ActionForm action={saveBusinessAction} submit="Save" className="space-y-3">
              <Field label="Business name"><Input name="name" defaultValue={data.studio.business.name} maxLength={80} required /></Field>
              <Field label="Your name"><Input name="owner_name" defaultValue={data.studio.business.owner_name ?? ""} maxLength={80} /></Field>
            </ActionForm>
          </Card>

          <Card className="mt-3">
            <CardTitle>Time zone</CardTitle>
            <p className="mt-1 text-sm text-charcoal-soft">Where the business is. “Today”, the dates on every screen, report days and helper end dates all follow it.</p>
            {ctx.profile.role === "owner" ? (
              <ActionForm action={saveTimeZoneAction} submit="Save time zone" className="mt-3 space-y-3">
                <Field label="Business time zone">
                  <Select name="timezone" defaultValue={data.studio.business.timezone}>
                    {!TIMEZONES.some((g) => g.zones.some((z) => z.id === data.studio.business.timezone)) && <option value={data.studio.business.timezone}>{data.studio.business.timezone}</option>}
                    {TIMEZONES.map((g) => (
                      <optgroup key={g.group} label={g.group}>{g.zones.map((z) => <option key={z.id} value={z.id}>{z.label}</option>)}</optgroup>
                    ))}
                  </Select>
                </Field>
              </ActionForm>
            ) : (
              <p className="mt-2">{data.studio.business.timezone} <span className="text-sm text-charcoal-soft">(only the owner can change it)</span></p>
            )}
          </Card>

          <SectionTitle>Alerts and problems</SectionTitle>
          <Card>
            <CardTitle>Alerts by email and on your phone</CardTitle>
            <p className="mt-1 text-sm text-charcoal-soft">Choose which Heads Up notices should also reach you when the app is closed, such as an item that sold but is still listed somewhere else.</p>
            <Link href="/settings/alerts" className={buttonClass("secondary", "md", "mt-3")}>Set up alerts</Link>
          </Card>
          {ctx.profile.role === "owner" && (
            <Card className="mt-3">
              <CardTitle>Problems</CardTitle>
              <p className="mt-1 text-sm text-charcoal-soft">If a screen ever fails, it is written down here in plain words, so nobody has to remember what happened.</p>
              <Link href="/settings/problems" className={buttonClass("secondary", "md", "mt-3")}>See recent problems</Link>
            </Card>
          )}

          <SectionTitle>Labels</SectionTitle>
          <Card>
            <ActionForm action={saveLabelAction} submit="Save" className="space-y-3">
              <Field label="Label size you usually print" hint="You can still pick a different one each time you print.">
                <Select name="format" defaultValue={data.label.format}>{ITEM_FORMATS.map((f) => <option key={f} value={f}>{FORMATS[f].name} ({FORMATS[f].paper})</option>)}</Select>
              </Field>
              <Field label="Barcode style" hint="Bars work with every scanner. QR squares are easier for a phone camera on small labels.">
                <Select name="symbology" defaultValue={data.label.symbology}>
                  <option value="code128">Bars (Code 128)</option>
                  <option value="qr">QR square</option>
                </Select>
              </Field>
            </ActionForm>
            <p className="mt-3 text-sm text-charcoal-soft">Print a test label from the <Link className="underline" href="/labels">Labels</Link> page before a big run. Costs are never printed on labels.</p>
          </Card>

          <SectionTitle>Bookkeeping</SectionTitle>
          <Card>
            <p><span className="font-medium">How cost is matched to each sale:</span> item by item.</p>
            <p className="mt-1 text-sm text-charcoal-soft">
              Every item carries its own cost, and when that exact item sells, that exact cost is used. Accountants call this “specific identification”.
              This app keeps records; it doesn&apos;t give tax advice. Ask your accountant to confirm this approach suits your business, then tick the box.
            </p>
            <ActionForm action={saveAccountingAction} submit="Save" className="mt-3 space-y-3">
              <label className="flex min-h-11 items-start gap-3">
                <input type="checkbox" name="reviewed" defaultChecked={data.studio.accounting.reviewed_with_accountant} className="mt-1 h-5 w-5 accent-[var(--color-sage-deep)]" />
                <span className="font-medium">I&apos;ve reviewed this with my accountant</span>
              </label>
              <Field label="Date reviewed" hint="Left empty, today is used."><Input type="date" name="reviewed_on" defaultValue={data.studio.accounting.reviewed_on ?? ""} /></Field>
            </ActionForm>
            {data.studio.accounting.reviewed_with_accountant
              ? <p className="mt-3 text-sm text-sage-deep">Reviewed with your accountant{data.studio.accounting.reviewed_on ? ` on ${fmtDate(data.studio.accounting.reviewed_on)}` : ""}.</p>
              : <p className="mt-3 text-sm text-charcoal-soft">Not reviewed with an accountant yet.</p>}
          </Card>

          <SectionTitle>AI help</SectionTitle>
          <Card>
            <div className="flex items-center justify-between gap-3"><CardTitle>Suggestions from photos and receipts</CardTitle>{ai ? <Badge tone="sage">Set up</Badge> : <Badge>Not set up</Badge>}</div>
            <p className="mt-1 text-sm text-charcoal-soft">
              {ai ? "AI help is on. It only ever suggests; you approve everything before it is saved." : "AI help isn't set up. Everything works by hand without it."}
            </p>
            <p className="mt-2 text-sm text-charcoal-soft">
              It is switched on by two settings in the hosting service (Vercel, Settings, Environment Variables): <code>ANTHROPIC_API_KEY</code> ({env.anthropicKey ? "set" : "not set"}) and <code>AI_MODEL</code> ({env.aiModel ? "set" : "not set"}).
              The key itself is never shown here or sent to a browser.
            </p>
            <Link href="/ai" className={buttonClass("secondary", "md", "mt-3")}>AI status, usage and limits</Link>
          </Card>

          <SectionTitle>Photos and files</SectionTitle>
          <Card>
            <p>{env.storageMode === "local" ? "Development mode: files are kept in a folder on this computer." : <>Files are kept in a private storage bucket named <code>{env.storageBucket}</code>. Nothing in it is publicly reachable; the app hands out short-lived links to signed-in people only.</>}</p>
            <p className="mt-2 text-sm text-charcoal-soft">To confirm saving and reading really work, run the system check below. To keep your own copy of the photos, use the photo backup on the <Link className="underline" href="/data">Import &amp; Export</Link> page.</p>
          </Card>

          <SectionTitle>System check</SectionTitle>
          <Card>
            <p className="text-sm text-charcoal-soft">Checks that each part of the app is reachable. It saves one tiny test file and reads it back. It shows whether secret settings exist, never what they are.</p>
            <div className="mt-3 flex items-start justify-between gap-3 rounded-2xl bg-ivory-deep/60 px-3 py-2.5" data-testid="cleanup-mode">
              <div className="min-w-0">
                <div className="font-medium">Nightly file cleanup</div>
                <div className="text-sm text-charcoal-soft">{data.cleanupLive
                  ? "Live: leftover uploads and files no record points to are deleted after 7 days."
                  : <>Looking only: the nightly run lists leftover files and deletes nothing. To let it delete, set the setting <code>maintenance</code> to <code>{"{\"orphan_cleanup_live\": true}"}</code> after reading a few of its reports.</>}</div>
              </div>
              {data.cleanupLive ? <Badge tone="sage">Live</Badge> : <Badge>Looking only</Badge>}
            </div>
            <Link href="/settings?check=1#system-check" className={buttonClass("secondary", "md", "mt-3")}>{data.checks ? "Run it again" : "Run system check"}</Link>
            <div id="system-check">
              {data.checks && (
                <ul className="mt-4 divide-y divide-taupe-soft">
                  {data.checks.map((c) => (
                    <li key={c.key} className="flex items-start justify-between gap-3 py-3">
                      <div className="min-w-0"><div className="font-medium">{c.label}</div><div className="text-sm text-charcoal-soft">{c.detail}</div></div>
                      <State state={c.state} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {data.checks?.some((c) => c.state === "problem") && <div className="mt-3"><Notice tone="rose">Something needs attention. Share this list with whoever set up the site.</Notice></div>}
          </Card>
        </>
      )}
    </div>
  );
}
