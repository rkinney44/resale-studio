import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { EmptyState, LinkButton, Notice, PageHeader } from "@/components/ui";
import { groupUpdateTasks, listUpdateTasks } from "@/server/listings";
import { UpdateInbox } from "../../orders/_components/update-inbox";

export const metadata = { title: "Listings to update" };

export default async function ListingTasksPage() {
  const ctx = await requireUser();
  const tasks = await ctx.db((tx) => listUpdateTasks(tx));
  const urls = await fileUrls(tasks.map((t) => t.photo_path));
  const photos: Record<string, string | null> = Object.fromEntries(tasks.map((t, n) => [t.id, urls[n]]));
  const canFulfill = can(ctx, "fulfill");
  return (
    <div>
      <PageHeader title="Listings to update" subtitle="Changes to make on each marketplace, one site at a time." back="/listings" />
      {!canFulfill && <div className="mb-4"><Notice tone="blush">Your account can see this list but can&apos;t mark things done.</Notice></div>}
      {tasks.length === 0
        ? <EmptyState title="Nothing to update" body="When something sells, goes on hold or needs a new price while it's listed somewhere, the change to make shows up here." action={<LinkButton href="/listings" variant="secondary">Back to listings</LinkButton>} />
        : <UpdateInbox groups={groupUpdateTasks(tasks)} photos={photos} canFulfill={canFulfill} isAdmin={ctx.isAdmin} />}
      {tasks.length >= 300 && <p className="mt-3 text-center text-sm text-charcoal-soft">Showing the 300 most pressing. More appear as these are done.</p>}
      <p className="mt-6 text-xs text-taupe-deep">Every marketplace is updated by hand today: no connection that changes listings for you is set up. If one is added later, its marketplace will say “Updates automatically” and its changes will stop appearing here.</p>
    </div>
  );
}
