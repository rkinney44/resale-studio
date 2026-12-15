import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { fmtDateTime } from "@/lib/time";
import { Badge, Button, EmptyState, LinkButton, PageHeader } from "@/components/ui";
import { deliveryState, inbox, INBOX_PAGE } from "@/server/notify";
import { ActionForm } from "../_home/action-form";
import { readAction } from "./actions";

export const metadata = { title: "Heads Up" };

const KIND: Record<string, string> = {
  shipping_deadlines: "Shipping", sold_elsewhere: "Take down", missing_inventory: "Missing", unreconciled: "Bank", return_deadlines: "Returns",
  capacity: "Space", aged: "Older items", low_supplies: "Supplies", daily_summary: "Daily summary", weekly_summary: "Weekly summary",
  finance_exceptions: "To review", backup_overdue: "Backup", job_failed: "Behind the scenes",
};

export default async function NotificationsPage({ searchParams }: { searchParams: Promise<{ before?: string; show?: string }> }) {
  const ctx = await requireUser();
  const sp = await searchParams;
  const unreadOnly = sp.show === "new";
  // Which notices this person may see at all is decided by the database, not here.
  const { rows, unread, total, next } = await ctx.db((tx) => inbox(tx, { limit: INBOX_PAGE, before: sp.before, unreadOnly }));
  const alerts = await deliveryState();
  const href = (patch: { before?: string | null; show?: string | null }) => {
    const qs = new URLSearchParams();
    const show = patch.show === undefined ? (unreadOnly ? "new" : "") : patch.show ?? "";
    if (show) qs.set("show", show);
    if (patch.before) qs.set("before", patch.before);
    const s = qs.toString();
    return s ? `/notifications?${s}` : "/notifications";
  };
  return (
    <div>
      <PageHeader title="Heads Up" subtitle={unread ? `${unread} new` : "You're up to date"} back="/more"
        action={<div className="flex gap-2">{ctx.isAdmin && <LinkButton href="/notifications/settings" variant="secondary" size="sm">Choose what I get</LinkButton>}</div>} />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <LinkButton href="/notifications/supplies" variant="secondary" size="sm">Shipping supplies</LinkButton>
        {unread > 0 && <ActionForm action={readAction}><Button type="submit" name="op" value="all" variant="ghost" size="sm">Mark all as read</Button></ActionForm>}
        <span className="ml-auto text-xs text-taupe-deep">{alerts === "connected" ? "Shown here, and sent by email or to your phone for the kinds you chose in Settings." : alerts === "not_connected" ? "Shown here in the app. Email and phone alerts aren't connected yet." : "Shown here in the app only for now. Email and phone alerts aren't set up."}</span>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
        <Link href={href({ show: null })} aria-current={unreadOnly ? undefined : "true"} className={unreadOnly ? "text-charcoal-soft underline" : "font-semibold"}>Everything</Link>
        <Link href={href({ show: "new" })} aria-current={unreadOnly ? "true" : undefined} className={unreadOnly ? "font-semibold" : "text-charcoal-soft underline"}>New only ({unread.toLocaleString("en-US")})</Link>
        {total > 0 && <span className="ml-auto text-taupe-deep">{rows.length < total || sp.before ? `Showing ${rows.length} of ${total.toLocaleString("en-US")}` : `All ${total.toLocaleString("en-US")}`}</span>}
      </div>
      {rows.length === 0 && (sp.before || unreadOnly) ? (
        <EmptyState title={unreadOnly ? "Nothing new" : "No older notes"} body={unreadOnly ? "You've seen everything. Older notes are still under Everything." : "That's the end of the list."} action={<LinkButton href="/notifications" variant="secondary">See everything</LinkButton>} />
      ) : rows.length === 0 ? (
        <EmptyState title="Nothing to flag" body="Reminders about shipping, returns, shelf space and supplies will appear here, a few at a time. There's nothing you need to do to turn them on." />
      ) : (
        <ul className="space-y-2">
          {rows.map((n) => (
            <li key={n.id} className={`rounded-2xl border p-3 ${n.read_at ? "border-taupe-soft/70 bg-paper/60" : "border-taupe bg-paper"}`}>
              <div className="flex flex-wrap items-center gap-2 text-xs text-taupe-deep">
                <Badge tone={n.read_at ? "neutral" : "blush"}>{KIND[n.kind] ?? "Note"}</Badge>
                {!n.read_at && <span className="font-semibold text-charcoal">New</span>}
                <span className="ml-auto">{fmtDateTime(n.created_at)}</span>
              </div>
              <div className={`mt-1.5 ${n.read_at ? "text-charcoal-soft" : "font-medium"}`}>{n.title}</div>
              {n.body && <div className="text-sm text-charcoal-soft">{n.body}</div>}
              <ActionForm action={readAction} className="mt-2">
                <input type="hidden" name="id" value={n.id} />
                <input type="hidden" name="link" value={n.link ?? ""} />
                <div className="flex gap-2">
                  {n.link && <Button type="submit" name="op" value="open" size="sm" variant="secondary">Take me there</Button>}
                  {!n.read_at && <Button type="submit" name="op" value="read" size="sm" variant="ghost">Mark as read</Button>}
                </div>
              </ActionForm>
            </li>
          ))}
        </ul>
      )}
      {(next || sp.before) && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {sp.before && <Link href={href({})} className="text-sm underline">Back to the newest</Link>}
          {next && <Link href={href({ before: next })} className="inline-flex min-h-11 items-center rounded-full border border-taupe-soft bg-paper px-4 font-medium hover:bg-ivory-deep">Older notes</Link>}
        </div>
      )}
    </div>
  );
}
