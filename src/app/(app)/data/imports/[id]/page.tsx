import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { Badge, buttonClass, Card, CardTitle, Notice, PageHeader } from "@/components/ui";
import { fmtDate } from "@/lib/time";
import { getBatch, IMPORT_KINDS } from "@/server/imports";
import { dataAccess } from "../../access";
import { RollbackButton } from "./rollback";

export const metadata = { title: "Import details" };

export default async function BatchPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireUser();
  const access = dataAccess(ctx);
  if (!access.any) redirect("/?denied=financials");
  const batch = await ctx.db((tx) => getBatch(tx, id));
  if (!batch) notFound();
  const mine = (IMPORT_KINDS as string[]).includes(batch.kind);
  const errors = Array.isArray(batch.errors) ? batch.errors : [];
  return (
    <div>
      <PageHeader title={batch.filename || "Import"} subtitle={`${batch.kind} import on ${fmtDate(batch.created_at)}${batch.created_by_name ? ` by ${batch.created_by_name}` : ""}`} back="/data" />
      <Card>
        <div className="flex items-center justify-between"><CardTitle>Result</CardTitle>{batch.status === "rolled_back" ? <Badge tone="amber">Rolled back</Badge> : batch.in_progress ? <Badge tone="amber">Not finished</Badge> : <Badge tone="sage">In place</Badge>}</div>
        <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[["Rows in file", batch.rows_total], ["Imported", batch.rows_imported], ["Skipped (already imported)", batch.rows_skipped_duplicate], ["Left out", batch.rows_failed]].map(([k, v]) => (
            <div key={k} className="rounded-2xl bg-ivory-deep p-3"><dt className="text-xs text-taupe-deep">{k}</dt><dd className="font-display text-2xl tabular-nums">{Number(v).toLocaleString()}</dd></div>
          ))}
        </dl>
      </Card>
      {batch.in_progress && (
        <div className="mt-4"><Notice tone="amber" title="This import stopped partway">
          It got to row {batch.rows_done.toLocaleString()} of {batch.rows_total.toLocaleString()}. What it saved is in place and listed above. You can undo all of it below, then import the file again. Importing the same file again without undoing is also safe: rows that already went in are skipped.
        </Notice></div>
      )}
      {errors.length > 0 && (
        <Card className="mt-4">
          <div className="flex items-start justify-between gap-3"><CardTitle>Rows that were left out</CardTitle><a className={buttonClass("secondary", "sm")} href={`/api/data/imports/${batch.id}/errors`} download>Download list</a></div>
          <ul className="mt-2 divide-y divide-taupe-soft">{errors.slice(0, 100).map((e, i) => <li key={i} className="py-2"><span className="font-medium">Row {e.row}:</span> {e.message}{e.needs_review && <span className="block text-sm text-charcoal-soft">{e.exception_id ? "Waiting in Needs review under Money." : "Needs a look: it could not be added to the review list, so it is kept here."}</span>}</li>)}</ul>
          {errors.length > 100 && <p className="mt-2 text-sm text-charcoal-soft">And {errors.length - 100} more in the download.</p>}
        </Card>
      )}
      {batch.status === "committed" && mine && (batch.rows_imported > 0 || batch.in_progress) && (
        <Card className="mt-4">
          <CardTitle>Undo this import</CardTitle>
          <p className="mt-1 text-charcoal-soft">
            {batch.kind === "inventory" && "Rolling back marks the items from this import as removed. Items are never deleted, and their numbers are never given to anything else. Blank labels the import filled in go back to being blank labels, as long as nothing else has touched them. Products and shelves the import created stay."}
            {batch.kind === "purchases" && "Rolling back removes the purchases this import added, as long as no items or receipts have been attached to them. Suppliers it created stay."}
            {batch.kind === "sales" && "Rolling back cancels the sales from this import and puts the items, their orders and their listings back the way they were, and removes the take-down reminders those sales raised. A listing you already took down on the marketplace stays down. It can't go ahead if any of these sales has shipped or been refunded since: the screen will say which rows."}
            {" "}It only goes ahead if nothing has been built on top of the import since. After a rollback the same file can be imported again.
          </p>
          <div className="mt-3">{access.rollback ? <RollbackButton batchId={batch.id} kind={batch.kind} /> : <Notice tone="amber">Only the owner or a partner can roll back an import.</Notice>}</div>
        </Card>
      )}
      {batch.status === "committed" && !mine && <p className="mt-4 text-sm text-charcoal-soft">This import was made by another part of the app and is managed there.</p>}
    </div>
  );
}
