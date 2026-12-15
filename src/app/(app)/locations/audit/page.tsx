import { requireUser } from "@/lib/auth";
import { PageHeader } from "@/components/ui";
import { Audit } from "./audit";

export const metadata = { title: "Count a bin" };
type SP = Record<string, string | string[] | undefined>;

export default async function AuditPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const bin = Array.isArray(sp.bin) ? sp.bin[0] : sp.bin;
  const canFix = ["owner", "partner", "inventory_assistant"].includes(ctx.profile.role);
  return (
    <div>
      <PageHeader title="Count a bin" back="/locations" subtitle="Scan the bin, then scan every item in it. The app tells you what's missing and what doesn't belong." />
      <Audit initialBin={bin ? bin.toUpperCase() : null} canFix={canFix} />
    </div>
  );
}
