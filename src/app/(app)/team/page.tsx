import { after } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { env } from "@/lib/env";
import { Badge, Card, CardTitle, EmptyState, Field, Input, Notice, PageHeader, SectionTitle, Select } from "@/components/ui";
import { fmtDate, fmtDateTime, todayISO } from "@/lib/time";
import { accessLog, deactivateExpired, listTeam, ROLE_INFO, ROLES, syncSignInBlocks, type AccessEvent } from "@/server/team";
import { ActionForm } from "../data/_ui/action-form";
import { addPerson, resetPassword, saveMember, setActive } from "./actions";

export const metadata = { title: "Team" };

export default async function TeamPage() {
  const ctx = await requireAdmin();
  const isOwner = ctx.profile.role === "owner";
  const { team, log, turnedOff } = await ctx.db(async (tx) => {
    // end dates are also enforced by the daily job; checking here means the owner never looks at a stale list
    const turnedOff = isOwner ? await deactivateExpired(tx) : [];
    const team = await listTeam(tx);
    const log: AccessEvent[] = ctx.canFin ? await accessLog(tx, 40) : [];
    return { team, log, turnedOff };
  });
  const serviceMissing = env.authMode === "supabase" && !env.supabaseSecretKey;
  const today = todayISO(); // the business's day, not the server's
  // anyone just turned off by an end date also loses their sign-in (retried by the daily job if this misses)
  if (turnedOff.length) after(() => syncSignInBlocks().then(() => undefined).catch(() => undefined));

  return (
    <div>
      <PageHeader title="Team" subtitle="Who can sign in, and what each person can see and do." />
      {!isOwner && <Notice tone="amber">You can see the team, but only the owner can add people or change access.</Notice>}
      {turnedOff.length > 0 && <div className="mb-3"><Notice tone="amber">{turnedOff.map((t) => t.email).join(", ")} reached the end date you set, so access was turned off.</Notice></div>}

      <div className="space-y-3">
        {team.map((m) => {
          const info = ROLE_INFO[m.role];
          const self = m.user_id === ctx.userId;
          const owner = m.role === "owner";
          return (
            <Card key={m.user_id} className={m.active ? undefined : "opacity-80"}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate font-display text-lg">{m.display_name || m.email}{self && <span className="ml-2 text-sm font-normal text-charcoal-soft">(you)</span>}</div>
                  <div className="truncate text-sm text-charcoal-soft">{m.email}</div>
                </div>
                {m.active ? <Badge tone="sage">Active</Badge> : <Badge tone="rose">Turned off</Badge>}
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Badge>{info.label}</Badge>
                <Badge tone={owner || m.can_view_financials ? "blush" : "neutral"}>{owner || m.can_view_financials ? "Can see money" : "No money access"}</Badge>
                {m.expires_on && <Badge tone="amber">{m.expires_on < today ? `Ended ${fmtDate(m.expires_on)}` : `Until ${fmtDate(m.expires_on)}`}</Badge>}
              </div>
              <p className="mt-2 text-sm text-charcoal-soft">{info.summary}</p>

              {isOwner && (
                <div className="mt-3 space-y-2">
                  {!self && (
                    <ActionForm action={setActive} submit={m.active ? "Turn off access now" : "Turn access back on"} pending="Working…" variant={m.active ? "danger" : "secondary"}
                      confirm={m.active ? `Turn off access for ${m.display_name || m.email}? They will be locked out straight away and won't be able to sign in.` : undefined}>
                      <input type="hidden" name="user_id" value={m.user_id} /><input type="hidden" name="active" value={m.active ? "0" : "1"} />
                    </ActionForm>
                  )}
                  <details className="rounded-2xl border border-taupe-soft bg-ivory/60 p-3">
                    <summary className="min-h-8 cursor-pointer font-medium">Change role or access</summary>
                    <ActionForm action={saveMember} submit="Save changes" className="mt-3 space-y-3">
                      <input type="hidden" name="user_id" value={m.user_id} />
                      <Field label="Name"><Input name="name" defaultValue={m.display_name} maxLength={80} /></Field>
                      <Field label="Role" hint={owner ? "To step down as owner, make someone else an owner first." : undefined}>
                        <Select name="role" defaultValue={m.role}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_INFO[r].label}</option>)}</Select>
                      </Field>
                      <label className="flex min-h-11 items-start gap-3">
                        <input type="checkbox" name="fin" defaultChecked={owner || m.can_view_financials} disabled={owner} className="mt-1 h-5 w-5 accent-[var(--color-sage-deep)]" />
                        <span><span className="font-medium">Can see money</span><span className="block text-sm text-charcoal-soft">{owner ? "Always on for an owner." : info.money}</span></span>
                      </label>
                      {!owner && <Field label="End date (optional)" hint="For a temporary helper. Access turns off by itself the day after this date."><Input type="date" name="expires_on" defaultValue={m.expires_on ?? ""} /></Field>}
                    </ActionForm>
                  </details>
                  <details className="rounded-2xl border border-taupe-soft bg-ivory/60 p-3">
                    <summary className="min-h-8 cursor-pointer font-medium">Set a new password</summary>
                    <ActionForm action={resetPassword} submit="Set password" resetOnDone className="mt-3 space-y-3" confirm={`Replace the password for ${m.display_name || m.email}?`}>
                      <input type="hidden" name="user_id" value={m.user_id} />
                      <Field label="New temporary password" hint="At least 10 characters. Tell them in person; nothing is emailed."><Input name="password" type="text" autoComplete="off" minLength={10} required /></Field>
                    </ActionForm>
                  </details>
                </div>
              )}
            </Card>
          );
        })}
      </div>

      {isOwner && (
        <>
          <SectionTitle>Add a person</SectionTitle>
          {serviceMissing && <div className="mb-3"><Notice tone="rose" title="Not set up yet">SUPABASE_SECRET_KEY is missing in the hosting settings, so new sign-ins can&apos;t be created. See Settings, System check.</Notice></div>}
          <Card>
            <ActionForm action={addPerson} submit="Add to the team" pending="Adding…" resetOnDone className="space-y-3">
              <Field label="Name"><Input name="name" autoComplete="off" maxLength={80} /></Field>
              <Field label="Email" hint="They sign in with this."><Input name="email" type="email" autoComplete="off" required /></Field>
              <Field label="Temporary password" hint="At least 10 characters. You choose it and tell them in person; no email is sent."><Input name="password" type="text" autoComplete="off" minLength={10} required /></Field>
              <Field label="Role" hint="See what each role can do below.">
                <Select name="role" defaultValue="inventory_assistant">{ROLES.filter((r) => r !== "owner").map((r) => <option key={r} value={r}>{ROLE_INFO[r].label}</option>)}</Select>
              </Field>
              <label className="flex min-h-11 items-start gap-3">
                <input type="checkbox" name="fin" className="mt-1 h-5 w-5 accent-[var(--color-sage-deep)]" />
                <span><span className="font-medium">Can see money</span><span className="block text-sm text-charcoal-soft">Costs, sales amounts, profit, receipts and the change history. Leave off unless they need it. An accountant needs it on.</span></span>
              </label>
              <Field label="End date (optional)" hint="For a temporary helper. Access turns off by itself the day after this date."><Input type="date" name="expires_on" min={today} /></Field>
            </ActionForm>
          </Card>
        </>
      )}

      <SectionTitle>What each role can do</SectionTitle>
      <div className="grid gap-3 sm:grid-cols-2">
        {ROLES.map((r) => (
          <Card key={r}>
            <CardTitle>{ROLE_INFO[r].label}</CardTitle>
            <p className="text-sm text-charcoal-soft">{ROLE_INFO[r].summary}</p>
            <ul className="mt-2 space-y-1 text-sm">
              {ROLE_INFO[r].can.map((c) => <li key={c}><span aria-hidden>✓ </span><span className="sr-only">Can: </span>{c}</li>)}
              {ROLE_INFO[r].cannot.map((c) => <li key={c} className="text-charcoal-soft"><span aria-hidden>✕ </span><span className="sr-only">Cannot: </span>{c}</li>)}
            </ul>
            <p className="mt-2 text-sm"><span className="font-medium">Money: </span>{ROLE_INFO[r].money}</p>
          </Card>
        ))}
      </div>
      <p className="mt-3 text-sm text-charcoal-soft">These limits are enforced by the database itself, not just hidden on screen. Turning someone off takes effect immediately, even if they are signed in, and also blocks their sign-in. Their name stays on past records.</p>

      <SectionTitle>Recent access changes</SectionTitle>
      {!ctx.canFin ? (
        <Notice tone="amber">The change history is only shown to people with financial access.</Notice>
      ) : log.length === 0 ? (
        <EmptyState title="Nothing yet" body="When someone is added, turned off, or given different access, it shows up here." />
      ) : (
        <ul className="divide-y divide-taupe-soft rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper px-4">
          {log.map((e) => (
            <li key={e.id} className="py-3">
              <div><span className="font-medium">{e.about ?? "Someone"}</span>: {e.what}</div>
              <div className="text-sm text-charcoal-soft">{fmtDateTime(e.at)} · by {e.who}</div>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-sm text-charcoal-soft">Changes to money records have their own history on the Money pages.</p>
    </div>
  );
}
