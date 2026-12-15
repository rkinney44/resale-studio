import { requireUser } from "@/lib/auth";
import { EmptyState, LinkButton, PageHeader } from "@/components/ui";
import { STICKER_FORMATS, getLabelSettings } from "@/server/labels";
import { buildMap, storageOverview } from "@/server/locations";
import { formatOptions } from "../formats";
import { BinPicker, type PickGroup } from "./bin-picker";

export const metadata = { title: "Shelf and bin labels" };
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function BinLabelsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const { settings, overview } = await ctx.db(async (tx) => ({ settings: await getLabelSettings(tx), overview: await storageOverview(tx) }));
  const map = buildMap(overview.locations);
  const groups: PickGroup[] = [
    ...map.units.map((u) => ({ title: `Shelving unit ${u.unit.code}${u.unit.name ? ` · ${u.unit.name}` : ""}`, spots: [...u.rows].reverse().flatMap((r) => r.spots).map((s) => ({ code: s.code, name: s.name })) })),
    ...map.racks.map((r) => ({ title: `Rack ${r.rack.code}${r.rack.name ? ` · ${r.rack.name}` : ""}`, spots: (r.spots.length ? r.spots : [r.rack]).map((s) => ({ code: s.code, name: s.name })) })),
    ...(map.stations.length ? [{ title: "Stations", spots: map.stations.map((s) => ({ code: s.code, name: s.name })) }] : []),
    ...(map.loose.length ? [{ title: "Other bins", spots: map.loose.map((s) => ({ code: s.code, name: s.name })) }] : []),
    ...(map.areas.length ? [{ title: "Rooms and zones", spots: map.areas.map((s) => ({ code: s.code, name: s.name })) }] : []),
  ].filter((g) => g.spots.length);
  const pre = one(sp.codes).split(/[\s,;]+/).filter(Boolean).map((c) => c.toUpperCase());

  return (
    <div>
      <PageHeader title="Shelf and bin labels" back="/labels" subtitle="Big, easy to read labels. Scanning one tells the app which shelf or bin you mean." />
      {groups.length === 0
        ? <EmptyState title="No shelves or bins yet" body="Set up your storage first. It takes about a minute." action={<LinkButton href="/locations/new">Add a shelving unit</LinkButton>} />
        : <BinPicker groups={groups} preselected={pre} formats={formatOptions(STICKER_FORMATS)} defaults={settings} />}
    </div>
  );
}
