import Link from "next/link";
import { redirect } from "next/navigation";
import { ClipboardCheck, Plus, Printer } from "lucide-react";
import { requireUser, can } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { Badge, Card, EmptyState, LinkButton, Notice, PageHeader, Progress, Row, SectionTitle, Stat, Thumb, buttonClass } from "@/components/ui";
import { LIST_TITLES, buildMap, fullness, isListKey, listFloorItems, recentAudits, storageOverview, type FloorItem, type Loc } from "@/server/locations";

export const metadata = { title: "Shelves & Bins" };
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const TILE: Record<string, string> = {
  empty: "border-taupe-soft bg-paper text-charcoal-soft",
  open: "border-taupe bg-taupe-soft/60 text-charcoal",
  some: "border-sage bg-sage-soft text-sage-deep",
  nearly: "border-amber bg-amber-soft text-[#8a6420]",
  full: "border-blush-deep bg-blush text-charcoal",
  over: "border-rose bg-rose-soft text-rose",
};

function Tile({ spot, label }: { spot: Loc; label: string }) {
  const f = fullness(spot.count, spot.capacity);
  const flag = f.level === "full" ? "Full" : f.level === "over" ? "Over" : f.level === "nearly" ? "Nearly full" : null;
  return (
    <Link href={`/locations/${encodeURIComponent(spot.code)}`} aria-label={`${spot.code}: ${spot.count} ${spot.count === 1 ? "item" : "items"}${spot.capacity !== null ? ` of ${spot.capacity}` : ""}. ${f.label}`}
      className={cn("flex min-h-[60px] min-w-[60px] flex-1 flex-col items-center justify-center rounded-xl border px-1.5 py-1 text-center transition hover:brightness-95 active:scale-[0.97]", TILE[f.level])}>
      <span className="text-[11px] font-medium leading-tight opacity-80">{label}</span>
      <span className="text-sm font-semibold tabular-nums leading-tight">{spot.count}{spot.capacity !== null ? `/${spot.capacity}` : ""}</span>
      {flag && <span className="text-[10px] font-semibold uppercase leading-tight tracking-wide">{flag}</span>}
    </Link>
  );
}

