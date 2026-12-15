import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { Card, CardTitle, Notice, PageHeader } from "@/components/ui";
import { FIELDS, IMPORT_KINDS, type ImportKind } from "@/server/imports";
import { dataAccess, KIND_INFO, mayImport } from "../../access";
import { ImportWizard } from "./wizard";

export const metadata = { title: "Import" };

export default async function ImportPage({ params }: { params: Promise<{ kind: string }> }) {
  const { kind: raw } = await params;
  if (!(IMPORT_KINDS as string[]).includes(raw)) notFound();
  const kind = raw as ImportKind;
  const ctx = await requireUser();
  const access = dataAccess(ctx);
  if (!access.any) redirect("/?denied=financials");
  const info = KIND_INFO[kind];
  if (!mayImport(ctx, kind)) {
    return (
      <div>
        <PageHeader title={`Import ${info.title.toLowerCase()}`} back="/data" />
        <Notice tone="amber" title="Your account can't run this import">
          {kind === "inventory" ? "Inventory imports are for the owner, partners and inventory assistants." : "Importing purchases and sales changes the books, so it is for the owner or a partner with financial access."}
        </Notice>
      </div>
    );
  }
  const channels = kind === "sales"
    ? await ctx.db((tx) => tx<{ id: string; name: string; historical: boolean }[]>`select id, name, account_status = 'historical' as historical from channels order by sort, name`)
    : [];
  return (
    <div>
      <PageHeader title={`Import ${info.title.toLowerCase()}`} subtitle={info.blurb} back="/data" />
      <ImportWizard kind={kind} title={info.title} noun={info.noun} fields={FIELDS[kind]} canCost={kind !== "inventory" || access.cost} channels={channels.map((c) => ({ id: c.id, name: c.name, historical: c.historical }))} />
      <Card className="mt-6">
        <CardTitle>How to fill in the spreadsheet</CardTitle>
        <ul className="mt-2 list-disc space-y-1.5 pl-5 text-charcoal-soft">
          <li>Start from the <a className="underline" href={info.template} download>blank template</a>, or use your own spreadsheet: column names don&apos;t have to match, you&apos;ll pick them on the next screen.</li>
          <li>One row per line. The first row is the column names.</li>
          <li>Amounts can be typed as 12.50 or $1,234.50.</li>
          <li>If you don&apos;t know a cost, leave the cell empty. Empty means “not known yet”. Only type 0 if it really was free.</li>
          {kind !== "inventory" && <li>Dates can be 2026-03-14 or 3/14/2026.</li>}
          {kind === "inventory" && <>
            <li>Leave “item number” empty to get new numbers. Fill it in only for items that already wear a label; a number that is already in use is never reused.</li>
            <li>“Quantity” makes that many separate items, each with its own number.</li>
            <li>Condition is one of: new with tags, new without tags, like new, good, fair, poor, for parts.</li>
          </>}
          {kind === "purchases" && <li>An order or receipt number stops the same purchase being imported twice.</li>}
          {kind === "sales" && <>
            <li>Each row is one item sold. The item number must already be in the app.</li>
            <li>Importing a Whatnot report? Use the <a className="underline" href="/whatnot">Whatnot page</a> instead: it understands Whatnot&apos;s own file.</li>
          </>}
        </ul>
      </Card>
    </div>
  );
}
