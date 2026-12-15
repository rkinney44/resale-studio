import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireFin } from "@/lib/auth";
import { fileUrl } from "@/lib/storage";
import { Notice, PageHeader } from "@/components/ui";
import { bankAccounts } from "@/server/accounting";
import { FIELDS } from "@/server/imports";
import { SALES_FIELDS } from "@/server/whatnot";
import { SHEET_ROUTE_LABELS, getInboxFile, handoffPath, type SheetRoute } from "@/server/inbox";
import { KIND_INFO } from "../../../data/access";
import { Handoff } from "../../_ui/handoff";

export const metadata = { title: "Bring in a spreadsheet" };

export default async function InboxImportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ entry?: string }> }) {
  const ctx = await requireFin();
  const { id } = await params; const { entry: entryId } = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !entryId || !/^[0-9a-f-]{36}$/i.test(entryId)) notFound();
  const got = await ctx.db(async (tx) => {
    const r = await getInboxFile(tx, id);
    if (!r) return null;
    const e = r.entries.find((x) => x.id === entryId);
    if (!e) return null;
    const route = (e.data.route ?? null) as SheetRoute | null;
    return {
      ...r, e, route,
      accounts: route === "bank_lines" ? await bankAccounts(tx) : [],
      shows: route === "whatnot_report" ? await tx<{ id: string; title: string }[]>`select id, title from shows where status in ('live','ended') order by scheduled_at desc nulls last, created_at desc limit 40` : [],
      channels: route === "sales" ? await tx<{ id: string; name: string; historical: boolean }[]>`select id, name, account_status = 'historical' as historical from channels order by sort, name` : [],
    };
  });
  if (!got) notFound();
  const { file, e, route } = got;
  const back = `/inbox/${file.id}`;
  if (!can(ctx, "finance")) return <div><PageHeader title="Bring in a spreadsheet" back={back} /><Notice tone="blush">Only the owner or a partner can bring spreadsheets into the books.</Notice></div>;
  if (!route) return <div><PageHeader title="Bring in a spreadsheet" back={back} /><Notice tone="amber">Choose what this spreadsheet is first.</Notice></div>;
  if (e.status === "confirmed") return (
    <div><PageHeader title="Bring in a spreadsheet" back={back} />
      <Notice tone="sage" title="Already brought in">{e.linked_href ? <Link className="underline" href={e.linked_href}>{e.linked_label}</Link> : e.linked_label}. <Link className="font-medium underline" href="/inbox">Back to Add from a file</Link></Notice></div>);
  const url = await fileUrl(handoffPath(file));
  if (!url) return <div><PageHeader title="Bring in a spreadsheet" back={back} /><Notice tone="rose">The file couldn&apos;t be loaded.</Notice></div>;
  const name = file.file_type === "xlsx" ? `${(file.filename ?? "sheet").replace(/\.xlsx$/i, "")}.csv` : (file.filename ?? "file.csv");
  const wizardKind = route === "inventory" || route === "purchases" || route === "sales" ? route : null;
  return (
    <div className={route === "bank_lines" ? "mx-auto max-w-2xl" : undefined}>
      <PageHeader title={SHEET_ROUTE_LABELS[route]} subtitle="Check how the file was read, then confirm. Lines already in your books are skipped." back={back} />
      <Handoff fileId={file.id} entryId={e.id} route={route} file={{ url, name }}
        bank={route === "bank_lines" ? { accounts: got.accounts } : undefined}
        whatnot={route === "whatnot_report" ? { fields: SALES_FIELDS.map((f) => ({ key: f.key, label: f.label, required: !!f.required })), shows: got.shows } : undefined}
        wizard={wizardKind ? { kind: wizardKind, title: KIND_INFO[wizardKind].title, noun: KIND_INFO[wizardKind].noun, fields: FIELDS[wizardKind], canCost: true, channels: got.channels } : undefined} />
    </div>
  );
}
