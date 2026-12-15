import { requireAdmin } from "@/lib/auth";
import { Button, Card, CardTitle, Field, Input, PageHeader, Select } from "@/components/ui";
import { ACTIONS, agingSummary, cleanEdges, DEFAULT_EDGES, getSetting } from "@/server/aging";
import { ActionForm } from "../../_home/action-form";
import { saveConfigAction } from "../actions";

export const metadata = { title: "Ideas by age" };

export default async function AgingSettingsPage() {
  const ctx = await requireAdmin();
  const { summary, edges } = await ctx.db(async (tx) => ({ summary: await agingSummary(tx, false), edges: cleanEdges(await getSetting<unknown>(tx, "aging_buckets", DEFAULT_EDGES)) }));
  return (
    <div>
      <PageHeader title="Ideas by age" subtitle="Choose what the app suggests for each age range. These are only suggestions shown to you; nothing happens automatically." back="/aging" />
      <Card>
        <CardTitle>What to suggest</CardTitle>
        <ActionForm action={saveConfigAction} className="mt-3">
          <div className="space-y-3">
            {summary.map((b) => (
              <Field key={b.key} label={`${b.label} (${b.count} now)`}>
                <Select name={`action:${b.key}`} defaultValue={b.action}>{ACTIONS.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}</Select>
              </Field>
            ))}
          </div>
          <Button type="submit" className="mt-4">Save ideas</Button>
        </ActionForm>
      </Card>
      <Card className="mt-4">
        <CardTitle>Age ranges</CardTitle>
        <p className="mt-1 text-sm text-charcoal-soft">The last day of each range, in days. The standard set is 30, 60, 90, 180, 365.</p>
        <ActionForm action={saveConfigAction} className="mt-3">
          <Field label="Range ends (days)" hint="Separate with commas. Up to eight."><Input name="edges" defaultValue={edges.join(", ")} inputMode="numeric" required /></Field>
          <Button type="submit" variant="secondary" className="mt-4">Save ranges</Button>
        </ActionForm>
      </Card>
    </div>
  );
}
