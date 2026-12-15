import { requireUser } from "@/lib/auth";
import { PageHeader } from "@/components/ui";
import { openAuditDraft } from "@/server/locations";
import { Audit } from "./audit";

export const metadata = { title: "Count a bin" };
type SP = Record<string, string | string[] | undefined>;

export default async function AuditPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const bin = Array.isArray(sp.bin) ? sp.bin[0] : sp.bin;
  const canCount = ctx.profile.role !== "accountant";
  // an unfinished count is kept on the server, so it is here whatever device or tab she comes back on
  const open = canCount ? await ctx.db((tx) => openAuditDraft(tx, ctx.userId, bin ?? null)) : null;
  return (
    <div>
      <PageHeader title="Count a bin" back="/locations" subtitle="Scan the bin, then scan every item in it. The app tells you what's missing and what doesn't belong." />
      <Audit initialBin={open ? open.location.code : bin ? bin.toUpperCase() : null} resuming={open ? open.scanned.length : null} canFix={canCount} />
    </div>
  );
}
