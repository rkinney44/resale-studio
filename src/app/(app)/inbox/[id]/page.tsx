import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { fileUrl, getFile } from "@/lib/storage";
import { Badge, Card, CardTitle, LinkButton, Notice, PageHeader, Select } from "@/components/ui";
import { aiConfigured } from "@/server/ai";
import { EXPENSE_CATEGORIES, channelOptions, dollars } from "@/server/accounting";
import { parseCsv } from "@/server/imports";
import { KIND_LABELS, SHEET_ROUTE_LABELS, getInboxFile, handoffPath, type EntryData, type InboxEntry, type SheetRoute } from "@/server/inbox";
import { addEntryAction, bringBackAction, chooseRouteAction, rejectEntryAction, rereadAction, saveEntryAction, setAsideAction } from "../actions";
import { EntryForm, type EntryValues } from "../_ui/entry-form";
import { ActionForm, Submit } from "../../money/_ui/action-form";
import { fmtMoment } from "../../money/_ui/format";

export const metadata = { title: "Check a file" };

const SHEETS = new Set(["csv", "xlsx", "xls", "txt"]);
const ROUTE_KINDS = new Set(["bank_lines", "whatnot_report", "csv_import"]);

function values(d: EntryData): EntryValues {
  const s = (x: unknown) => (typeof x === "string" ? x : "");
  return {
    date: s(d.date), counterparty: s(d.counterparty), total: dollars(d.total_cents), merchandise: dollars(d.merchandise_cents), shipping: dollars(d.shipping_cents), tax: dollars(d.tax_cents),
    fees: dollars(d.fees_cents), discount: dollars(d.discount_cents), fees_printed: !!d.fees_printed, order_number: s(d.order_number), item_number: s(d.item_number), item_title: s(d.item_title),
    payment_method: s(d.payment_method), direction: s(d.direction), category: s(d.category), channel_id: s(d.channel_id),
    cost_basis: d.cost_basis === "estimated" || d.cost_basis === "unknown" ? d.cost_basis : "verified", restock: !!d.restock, already_sent: !!d.already_sent,
    note: s(d.note), period_note: s(d.period_note),
    lines: (d.lines ?? []).map((l) => ({ description: l.description ?? "", quantity: l.quantity == null ? "" : String(l.quantity), price: dollars(l.unit_price_cents) })),
  };
}

async function sheetPreview(path: string): Promise<{ headers: string[]; rows: string[][]; total: string } | { text: string } | null> {
  try {
    const buf = await getFile(path);
    const text = new TextDecoder("utf-8").decode(buf.subarray(0, 64 * 1024));
    const head = text.slice(0, text.lastIndexOf("\n") + 1 || text.length);
    try {
      const p = parseCsv(head);
      if (p.headers.length < 2) return { text: text.slice(0, 3000) };
      return { headers: p.headers.slice(0, 8), rows: p.rows.slice(0, 6).map((r) => p.headers.slice(0, 8).map((h) => r.cells[h] ?? "")), total: buf.byteLength > 64 * 1024 ? "the first rows" : `${p.rows.length} ${p.rows.length === 1 ? "row" : "rows"}` };
    } catch { return { text: text.slice(0, 3000) }; }
  } catch { return null; }
}