export default async function LocationsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  if (one(sp.new)) redirect(`/locations/new?kind=bin&code=${encodeURIComponent(one(sp.new))}`);
  const ctx = await requireUser();
  const list = isListKey(one(sp.list)) ? (one(sp.list) as keyof typeof LIST_TITLES) : null;
  const { overview, audits, listed } = await ctx.db(async (tx) => ({
    overview: await storageOverview(tx), audits: await recentAudits(tx, 5), listed: list ? await listFloorItems(tx, list) : ([] as FloorItem[]),
  }));
  const photos = await fileUrls(listed.map((i) => i.photo_path));
  const map = buildMap(overview.locations);
  const t = overview.totals;
  const canEdit = can(ctx, "inventory");
  const empty = overview.locations.length === 0;

  return (
    <div>
      <PageHeader title="Shelves & Bins" subtitle="Where everything lives." action={canEdit && !empty ? <LinkButton href="/locations/new" size="sm"><Plus className="h-4 w-4" aria-hidden /> Add</LinkButton> : undefined} />
      {one(sp.made) && <div className="mb-4"><Notice tone="sage" title={`${one(sp.made)} is set up`}>{Number(one(sp.n)) > 0 ? `${one(sp.n)} new ${Number(one(sp.n)) === 1 ? "spot" : "spots"} added. ` : "Everything was already there. "}<a className="font-medium underline underline-offset-4" href={`/api/labels/locations?under=${encodeURIComponent(one(sp.made))}`} target="_blank" rel="noopener">Print its labels</a></Notice></div>}
      {one(sp.archived) && <div className="mb-4"><Notice tone="sage">Archived. It no longer shows on the map.</Notice></div>}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="No shelf yet" value={t.unshelved.toLocaleString()} sub="items" href="/locations?list=unshelved" tone={t.unshelved ? undefined : "sage"} />
        <Stat label="Being processed" value={t.processing.toLocaleString()} sub="items" href="/locations?list=processing" />
        <Stat label="Waiting to ship" value={t.awaiting.toLocaleString()} sub="sold items" href="/locations?list=awaiting" />
        <Stat label="Missing" value={t.missing.toLocaleString()} sub="items" href="/locations?list=missing" tone={t.missing ? "rose" : "sage"} />
      </div>

      {list && (
        <section className="animate-rise">
          <SectionTitle action={<Link href="/locations" className="min-h-11 px-2 text-sm font-medium text-sage-deep underline underline-offset-4">Close</Link>}>{LIST_TITLES[list]}</SectionTitle>
          {listed.length === 0 ? <EmptyState title="Nothing here" body={list === "missing" ? "Nothing is marked missing." : list === "unshelved" ? "Every item on hand has a shelf or bin." : "No items right now."} />
            : <div className="space-y-2">
                {listed.map((i, n) => (
                  <Row key={i.id} href={`/inventory/${i.item_code}`}>
                    <Thumb src={photos[n]} alt="" className="h-14 w-14 shrink-0" />
                    <div className="min-w-0 flex-1"><div className="truncate font-medium">{i.display_name}</div>
                      <div className="text-sm tabular-nums text-charcoal-soft">{i.item_code}{i.size ? ` · ${i.size}` : ""}{i.color ? ` · ${i.color}` : ""}</div></div>
                    {i.location_code ? <Badge>{list === "missing" ? `Last in ${i.location_code}` : i.location_code}</Badge> : <Badge tone="amber">No shelf</Badge>}
                  </Row>
                ))}
                {listed.length >= 60 && <p className="px-1 text-sm text-charcoal-soft">Showing the first 60.</p>}
                {list === "unshelved" && <p className="px-1 text-sm text-charcoal-soft">To shelve one: scan the item, then scan the bin. Or open a bin below and scan items into it one after another.</p>}
              </div>}
        </section>
      )}

      {empty ? (
        <div className="mt-6"><EmptyState title="Let's set up your storage" body="Tell the app how many shelves and bins you have. It names them for you and makes the labels." action={canEdit ? <LinkButton href="/locations/new" size="lg">Add a shelving unit</LinkButton> : undefined} /></div>
      ) : (
        <>
          <SectionTitle>Space</SectionTitle>
          <Card className="space-y-2">
            {t.capacity > 0 ? <Progress value={t.occupied} max={t.capacity} label="Items in spots with a limit" tone={t.occupied / t.capacity >= 0.9 ? "amber" : "sage"} /> : <p className="text-charcoal-soft">No limits set yet. Open a bin to say how many items fit.</p>}
            <p className="text-sm text-charcoal-soft">
              {t.capacity > 0 && <>Room for about <strong className="font-semibold text-charcoal">{t.available.toLocaleString()}</strong> more. </>}
              {t.shelved.toLocaleString()} {t.shelved === 1 ? "item is" : "items are"} on a shelf or in a bin.
              {t.spotsWithoutLimit > 0 && ` ${t.spotsWithoutLimit} ${t.spotsWithoutLimit === 1 ? "spot has" : "spots have"} no limit set, so free space is a rough number.`}
            </p>
          </Card>

          <SectionTitle action={<div className="flex gap-2">
            <Link href="/locations/audit" className={buttonClass("secondary", "sm")}><ClipboardCheck className="h-4 w-4" aria-hidden /> Count a bin</Link>
            <Link href="/labels/bins" className={buttonClass("secondary", "sm")}><Printer className="h-4 w-4" aria-hidden /> Labels</Link>
          </div>}>Map</SectionTitle>
          <div className="mb-3 flex flex-wrap gap-x-3 gap-y-1.5 text-xs text-charcoal-soft" aria-label="What the colors mean">
            {([["empty", "Empty"], ["some", "Has room"], ["nearly", "Nearly full"], ["full", "Full"], ["over", "Over its limit"], ["open", "No limit set"]] as const).map(([k, label]) => (
              <span key={k} className="inline-flex items-center gap-1.5"><span className={cn("inline-block h-3.5 w-3.5 rounded border", TILE[k])} aria-hidden />{label}</span>
            ))}
          </div>
          <p className="mb-3 text-sm text-charcoal-soft">Each tile shows items inside, then how many fit. Tap one to open it.</p>

          {map.units.length > 0 && (
            <div className="-mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-3 sm:mx-0 sm:flex-wrap sm:px-0">
              {map.units.map((u) => (
                <Card key={u.unit.id} className="w-[min(86vw,22rem)] shrink-0 snap-start p-3 sm:p-4">
                  <div className="mb-2 flex items-baseline justify-between gap-2">
                    <Link href={`/locations/${encodeURIComponent(u.unit.code)}`} className="font-display text-xl">Unit {u.unit.code}</Link>
                    <span className="text-sm tabular-nums text-charcoal-soft">{u.count}{u.capacity !== null ? ` of ${u.capacity}` : ""} items</span>
                  </div>
                  {u.unit.name && <div className="-mt-1 mb-2 truncate text-sm text-charcoal-soft">{u.unit.name}</div>}
                  <div className="space-y-1.5">
                    {u.rows.map((r) => (
                      <div key={r.shelf.id} className="flex items-stretch gap-1.5">
                        <div className="flex w-9 shrink-0 items-center justify-center rounded-lg bg-ivory-deep text-xs font-medium text-charcoal-soft" title={`Shelf ${r.shelf.code}`}><span className="sr-only">Shelf </span>{r.shelf.code.split("-")[1]}</div>
                        <div className="flex flex-1 gap-1.5 overflow-x-auto">
                          {r.spots.map((s) => <Tile key={s.id} spot={s} label={s.id === r.shelf.id ? "Shelf" : `Bin ${s.code.split("-")[2] ?? s.code}`} />)}
                        </div>
                      </div>
                    ))}
                    {u.rows.length === 0 && <p className="text-sm text-charcoal-soft">No shelves yet.</p>}
                  </div>
                </Card>
              ))}
            </div>
          )}

          {map.racks.map((r) => (
            <Card key={r.rack.id} className="mt-3 p-3 sm:p-4">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <Link href={`/locations/${encodeURIComponent(r.rack.code)}`} className="font-display text-xl">Rack {r.rack.code}</Link>
                <span className="text-sm tabular-nums text-charcoal-soft">{r.count} hanging</span>
              </div>
              {r.rack.name && <div className="-mt-1 mb-2 truncate text-sm text-charcoal-soft">{r.rack.name}</div>}
              <div className="flex gap-1.5 overflow-x-auto border-t-4 border-taupe pt-2">
                {r.spots.map((s) => <Tile key={s.id} spot={s} label={`Section ${s.code.split("-")[1] ?? s.code}`} />)}
                {r.spots.length === 0 && <Tile spot={r.rack} label="Rack" />}
              </div>
            </Card>
          ))}

          {(map.stations.length > 0 || map.loose.length > 0) && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {map.stations.length > 0 && (
                <Card className="p-3 sm:p-4"><h3 className="mb-2 font-display text-xl">Stations</h3>
                  <div className="flex flex-wrap gap-1.5">{map.stations.map((s) => <Tile key={s.id} spot={s} label={s.name ?? s.code} />)}</div></Card>
              )}
              {map.loose.length > 0 && (
                <Card className="p-3 sm:p-4"><h3 className="mb-2 font-display text-xl">Other bins</h3>
                  <div className="flex flex-wrap gap-1.5">{map.loose.map((s) => <Tile key={s.id} spot={s} label={s.code} />)}</div></Card>
              )}
            </div>
          )}

          {map.areas.length > 0 && (
            <>
              <SectionTitle>Rooms and zones</SectionTitle>
              <div className="space-y-2">{map.areas.map((a) => {
                const inside = overview.locations.filter((l) => l.parent_id === a.id);
                return <Row key={a.id} href={`/locations/${encodeURIComponent(a.code)}`}><div className="min-w-0 flex-1"><div className="font-medium">{a.name ?? a.code}</div>
                  <div className="text-sm text-charcoal-soft">{a.kind === "room" ? "Room" : "Zone"} {a.code}{inside.length ? ` · holds ${inside.map((l) => l.code).join(", ")}` : ""}</div></div></Row>;
              })}</div>
            </>
          )}

          {audits.length > 0 && (
            <>
              <SectionTitle>Recent counts</SectionTitle>
              <div className="space-y-2">{audits.map((a) => (
                <Row key={a.id} href={a.code ? `/locations/${encodeURIComponent(a.code)}` : undefined}>
                  <div className="min-w-0 flex-1"><div className="font-medium">{a.code ?? "Removed spot"}</div>
                    <div className="text-sm text-charcoal-soft">{a.finished_at?.toLocaleDateString("en-US", { month: "short", day: "numeric" })} · found {a.found} of {a.expected}</div></div>
                  {(a.missing ?? 0) > 0 ? <Badge tone="rose">{a.missing} not found</Badge> : <Badge tone="sage">All there</Badge>}
                  {(a.unexpected ?? 0) > 0 && <Badge tone="amber">{a.unexpected} extra</Badge>}
                </Row>
              ))}</div>
            </>
          )}
        </>
      )}
    </div>
  );
}
