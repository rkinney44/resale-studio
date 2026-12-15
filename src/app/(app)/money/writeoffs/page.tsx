import Link from "next/link";
import { can, requireFin } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { Card, CardTitle, EmptyState, Field, Input, Money, Notice, PageHeader, SectionTitle, Select, Thumb } from "@/components/ui";
import { WRITE_OFF_LABELS, listWriteOffsPage, writeOffCandidatesPage } from "@/server/accounting";
import { undoWriteOffAction, writeOffAction } from "../actions";
import { ActionForm, Submit } from "../_ui/action-form";
import { CostBadge, MoneyNav, Pager } from "../_ui/bits";
import { fmtDay, today } from "../_ui/format";

export const metadata = { title: "Written off" };

const KINDS = ["donated", "disposed", "damaged", "lost"] as const;
const STATUS_KIND: Record<string, string> = { donated: "donated", disposed: "disposed", damaged: "damaged" };

export default async function WriteOffsPage({ searchParams }: { searchParams?: Promise<{ item?: string; kind?: string; page?: string; confirm?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const { list, todo } = await ctx.db(async (tx) => ({ list: await listWriteOffsPage(tx, { kind: sp.kind, page: sp.page }), todo: await writeOffCandidatesPage(tx, { page: sp.confirm, pageSize: 20 }) }));
  const photos = await fileUrls([...todo.rows.map((r) => r.photo_path), ...list.rows.map((r) => r.photo_path)]);
  const write = can(ctx, "finance");
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Written off" subtitle="Items that left inventory without being sold" back="/money" />
      <MoneyNav current="/money/writeoffs" />
      <div className="mb-4"><Notice tone="blush">Donating, throwing away, losing or ruining an item takes its cost out of your inventory. That cost shows on the reports as &quot;Inventory written off&quot;, on its own line, below what selling earned. An item whose cost isn&apos;t known is counted as one item with cost unknown, never as $0.</Notice></div>

      {write && (
        <Card>
          <CardTitle>Write off an item</CardTitle>
          <ActionForm action={writeOffAction} className="mt-2 space-y-3" resetOnSuccess>
            <Field label="Item number" hint="Scan the label with a handheld scanner, or type it. ITM-000123 or just 123."><Input name="item" defaultValue={sp.item ?? ""} required autoCapitalize="characters" placeholder="ITM-000123" /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="What happened?"><Select name="kind" defaultValue="donated">{KINDS.map((k) => <option key={k} value={k}>{WRITE_OFF_LABELS[k]}</option>)}</Select></Field>
              <Field label="When"><Input type="date" name="happened_on" defaultValue={today()} max={today()} /></Field>
            </div>
            <Field label="Note" hint="Optional. Where it went, or what was wrong with it"><Input name="note" maxLength={300} /></Field>
            <Submit className="w-full" confirm="Write this item off? It leaves inventory. You can undo it from the list below.">Write it off</Submit>
          </ActionForm>
        </Card>
      )}

      {todo.total > 0 && (
        <>
          <SectionTitle>Please confirm these ({todo.total.toLocaleString("en-US")})</SectionTitle>
          <p className="mb-2 text-sm text-charcoal-soft">These were marked donated, thrown away or damaged before write-offs were recorded. Nothing has been assumed about them. Confirm each one to record it, with the date it really happened.</p>
          <ul className="space-y-2">{todo.rows.map((r, k) => (
            <li key={r.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
              <div className="flex items-center gap-3">
                <Thumb src={photos[k]} alt={r.display_name} className="h-14 w-14 shrink-0" />
                <div className="min-w-0 flex-1"><div className="truncate font-medium">{r.display_name}</div><div className="text-sm text-charcoal-soft"><Link className="underline" href={`/inventory/${r.item_code}`}>{r.item_code}</Link> · marked {r.status}</div></div>
                <div className="shrink-0 text-right"><Money cents={r.cost_cents} /><div><CostBadge status={r.cost_status} /></div></div>
              </div>
              {write && (
                <ActionForm action={writeOffAction} className="mt-2 flex flex-wrap items-end gap-2">
                  <input type="hidden" name="item_id" value={r.id} /><input type="hidden" name="kind" value={STATUS_KIND[r.status] ?? "disposed"} />
                  <label className="text-sm">When did it happen?<Input type="date" name="happened_on" defaultValue={today()} max={today()} className="mt-1" /></label>
                  <Submit variant="secondary">Confirm: {(WRITE_OFF_LABELS[STATUS_KIND[r.status] ?? "disposed"] ?? "").toLowerCase()}</Submit>
                </ActionForm>
              )}
            </li>))}</ul>
          <Pager base="/money/writeoffs" page={todo.page} pages={todo.pages} total={todo.total} pageSize={todo.pageSize} noun="item" name="confirm" params={{ kind: sp.kind, page: sp.page }} />
        </>
      )}

      <SectionTitle>Written off so far</SectionTitle>
      <form method="get" className="mb-3 flex items-end gap-2">
        <label className="flex-1 text-sm">Show<Select name="kind" defaultValue={sp.kind ?? ""} className="mt-1"><option value="">Everything</option>{KINDS.map((k) => <option key={k} value={k}>{WRITE_OFF_LABELS[k]}</option>)}</Select></label>
        <button type="submit" className="h-12 rounded-full bg-charcoal px-5 font-medium text-ivory">Show</button>
      </form>
      {list.total === 0 ? <EmptyState title="Nothing written off" body="When an item is donated, thrown away, lost or too damaged to sell, record it here so your inventory value and profit stay honest." /> : (
        <ul className="space-y-2">{list.rows.map((r, k) => (
          <li key={r.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-3">
            <div className="flex items-center gap-3">
              <Thumb src={photos[todo.rows.length + k]} alt={r.display_name} className="h-14 w-14 shrink-0" />
              <div className="min-w-0 flex-1"><div className="truncate font-medium">{r.display_name}</div>
                <div className="text-sm text-charcoal-soft"><Link className="underline" href={`/inventory/${r.item_code}`}>{r.item_code}</Link> · {WRITE_OFF_LABELS[r.kind] ?? r.kind} · {fmtDay(r.happened_on)}</div>{r.note && <div className="text-sm">{r.note}</div>}</div>
              <div className="shrink-0 text-right">{r.cost_cents === null ? <span className="text-sm italic text-taupe-deep">Cost unknown</span> : <Money cents={r.cost_cents} />}<div><CostBadge status={r.cost_status} /></div></div>
            </div>
            {write && (
              <details className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">Undo this write-off</summary>
                <ActionForm action={undoWriteOffAction.bind(null, r.id)} className="flex flex-wrap items-end gap-2 pb-1">
                  <label className="min-w-0 flex-1 text-sm">Why?<Input name="reason" required minLength={2} maxLength={300} placeholder="For example: found it" className="mt-1" /></label>
                  <Submit variant="secondary">Undo, put it back in stock</Submit>
                </ActionForm></details>
            )}
          </li>))}</ul>
      )}
      <Pager base="/money/writeoffs" page={list.page} pages={list.pages} total={list.total} pageSize={list.pageSize} noun="write-off" params={{ kind: sp.kind, confirm: sp.confirm }} />
    </div>
  );
}