export default async function InboxFilePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireFin();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const got = await ctx.db(async (tx) => { const r = await getInboxFile(tx, id); return r ? { ...r, channels: await channelOptions(tx) } : null; });
  if (!got) notFound();
  const { file, entries, channels } = got;
  const write = can(ctx, "finance");
  const ai = aiConfigured();
  const isSheet = SHEETS.has(file.file_type);
  const heic = /heic/i.test(file.mime ?? "");
  const shownPath = file.file_type === "photo" ? (file.view_path ?? file.storage_path) : file.storage_path;
  const url = await fileUrl(shownPath);
  const originalUrl = await fileUrl(file.storage_path);
  const preview = isSheet && file.file_type !== "xls" ? await sheetPreview(handoffPath(file)) : null;
  const open = entries.filter((e) => e.status === "proposed");
  const closed = file.status === "done" || file.status === "set_aside";
  const canChange = write && !closed;

  const viewer = (
    <Card className="min-w-0 lg:sticky lg:top-6">
      {file.file_type === "photo" ? (url && !(heic && !file.view_path) ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt={`The file ${file.filename ?? ""}`} className="max-h-[45vh] w-full rounded-2xl object-contain lg:max-h-[75vh]" />
      ) : <p className="p-4 text-center text-charcoal-soft">This photo can&apos;t be shown in this browser. Open the original to see it.</p>)
      : file.file_type === "pdf" ? (url ? (
        <object data={url} type="application/pdf" className="h-[50vh] w-full rounded-2xl lg:h-[75vh]" aria-label="The PDF">
          <p className="p-4 text-center text-charcoal-soft">The PDF can&apos;t be shown inside this page on this device. Open it full size below.</p>
        </object>) : null)
      : preview && "headers" in preview ? (
        <div>
          <p className="mb-2 text-sm text-charcoal-soft">Showing {preview.total}{preview.headers.length === 8 ? " and the first 8 columns" : ""}.</p>
          <div className="overflow-x-auto rounded-2xl border border-taupe-soft">
            <table className="w-full min-w-[22rem] text-sm">
              <thead className="bg-ivory-deep text-left text-xs uppercase tracking-wide text-taupe-deep"><tr>{preview.headers.map((h, i) => <th key={i} className="whitespace-nowrap px-3 py-2 font-medium">{h}</th>)}</tr></thead>
              <tbody>{preview.rows.map((r, i) => <tr key={i} className="border-t border-taupe-soft/60">{r.map((c, j) => <td key={j} className="max-w-[12rem] truncate px-3 py-1.5">{c}</td>)}</tr>)}</tbody>
            </table>
          </div>
        </div>
      ) : preview && "text" in preview ? <pre className="max-h-[45vh] overflow-auto whitespace-pre-wrap rounded-2xl bg-ivory-deep p-3 text-sm">{preview.text}</pre>
      : <p className="p-4 text-center text-charcoal-soft">This file can&apos;t be shown here.</p>}
      {originalUrl && <a href={originalUrl} target="_blank" rel="noreferrer" className="mt-3 flex h-12 items-center justify-center rounded-full border border-taupe-soft font-medium hover:bg-ivory-deep">Open the original</a>}
      <p className="mt-2 text-center text-xs text-taupe-deep">{file.filename ?? "File"} · added {fmtMoment(file.created_at)}. The original is kept untouched.</p>
    </Card>
  );

  const sheetEntry = (e: InboxEntry) => {
    const route = (e.data.route ?? null) as SheetRoute | null;
    if (e.status === "confirmed") return null;
    return (
      <Card key={e.id}>
        {route ? <>
          <div className="flex flex-wrap items-center gap-2"><CardTitle>{SHEET_ROUTE_LABELS[route]}</CardTitle>{e.source === "ai" && <Badge tone="amber">AI suggestion, please check</Badge>}</div>
          <p className="mt-1 text-sm text-charcoal-soft">{e.source === "sniff" ? "Recognized from its column names." : e.data.route_reason ?? "You chose this."} Next you&apos;ll see the same preview as on the {route === "bank_lines" ? "Bank and card" : route === "whatnot_report" ? "Whatnot" : "Import"} page. Nothing is brought in until you confirm there.</p>
          {canChange && <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <LinkButton href={`/inbox/${file.id}/import?entry=${e.id}`} size="lg">Open the import preview</LinkButton>
          </div>}
        </> : <CardTitle>What is this spreadsheet?</CardTitle>}
        {canChange && (
          <ActionForm action={chooseRouteAction.bind(null, file.id, e.id)} className="mt-3 space-y-2">
            <label className="block"><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{route ? "Not right? Choose what it is" : "Choose what it is"}</span>
              <Select name="route" defaultValue={route ?? ""} required>
                <option value="">Choose one…</option>
                {(Object.keys(SHEET_ROUTE_LABELS) as SheetRoute[]).map((r) => <option key={r} value={r}>{SHEET_ROUTE_LABELS[r]}</option>)}
              </Select></label>
            <Submit variant="secondary" pendingText="One moment…">Use this</Submit>
          </ActionForm>
        )}
      </Card>
    );
  };

  return (
    <div>
      <PageHeader title="Check this file" subtitle="The file on one side, what's on it on the other. Nothing is saved until you tap save." back="/inbox" />
      <div className="grid gap-4 lg:grid-cols-2">
        {viewer}
        <div className="min-w-0 space-y-4">
          {file.status === "set_aside" && <Notice tone="blush" title="Set aside">Nothing from this file is in your books.{write && <> <ActionForm action={bringBackAction.bind(null, file.id)} className="mt-2"><Submit variant="secondary" pendingText="One moment…">Bring it back</Submit></ActionForm></>}</Notice>}
          {file.status === "failed" && <Notice tone="rose" title="This file couldn't be read">{file.error ?? "It couldn't be opened."}</Notice>}
          {file.status === "reading" && <Notice tone="amber" title="Still reading">This can take up to a minute. Refresh the page to see it, or read it again.</Notice>}
          {file.status === "done" && <Notice tone="sage" title="All saved">Everything from this file is in your books. The links below show where.</Notice>}
          {file.note && <Notice tone="amber">{file.note}</Notice>}
          {!isSheet && !ai && open.length > 0 && !open.some((e) => e.source === "ai") && <Notice tone="blush" title="AI help isn't set up">Choose what this is and type the details from the file. Everything else works the same.</Notice>}

          {entries.filter((e) => e.status === "confirmed").map((e) => (
            <div key={e.id} className="rounded-2xl border border-sage bg-sage-soft/60 p-3">
              <p className="font-medium">{e.same_as_existing ? "Linked to what was already there" : "Saved"}</p>
              <p className="mt-0.5 text-sm">{e.linked_href ? <Link className="underline" href={e.linked_href}>{e.linked_label ?? "Open it"}</Link> : e.linked_label}</p>
            </div>
          ))}

          {open.map((e, n) => isSheet || ROUTE_KINDS.has(e.kind) ? sheetEntry(e) : (
            <Card key={e.id}>
              {open.length > 1 && <p className="mb-2 text-sm font-medium uppercase tracking-wide text-taupe-deep">Entry {n + 1} of {open.length}{e.kind !== "unknown" ? ` · ${KIND_LABELS[e.kind]}` : ""}</p>}
              <EntryForm entry={{ id: e.id, seq: e.seq, kind: e.kind, source: e.source, values: values(e.data), confidence: e.confidence as Record<string, "high" | "medium" | "low"> }}
                save={saveEntryAction.bind(null, file.id, e.id)} reject={rejectEntryAction.bind(null, file.id, e.id)}
                categories={EXPENSE_CATEGORIES.map((c) => ({ key: c.key, label: c.label }))} channels={channels.map((c) => ({ id: c.id as string, name: c.name as string }))} readOnly={!canChange} />
            </Card>
          ))}

          {entries.some((e) => e.status === "rejected") && <p className="text-sm text-charcoal-soft">{entries.filter((e) => e.status === "rejected").length} {entries.filter((e) => e.status === "rejected").length === 1 ? "suggestion was" : "suggestions were"} marked &ldquo;Not this&rdquo; and won&apos;t be saved.</p>}
          {canChange && !open.length && file.status !== "failed" && <Notice tone="blush">Nothing is left to check on this file. Add an entry by hand, or set it aside.</Notice>}

          {canChange && (
            <Card className="space-y-2">
              {!isSheet && file.status !== "failed" && <ActionForm action={addEntryAction.bind(null, file.id)}><Submit variant="secondary" className="w-full" pendingText="Adding…">Add another entry from this file</Submit></ActionForm>}
              {ai && file.file_type !== "xls" && <ActionForm action={rereadAction.bind(null, file.id)}><Submit variant="secondary" className="w-full" pendingText="Reading… this can take a minute">Read it again</Submit></ActionForm>}
              <ActionForm action={setAsideAction.bind(null, file.id)}><Submit variant="ghost" className="w-full" pendingText="One moment…">Set aside the whole file</Submit></ActionForm>
              <p className="text-center text-xs text-taupe-deep">Set aside keeps the file but puts nothing in your books. You can bring it back any time.</p>
            </Card>
          )}
          {!write && <Notice tone="blush">Only the owner or a partner can save entries from a file.</Notice>}
        </div>
      </div>
    </div>
  );
}
