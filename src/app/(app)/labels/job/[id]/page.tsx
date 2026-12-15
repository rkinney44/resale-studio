import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { fmtDateTime } from "@/lib/time";
import { PageHeader } from "@/components/ui";
import { FORMATS, PRINT_REASON_LABEL, getLabelJob, partsFor } from "@/server/labels";
import { JobClient } from "./job-client";

export const metadata = { title: "Print labels" };

const NOUN: Record<string, [string, string]> = {
  item: ["item label", "item labels"], hangtag: ["hangtag", "hangtags"], location: ["shelf or bin label", "shelf and bin labels"],
  lot: ["purchase label", "purchase labels"], show: ["show label", "show labels"],
};
const BACK: Record<string, string> = { item: "/labels/items", hangtag: "/labels/hangtags", location: "/labels/bins", lot: "/labels/purchases", show: "/labels/show" };

export default async function LabelJobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireUser();
  const job = await ctx.db((tx) => getLabelJob(tx, id));
  if (!job) notFound();
  const [one, many] = NOUN[job.kind] ?? NOUN.item;
  const parts = partsFor(job.label_count);
  return (
    <div>
      <PageHeader title="Print labels" back={BACK[job.kind] ?? "/labels"}
        subtitle={`${job.label_count.toLocaleString()} ${job.label_count === 1 ? one : many}${job.reprint && job.reason ? ` · printing again: ${PRINT_REASON_LABEL[job.reason].toLowerCase()}` : ""}`} />
      <JobClient jobId={job.id} status={job.status} count={job.label_count} noun={job.label_count === 1 ? one : many}
        paper={FORMATS[job.format].paper} formatName={FORMATS[job.format].name}
        parts={parts.map((p) => ({ part: p.part, of: p.of, first: p.from + 1, last: p.to }))}
        confirmedAt={job.confirmed_at ? fmtDateTime(job.confirmed_at) : null} canRecord={ctx.profile.role !== "accountant"} />
    </div>
  );
}
