import Link from "next/link";
import { FileSpreadsheet, FileText, Image as ImageIcon } from "lucide-react";
import { can, requireFin } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { Badge, Card, EmptyState, Notice, PageHeader } from "@/components/ui";
import { cn } from "@/lib/cn";
import { aiConfigured } from "@/server/ai";
import { TAB_LABELS, inboxCounts, listInbox, type EntryKind, type InboxTab } from "@/server/inbox";
import { InboxUploader } from "./_ui/uploader";
import { Pager } from "../money/_ui/bits";
import { fmtMoment } from "../money/_ui/format";

export const metadata = { title: "Add from a file" };

const SHORT: Record<EntryKind, string> = {
  purchase: "Purchase", expense: "Expense", sale: "Sale", refund: "Refund", payout: "Payout", owner_money: "My own money", tax_payment: "Sales tax payment",
  bank_lines: "Bank or card statement", whatnot_report: "Whatnot report", csv_import: "Spreadsheet to import", unknown: "Not sure yet",
};
const TABS: InboxTab[] = ["review", "saved", "set_aside", "failed"];
const EMPTY: Record<InboxTab, { title: string; body: string }> = {
  review: { title: "Nothing waiting", body: "Add a receipt, report or statement above and it shows up here for you to check." },
  saved: { title: "Nothing saved from a file yet", body: "Once you check a file and save what's on it, it moves here with links to what it became." },
  set_aside: { title: "Nothing set aside", body: "Files you set aside wait here. Nothing from them is in your books." },
  failed: { title: "Every file could be opened", body: "If a file can't be opened at all, it shows up here with the reason." },
};
const STATE: Record<string, { label: string; tone: "amber" | "neutral" | "sage" | "rose" }> = {
  new: { label: "Just added", tone: "neutral" }, reading: { label: "Reading…", tone: "neutral" }, needs_review: { label: "Check and save", tone: "amber" },
  done: { label: "Saved", tone: "sage" }, set_aside: { label: "Set aside", tone: "neutral" }, failed: { label: "Couldn't read", tone: "rose" },
};

export default async function InboxPage({ searchParams }: { searchParams?: Promise<{ tab?: string; page?: string }> } = {}) {
  const ctx = await requireFin();
  const sp = (await searchParams) ?? {};
  const tab: InboxTab = (TABS as string[]).includes(sp.tab ?? "") ? (sp.tab as InboxTab) : "review";
  const { counts, list } = await ctx.db(async (tx) => ({ counts: await inboxCounts(tx), list: await listInbox(tx, tab, { page: sp.page }) }));
  const thumbs = await fileUrls(list.rows.map((r) => (r.file_type === "photo" ? r.view_path ?? (/heic/i.test(r.mime ?? "") ? null : r.storage_path) : null)));
  const write = can(ctx, "finance");
  const ai = aiConfigured();

  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Add from a file" subtitle="Drop in any receipt, report or statement. The app works out what it is, and you check it before anything is saved." />
      {write ? <Card className="mb-4"><InboxUploader ai={ai} /></Card>
        : <div className="mb-4"><Notice tone="blush">You can look at files here. Only the owner or a partner can add files or save them to the books.</Notice></div>}

      <nav className="mb-3 grid grid-cols-2 gap-1.5 sm:flex" aria-label="Files">
        {TABS.map((t) => (
          <Link key={t} href={t === "review" ? "/inbox" : `/inbox?tab=${t}`} aria-current={t === tab ? "page" : undefined}
            className={cn("flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-full px-4 text-sm font-medium", t === tab ? "bg-charcoal text-ivory" : "border border-taupe-soft bg-paper text-charcoal hover:bg-ivory-deep")}>
            {TAB_LABELS[t]}<span className={cn("rounded-full px-1.5 text-xs tabular-nums", t === tab ? "bg-ivory/20" : "bg-taupe-soft")}>{counts[t]}</span>
          </Link>
        ))}
      </nav>

      {list.rows.length === 0 ? <EmptyState title={EMPTY[tab].title} body={EMPTY[tab].body} /> : (
        <ul className="space-y-2">
          {list.rows.map((r, i) => {
            const s = STATE[r.status] ?? STATE.new;
            const Icon = r.file_type === "photo" ? ImageIcon : r.file_type === "pdf" || r.file_type === "txt" ? FileText : FileSpreadsheet;
            const what = r.first_kind && r.first_kind !== "unknown" ? SHORT[r.first_kind as EntryKind] : r.status === "failed" ? "Couldn't be opened" : "Not sure yet";
            return (
              <li key={r.id} className="rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper shadow-[var(--shadow-soft)]">
                <Link href={`/inbox/${r.id}`} className="flex min-h-16 items-center gap-3 p-3">
                  {thumbs[i] ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={thumbs[i]!} alt="" className="h-12 w-12 shrink-0 rounded-xl object-cover" />
                  ) : <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-ivory-deep"><Icon className="h-6 w-6 text-taupe-deep" aria-hidden /></span>}
                  <span className="min-w-0 flex-1">
                    <span className="flex items-start justify-between gap-2"><span className="min-w-0 truncate font-medium">{r.filename ?? "File"}</span><span className="shrink-0"><Badge tone={s.tone}>{s.label}</Badge></span></span>
                    <span className="block truncate text-sm text-charcoal-soft">{what}{r.proposed > 1 ? ` and ${r.proposed - 1} more` : ""}</span>
                    <span className="block text-xs text-taupe-deep">Added {fmtMoment(r.created_at)}</span>
                  </span>
                </Link>
                {r.links.length > 0 && (
                  <ul className="border-t border-taupe-soft/60 px-3 py-2 text-sm">
                    {r.links.slice(0, 4).map((l, k) => <li key={k}><Link href={l.href} className="flex min-h-11 items-center underline-offset-2 hover:underline">Became: {l.label}</Link></li>)}
                    {r.links.length > 4 && <li className="py-1 text-charcoal-soft">and {r.links.length - 4} more</li>}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Pager base="/inbox" params={{ tab: tab === "review" ? null : tab }} page={list.page} pages={list.pages} total={list.total} pageSize={list.pageSize} noun="file" />
    </div>
  );
}
