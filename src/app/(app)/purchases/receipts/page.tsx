import { can, requireFin } from "@/lib/auth";
import { Badge, Card, EmptyState, Notice, PageHeader, Row, SectionTitle } from "@/components/ui";
import { aiConfigured } from "@/server/ai";
import { listUnmatchedDocumentsPage } from "@/server/purchases";
import { uploadReceiptAction } from "../actions";
import { UploadReceipt } from "../_ui/upload-receipt";
import { fmtMoment } from "../../money/_ui/format";
import { Pager } from "../../money/_ui/bits";

export const metadata = { title: "Receipts" };

const STATUS: Record<string, { label: string; tone: "amber" | "neutral" | "sage" }> = {
  extracted: { label: "Suggestions ready to check", tone: "amber" }, pending: { label: "Waiting to be read", tone: "neutral" },
  failed: { label: "Couldn't be read. Type it in", tone: "neutral" }, not_configured: { label: "Type in the details", tone: "neutral" }, verified: { label: "Checked", tone: "sage" },
};

export default async function ReceiptsPage({ searchParams }: { searchParams?: Promise<{ page?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const list = await ctx.db((tx) => listUnmatchedDocumentsPage(tx, { page: sp.page }));
  const docs = list.rows;
  const write = can(ctx, "finance"); const ai = aiConfigured();
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Receipts" subtitle="Add a receipt, check the details, and it becomes a purchase" back="/purchases" />
      {write && (
        <Card>
          <UploadReceipt action={uploadReceiptAction.bind(null, null)} ai={ai} />
          <div className="mt-3">
            {ai ? <Notice tone="blush">AI will suggest the supplier, date and amounts. They&apos;re only suggestions: you check them before anything is saved as a purchase.</Notice>
                : <Notice tone="blush" title="AI help isn't set up">That&apos;s fine. After uploading you&apos;ll see the receipt next to a short form and type the details yourself.</Notice>}
          </div>
        </Card>
      )}
      <SectionTitle>Waiting to be matched to a purchase</SectionTitle>
      {docs.length === 0 ? <EmptyState title="Nothing waiting" body="Every receipt you've added is attached to a purchase." /> : (
        <ul className="space-y-2">{docs.map((d) => { const s = STATUS[d.extract_status] ?? STATUS.pending; return (
          <li key={d.id}><Row href={`/purchases/receipts/${d.id}`}>
            <div className="min-w-0 flex-1"><div className="truncate font-medium">{d.filename ?? "Receipt"}</div><div className="text-sm text-charcoal-soft">{d.kind.replace(/_/g, " ")} · added {fmtMoment(d.created_at)}</div></div>
            <Badge tone={s.tone}>{s.label}</Badge>
          </Row></li>); })}</ul>
      )}
      <Pager base="/purchases/receipts" page={list.page} pages={list.pages} total={list.total} pageSize={list.pageSize} noun="receipt" />
    </div>
  );
}
