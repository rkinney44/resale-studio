import { can, requireFin } from "@/lib/auth";
import { Badge, Card, CardTitle, EmptyState, Field, Input, Money, Notice, PageHeader, SectionTitle, Select } from "@/components/ui";
import { dollars, listOwnerEntries, ownerTotals } from "@/server/accounting";
import { saveOwnerEntryAction } from "../actions";
import { ActionForm, Submit } from "../_ui/action-form";
import { Line, MoneyNav } from "../_ui/bits";
import { fmtDay, today } from "../_ui/format";

export const metadata = { title: "My money in and out" };

function Fields({ e }: { e?: { happened_on: string; kind: string; amount_cents: number; note: string | null } }) {
  return (
    <>
      <Field label="What happened?"><Select name="kind" defaultValue={e?.kind ?? "contribution"}><option value="contribution">I put my own money into the business</option><option value="withdrawal">I took money out for myself</option></Select></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Amount"><Input name="amount" inputMode="decimal" placeholder="0.00" required defaultValue={e ? dollars(Number(e.amount_cents)) : ""} /></Field>
        <Field label="Date"><Input type="date" name="happened_on" required defaultValue={e?.happened_on ?? today()} /></Field>
      </div>
      <Field label="Note" hint="Optional"><Input name="note" defaultValue={e?.note ?? ""} /></Field>
    </>
  );
}

export default async function OwnerPage() {
  const ctx = await requireFin();
  const { rows, totals } = await ctx.db(async (tx) => ({ rows: await listOwnerEntries(tx), totals: await ownerTotals(tx) }));
  const write = can(ctx, "finance");
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="My money in and out" subtitle="Your own money going into the business, and money you take out" />
      <MoneyNav current="/money/owner" />
      <div className="mb-4"><Notice tone="blush">Putting your own money in isn&apos;t a sale, and paying yourself isn&apos;t an expense. Neither changes profit. They&apos;re tracked here so your cash picture makes sense.</Notice></div>
      {write && (
        <Card><CardTitle>Add an entry</CardTitle>
          <ActionForm action={saveOwnerEntryAction.bind(null, null)} className="mt-2 space-y-3" resetOnSuccess><Fields /><Submit className="w-full">Add</Submit></ActionForm></Card>
      )}
      {rows.length > 0 && (
        <Card className="mt-4"><CardTitle>All time</CardTitle>
          <Line label="Put in"><Money cents={totals.putInCents} /></Line><Line label="Taken out">-<Money cents={totals.takenOutCents} /></Line>
          <Line label={totals.netCents >= 0 ? "Still in the business" : "Taken out beyond what was put in"} strong><Money cents={Math.abs(totals.netCents)} /></Line></Card>
      )}
      <SectionTitle>Entries</SectionTitle>
      {rows.length === 0 ? <EmptyState title="Nothing recorded yet" body="If you've paid for inventory from your personal account, or moved money to yourself, add it here." /> : (
        <ul className="space-y-2">{rows.map((e) => (
          <li key={e.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
            <div className="flex items-baseline justify-between gap-3"><span className="font-medium">{e.kind === "contribution" ? "Put in" : "Took out"}</span><span className="font-medium">{e.kind === "contribution" ? "+" : "-"}<Money cents={e.amount_cents} /></span></div>
            <div className="flex flex-wrap items-center gap-2 text-sm text-charcoal-soft"><span>{fmtDay(e.happened_on)}</span><Badge tone={e.kind === "contribution" ? "sage" : "blush"}>{e.kind === "contribution" ? "Money in" : "Money out"}</Badge>{e.note && <span className="truncate">{e.note}</span>}</div>
            {write && (
              <details className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Edit or delete</summary>
                <ActionForm action={saveOwnerEntryAction.bind(null, e.id)} className="space-y-3 pb-1"><Fields e={e} />
                  <div className="flex gap-2"><Submit name="intent" value="save" variant="secondary" className="flex-1">Save changes</Submit><Submit name="intent" value="delete" variant="ghost" confirm="Delete this entry?">Delete</Submit></div>
                </ActionForm></details>
            )}
          </li>))}</ul>
      )}
    </div>
  );
}
