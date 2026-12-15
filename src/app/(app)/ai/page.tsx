import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { fmtDateTime } from "@/lib/time";
import { Badge, Card, CardTitle, Money, Notice, PageHeader, Progress, SectionTitle, Stat } from "@/components/ui";
import { aiStatus } from "@/server/ai";
import { AI_KIND_NAMES, checkAiLimits, getAiSettings, microsToCents, recentUsage, usageTotals } from "@/server/ai-usage";
import { LimitsForm, TestAi } from "./ai-client";

export const metadata = { title: "AI help" };

const OUTCOMES: Record<string, string> = {
  ok: "Worked", http_error: "The AI service refused or had a problem", timeout: "Took too long", network: "Couldn't be reached",
  invalid_answer: "Answer wasn't usable, set aside", refused: "The AI declined", cut_short: "Answer was cut off",
};
const dollars = (cents: number | null) => (cents === null ? "" : (cents / 100).toFixed(2));

export default async function AiPage() {
  const ctx = await requireUser();
  const status = aiStatus();
  const base = await ctx.db(async (tx) => ({ settings: await getAiSettings(tx), gate: await checkAiLimits(tx).catch(() => null) }));
  // usage rows are for the owner and partners; everyone else sees only whether AI help is on and usable
  const admin = ctx.isAdmin ? await ctx.db(async (tx) => ({ totals: await usageTotals(tx), recent: await recentUsage(tx, 12) })) : null;
  const { settings, gate } = base;
  const lastTest = admin?.recent.find((r) => r.kind === "test") ?? null;

  return (
    <div>
      <PageHeader title="AI help" subtitle="Suggestions from photos, receipts and listing drafts. Always optional, always checked by a person." back="/more" />

      {gate && !gate.allowed && <div className="mb-4"><Notice tone="amber" title={gate.message}>Nothing else is affected. Add items, take photos, record sales and pack orders as usual, and type details by hand until the limit resets{ctx.isAdmin ? " or you raise it below" : ""}.</Notice></div>}

      <Card className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>Status</CardTitle>
          {status.configured ? <Badge tone="sage">Set up</Badge> : <Badge tone="amber">Not set up</Badge>}
        </div>
        {status.configured ? (
          <dl className="space-y-1.5 text-sm">
            <div className="flex justify-between gap-3"><dt className="text-charcoal-soft">Model in use</dt><dd className="break-all text-right font-mono text-[13px]">{status.model}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-charcoal-soft">Key</dt><dd>Set (never shown)</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-charcoal-soft">Last test</dt>
              <dd className="text-right">{!ctx.isAdmin ? "Ask the owner" : lastTest ? `${fmtDateTime(lastTest.created_at)}: ${lastTest.ok ? "worked" : "did not work"}` : "Not tested yet"}</dd></div>
          </dl>
        ) : (
          <p className="text-charcoal-soft">AI help isn&rsquo;t set up, and that&rsquo;s fine: everything works by hand. To turn it on, the person who looks after the hosting sets {status.hasKey ? "" : <><span className="font-mono text-[13px]">ANTHROPIC_API_KEY</span> and </>}<span className="font-mono text-[13px]">AI_MODEL</span> there. The model is chosen in that setting, not in the app.</p>
        )}
        {status.customEndpoint && <Notice tone="amber">Requests are going to a custom address (AI_BASE_URL), not the provider&rsquo;s normal one.</Notice>}
        {ctx.isAdmin && <TestAi configured={status.configured} />}
        {ctx.isAdmin && lastTest && !lastTest.ok && <p className="text-sm text-charcoal-soft">Last test said: {lastTest.message ?? OUTCOMES[lastTest.outcome] ?? lastTest.outcome}</p>}
        <p className="text-sm text-charcoal-soft">A green &ldquo;Set up&rdquo; only means the settings exist. &ldquo;Test AI now&rdquo; is what shows it really works.</p>
      </Card>

      {admin && (
        <>
          <SectionTitle>This month</SectionTitle>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Requests" value={admin.totals.month.requests.toLocaleString()} sub={`${admin.totals.month.worked} worked, ${admin.totals.month.failed} didn't`} />
            <Stat label="Today" value={`${admin.totals.today_requests} of ${settings.daily_requests}`} sub="daily limit" />
            <Stat label="Tokens" value={(admin.totals.month.input_tokens + admin.totals.month.output_tokens).toLocaleString()} sub={`${admin.totals.month.input_tokens.toLocaleString()} in, ${admin.totals.month.output_tokens.toLocaleString()} out`} />
            <Stat label="Estimated cost" value={<Money cents={microsToCents(admin.totals.month.cost_micros)} unknown="Unknown" />} sub={settings.input_cents_per_mtok === null ? "enter prices below" : "from your prices"} />
          </div>
          <div className="mt-3 space-y-3">
            <Progress value={admin.totals.month.requests} max={settings.monthly_requests} label={`Requests this month: ${admin.totals.month.requests.toLocaleString()} of ${settings.monthly_requests.toLocaleString()}`} tone={admin.totals.month.requests >= settings.monthly_requests ? "amber" : "sage"} />
            {settings.monthly_spend_cents !== null && admin.totals.month.cost_micros !== null && (
              <Progress value={microsToCents(admin.totals.month.cost_micros) ?? 0} max={settings.monthly_spend_cents} label={`Estimated spending this month: $${dollars(microsToCents(admin.totals.month.cost_micros))} of $${dollars(settings.monthly_spend_cents)}`} tone="amber" />
            )}
          </div>
          {admin.totals.month.unknown_cost > 0 && (
            <p className="mt-2 text-sm text-charcoal-soft">{admin.totals.month.unknown_cost} {admin.totals.month.unknown_cost === 1 ? "request has" : "requests have"} no cost estimate (made before prices were entered, or the service reported no token counts), so the cost above is provisional and leaves {admin.totals.month.unknown_cost === 1 ? "it" : "them"} out. The provider&rsquo;s own bill is the real number.</p>
          )}

          <SectionTitle>By kind of help</SectionTitle>
          {admin.totals.by_kind.length === 0
            ? <Card><p className="text-charcoal-soft">No AI requests yet this month. When you ask for suggestions on the Photos screen, read a receipt or draft a listing, they are counted here.</p></Card>
            : (
              <Card className="overflow-x-auto p-0 sm:p-0">
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-xs uppercase tracking-wide text-taupe-deep"><th className="px-4 py-2.5 font-medium">Kind</th><th className="px-2 py-2.5 text-right font-medium">Requests</th><th className="px-2 py-2.5 text-right font-medium">Didn&rsquo;t work</th><th className="px-2 py-2.5 text-right font-medium">Tokens</th><th className="px-4 py-2.5 text-right font-medium">Est. cost</th></tr></thead>
                  <tbody>
                    {admin.totals.by_kind.map((k) => (
                      <tr key={k.kind} className="border-t border-taupe-soft/60">
                        <td className="px-4 py-2.5">{AI_KIND_NAMES[k.kind] ?? k.kind}</td>
                        <td className="px-2 py-2.5 text-right tabular-nums">{k.requests}</td>
                        <td className="px-2 py-2.5 text-right tabular-nums">{k.failed}</td>
                        <td className="px-2 py-2.5 text-right tabular-nums">{(k.input_tokens + k.output_tokens).toLocaleString()}</td>
                        <td className="px-4 py-2.5 text-right"><Money cents={microsToCents(k.cost_micros)} />{k.cost_micros !== null && k.unknown_cost > 0 ? <span className="text-charcoal-soft"> +?</span> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            )}

          <SectionTitle>Limits and prices</SectionTitle>
          <Card>
            {settings.using_defaults && <p className="mb-3 text-sm text-charcoal-soft">The built-in limits are in use: {settings.daily_requests} requests a day and {settings.monthly_requests.toLocaleString()} a month. When a limit is reached, AI help pauses and everything else keeps working.</p>}
            <LimitsForm model={status.model} pricesStale={!!settings.prices_for_model && !!status.model && settings.prices_for_model !== status.model}
              initial={{
                daily: settings.using_defaults ? "" : String(settings.daily_requests), monthly: settings.using_defaults ? "" : String(settings.monthly_requests),
                spend: dollars(settings.monthly_spend_cents), input: dollars(settings.input_cents_per_mtok), output: dollars(settings.output_cents_per_mtok),
              }} />
          </Card>

          <SectionTitle>Recent requests</SectionTitle>
          {admin.recent.length === 0 ? <Card><p className="text-charcoal-soft">Nothing yet.</p></Card> : (
            <ul className="space-y-2">
              {admin.recent.map((r) => (
                <li key={r.id} className="rounded-2xl border border-taupe-soft/70 bg-paper px-4 py-3 text-sm">
                  <div className="flex items-baseline justify-between gap-2"><span className="font-medium">{AI_KIND_NAMES[r.kind] ?? r.kind}</span><span className="shrink-0 text-charcoal-soft">{fmtDateTime(r.created_at)}</span></div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-charcoal-soft">
                    <Badge tone={r.ok ? "sage" : "rose"}>{OUTCOMES[r.outcome] ?? r.outcome}</Badge>
                    {r.input_tokens !== null && <span className="tabular-nums">{r.input_tokens.toLocaleString()} in, {(r.output_tokens ?? 0).toLocaleString()} out</span>}
                    {r.attempts > 1 && <span>{r.attempts} tries</span>}
                    <span>Cost: <Money cents={microsToCents(r.est_cost_micros)} /></span>
                  </div>
                  {!r.ok && r.message && <p className="mt-1 text-charcoal-soft">{r.message}</p>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <SectionTitle>How AI help behaves</SectionTitle>
      <Card className="space-y-2 text-sm text-charcoal-soft">
        <p>Everything the AI returns is a suggestion with a confidence level. Nothing is saved until a person accepts it, one detail at a time, and nothing already confirmed is ever changed by a new suggestion.</p>
        <p>It is told to report only what it can see or read: no guessed brands, no authenticity claims, no invented sizes, materials or measurements. An answer that isn&rsquo;t in the expected form is set aside, not used.</p>
        <p>If the AI service is down, slow or over its limit, the app says so and carries on. <Link href="/add" className="font-medium text-sage-deep underline underline-offset-4">Adding items</Link>, photos, sales and packing never wait on it.</p>
      </Card>
    </div>
  );
}
