import { requireUser } from "@/lib/auth";
import { PageHeader } from "@/components/ui";
import { ScanClient } from "./scan-client";

export const metadata = { title: "Scan" };

export default async function ScanPage({ searchParams }: { searchParams: Promise<{ mode?: string }> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const canMove = ctx.profile.role !== "accountant";
  return (
    <div>
      <PageHeader title="Scan" subtitle="Scan any label or barcode: an item, a bin, a tag or a purchase." />
      <ScanClient canMove={canMove} canFin={ctx.canFin} initialMode={sp.mode === "shelve" && canMove ? "shelve" : "lookup"} />
    </div>
  );
}
