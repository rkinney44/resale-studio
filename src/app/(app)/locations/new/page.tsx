import { redirect } from "next/navigation";
import { requireUser, can } from "@/lib/auth";
import { PageHeader } from "@/components/ui";
import { holdingSpots } from "@/server/locations";
import { NewForms } from "./new-forms";

export const metadata = { title: "Add storage" };
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function NewLocationPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  if (!can(ctx, "inventory")) redirect("/locations");
  const spots = await ctx.db((tx) => holdingSpots(tx));
  const areas = spots.filter((s) => s.kind === "room" || s.kind === "zone").map((s) => ({ id: s.id, label: s.name ? `${s.name} (${s.code})` : s.code }));
  const kind = ["unit", "rack", "bin", "station", "room"].includes(one(sp.kind)) ? one(sp.kind) : "unit";
  return (
    <div>
      <PageHeader title="Add storage" back="/locations" subtitle="Pick what you're adding. The app names each spot and can print its labels." />
      <NewForms initialKind={kind as "unit" | "rack" | "bin" | "station" | "room"} initialCode={one(sp.code).toUpperCase().slice(0, 20)} areas={areas} taken={spots.map((s) => s.code)} />
    </div>
  );
}
