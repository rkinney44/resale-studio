import { requireUser } from "@/lib/auth";
import { Badge, Button, EmptyState, LinkButton, PageHeader } from "@/components/ui";
import { inbox } from "@/server/notify";
import { ActionForm } from "../_home/action-form";
import { readAction } from "./actions";

export const metadata = { title: "Heads Up" };

const KIND: Record<string, string> = {
  shipping_deadlines: "Shipping", sold_elsewhere: "Take down", missing_inventory: "Missing", unreconciled: "Bank", return_deadlines: "Returns",
  capacity: "Space", aged: "Older items", low_supplies: "Supplies", daily_summary: "Daily summary", weekly_summary: "Weekly summary",
};
const when = (d: Date) => new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" });

export default async function NotificationsPage() {
  const ctx = await requireUser();
  const { rows, unread } = await ctx.db((tx) => inbox(tx, { canFin: ctx.canFin, limit: 100 }));
  return (
    <div>
      <PageHeader title="Heads Up" subtitle={unread ? `${unread} new` : "You're up to date"} back="/more"
        action={<div className="flex gap-2">{ctx.isAdmin && <LinkButton href="/notifications/settings" variant="secondary" size="sm">Choose what I get</LinkButton>}</div>} />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <LinkButton href="/notifications/supplies" variant="secondary" size="sm">Shipping supplies</LinkButton>
        {unread > 0 && <ActionForm action={readAction}><Button type="submit" name="op" value="all" variant="ghost" size="sm">Mark all as read</Button></ActionForm>}
        <span className="ml-auto text-xs text-taupe-deep">Shown here in the app only for now. Email and phone alerts aren&apos;t set up.</span>
      </div>
      {rows.length === 0 ? (
        <EmptyState title="Nothing to flag" body="Reminders about shipping, returns, shelf space and supplies will appear here, a few at a time. There's nothing you need to do to turn them on." />
      ) : (
        <ul className="space-y-2">
          {rows.map((n) => (
            <li key={n.id} className={`rounded-2xl border p-3 ${n.read_at ? "border-taupe-soft/70 bg-paper/60" : "border-taupe bg-paper"}`}>
              <div className="flex flex-wrap items-center gap-2 text-xs text-taupe-deep">
                <Badge tone={n.read_at ? "neutral" : "blush"}>{KIND[n.kind] ?? "Note"}</Badge>
                {!n.read_at && <span className="font-semibold text-charcoal">New</span>}
                <span className="ml-auto">{when(n.created_at)}</span>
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
    </div>
  );
}
