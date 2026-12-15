import { requireUser } from "@/lib/auth";
import { Badge, Button, Card, CardTitle, EmptyState, Field, Input, PageHeader } from "@/components/ui";
import { ConfirmButton } from "@/components/form";
import { listSupplies, suppliesTotal } from "@/server/notify";
import { ActionForm } from "../../_home/action-form";
import { supplyAction } from "../actions";

export const metadata = { title: "Shipping supplies" };

export default async function SuppliesPage() {
  const ctx = await requireUser();
  const { supplies, total } = await ctx.db(async (tx) => ({ supplies: await listSupplies(tx), total: await suppliesTotal(tx) }));
  const canEdit = ["owner", "partner", "inventory_assistant"].includes(ctx.profile.role);
  return (
    <div>
      <PageHeader title="Shipping supplies" subtitle="Keep a rough count of mailers, boxes, tape and labels. You'll get a heads up when one runs low." back="/notifications" />
      {supplies.length === 0 ? (
        <EmptyState title="No supplies yet" body={canEdit ? "Add the first one below. A rough count is plenty." : "The owner hasn't added any supplies yet."} />
      ) : (
        <ul className="space-y-2">
          {total > supplies.length && <li className="px-1 text-sm text-taupe-deep">Showing the first {supplies.length} of {total.toLocaleString("en-US")}, A to Z.</li>}
          {supplies.map((s) => (
            <li key={s.id}>
              <Card className="p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div><div className="font-medium">{s.name}</div><div className="text-sm text-charcoal-soft">Heads up at {s.low_at} {s.unit}</div></div>
                  <div className="flex items-center gap-2">
                    {s.on_hand <= s.low_at && <Badge tone="amber">Running low</Badge>}
                    {canEdit ? (
                      <ActionForm action={supplyAction}>
                        <input type="hidden" name="id" value={s.id} />
                        <div className="flex items-center gap-2">
                          <Button type="submit" name="op" value="minus" variant="secondary" className="w-12 px-0" aria-label={`One fewer ${s.name}`}>−</Button>
                          <span className="min-w-12 text-center font-display text-2xl tabular-nums" aria-label={`${s.on_hand} ${s.unit} on hand`}>{s.on_hand}</span>
                          <Button type="submit" name="op" value="plus" variant="secondary" className="w-12 px-0" aria-label={`One more ${s.name}`}>+</Button>
                        </div>
                      </ActionForm>
                    ) : <span className="font-display text-2xl tabular-nums">{s.on_hand}</span>}
                  </div>
                </div>
                {canEdit && (
                  <details className="mt-2">
                    <summary className="cursor-pointer py-2 text-sm text-charcoal-soft">Change</summary>
                    <ActionForm action={supplyAction} className="mt-2">
                      <input type="hidden" name="id" value={s.id} />
                      <div className="grid gap-3 sm:grid-cols-4">
                        <Field label="Name" className="sm:col-span-2"><Input name="name" defaultValue={s.name} required /></Field>
                        <Field label="On hand"><Input name="on_hand" defaultValue={s.on_hand} inputMode="numeric" pattern="[0-9]*" required /></Field>
                        <Field label="Heads up at"><Input name="low_at" defaultValue={s.low_at} inputMode="numeric" pattern="[0-9]*" /></Field>
                        <Field label="Counted in"><Input name="unit" defaultValue={s.unit} placeholder="each" /></Field>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button type="submit" name="op" value="save" variant="secondary">Save</Button>
                        {ctx.isAdmin && <ConfirmButton name="op" value="remove" variant="ghost" message={`Remove ${s.name} from your supplies list?`}>Remove</ConfirmButton>}
                      </div>
                    </ActionForm>
                  </details>
                )}
              </Card>
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <Card className="mt-5">
          <CardTitle>Add a supply</CardTitle>
          <ActionForm action={supplyAction} className="mt-3">
            <div className="grid gap-3 sm:grid-cols-4">
              <Field label="Name" className="sm:col-span-2"><Input name="name" placeholder="Poly mailers 10x13" required /></Field>
              <Field label="On hand"><Input name="on_hand" inputMode="numeric" pattern="[0-9]*" placeholder="100" required /></Field>
              <Field label="Heads up at" hint="Tell me when it drops to this."><Input name="low_at" inputMode="numeric" pattern="[0-9]*" placeholder="20" /></Field>
              <Field label="Counted in"><Input name="unit" placeholder="each" /></Field>
            </div>
            <Button type="submit" name="op" value="save" className="mt-4">Add</Button>
          </ActionForm>
        </Card>
      )}
    </div>
  );
}
