import { can, requireFin } from "@/lib/auth";
import { fmtCents } from "@/lib/money";
import { Badge, EmptyState, Notice, PageHeader, SectionTitle } from "@/components/ui";
import { fmtPercent } from "@/server/channels";
import { listPriceRules } from "@/server/listings";
import { deletePriceRuleAction, setPriceRuleActiveAction } from "../actions";
import { ActionButton } from "../../orders/_components/client";
import { EditRule, NewRule } from "./rules-client";

export const metadata = { title: "Pricing rules" };

export default async function PricingRulesPage() {
  const ctx = await requireFin();
  const rules = await ctx.db((tx) => listPriceRules(tx));
  const write = can(ctx, "finance");
  return (
    <div>
      <PageHeader title="Pricing rules" subtitle="Your own rules of thumb. Drafts use them to suggest a price." back="/listings" />
      <Notice tone="blush">Price suggestions only come from these rules, sold examples you enter on a listing, and your own past sales. When a rule and an item both match on brand and category, the most specific rule is used.</Notice>
      <SectionTitle>Your rules</SectionTitle>
      {rules.length === 0 ? <EmptyState title="No pricing rules yet" body={write ? "Add one below, like “ask 3 times what I paid” or “never below $12”." : "The owner hasn't added any yet."} /> : (
        <ul className="space-y-2">
          {rules.map((r) => (
            <li key={r.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{r.name}</span><Badge tone={r.active ? "sage" : "neutral"}>{r.active ? "On" : "Off"}</Badge>
                <span className="text-sm text-charcoal-soft">{[r.brand && `brand ${r.brand}`, r.category && `category ${r.category}`].filter(Boolean).join(", ") || "applies to everything"}</span></div>
              <ul className="mt-1 list-disc pl-5 text-sm">
                {r.multiple_of_cost_bp != null && <li>Ask {String(r.multiple_of_cost_bp / 10000)} times cost</li>}
                {r.percent_of_retail_bp != null && <li>Ask {fmtPercent(r.percent_of_retail_bp)}% of retail</li>}
                {r.min_margin_bp != null && <li>Keep at least {fmtPercent(r.min_margin_bp)}% after fees and cost</li>}
                {r.floor_cents != null && <li>Never below {fmtCents(r.floor_cents)}</li>}
              </ul>
              {write && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <ActionButton action={setPriceRuleActiveAction.bind(null, r.id, !r.active)} variant="secondary" size="sm">{r.active ? "Turn off" : "Turn on"}</ActionButton>
                  <ActionButton action={deletePriceRuleAction.bind(null, r.id)} variant="ghost" size="sm" confirm={`Remove the rule “${r.name}”?`}>Remove</ActionButton>
                  <EditRule id={r.id} initial={{
                    name: r.name, brand: r.brand ?? "", category: r.category ?? "",
                    multiple: r.multiple_of_cost_bp != null ? String(r.multiple_of_cost_bp / 10000) : "",
                    percentOfRetail: r.percent_of_retail_bp != null ? fmtPercent(r.percent_of_retail_bp) : "",
                    minMargin: r.min_margin_bp != null ? fmtPercent(r.min_margin_bp) : "",
                    floor: r.floor_cents != null ? (r.floor_cents / 100).toFixed(2) : "",
                  }} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {write && <div className="mt-6"><NewRule /></div>}
    </div>
  );
}
