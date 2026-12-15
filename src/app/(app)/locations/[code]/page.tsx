import Link from "next/link";
import { ClipboardCheck, Printer } from "lucide-react";
import { requireUser, can } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { fmtDate, fmtDay } from "@/lib/time";
import { Badge, Card, EmptyState, LinkButton, Notice, PageHeader, Progress, Row, SectionTitle, Thumb, buttonClass } from "@/components/ui";
import { fullness, holdingSpots, locationDetail } from "@/server/locations";
import { BinTools } from "./bin-tools";

type Params = { code: string };
const KIND: Record<string, string> = { room: "Room", zone: "Zone", unit: "Shelving unit", shelf: "Shelf", bin: "Bin", rack: "Garment rack", hanging: "Hanging section", station: "Station" };
const REASON: Record<string, string> = { move: "Moved", scan: "Scanned in", batch_move: "Moved with the whole bin", audit: "Found here during a count" };

export async function generateMetadata({ params }: { params: Promise<Params> }) {
  return { title: decodeURIComponent((await params).code).toUpperCase() };
}

export default async function LocationPage({ params }: { params: Promise<Params> }) {
  const code = decodeURIComponent((await params).code);
  const ctx = await requireUser();
  const { d, spots } = await ctx.db(async (tx) => ({ d: await locationDetail(tx, code), spots: await holdingSpots(tx) }));
  if (!d) {
    return (
      <div>
        <PageHeader title={code.toUpperCase()} back="/locations" />
        <EmptyState title="That shelf or bin isn't set up yet" body="Add it and you can start putting items in it right away."
          action={can(ctx, "inventory") ? <LinkButton href={`/locations?new=${encodeURIComponent(code.toUpperCase())}`}>Add {code.toUpperCase()}</LinkButton> : undefined} />
      </div>
    );
  }
  const { loc, items, missingHere, children, movements, lastAudit, rollup } = d;
  const photos = await fileUrls(items.map((i) => i.photo_path));
  // A shelf or unit with spots inside it shows the space of everything inside, counted once at the most specific
  // level that has a limit (bins before the shelf). A plain bin shows its own.
  const nested = children.length > 0;
  const cap = nested ? (rollup.capacity > 0 ? rollup.capacity : null) : loc.capacity;
  const used = nested ? (cap !== null ? rollup.occupied : rollup.count) : items.length;
  const f = fullness(used, cap);
  const canEdit = can(ctx, "inventory"), canMove = ctx.profile.role !== "accountant";
  const group = ["unit", "rack", "room", "zone"].includes(loc.kind);
  const childTotal = children.reduce((s, c) => s + c.count, 0);

  return (
    <div>
      <PageHeader title={loc.code} back={loc.parent_code ? `/locations/${encodeURIComponent(loc.parent_code)}` : "/locations"}
        subtitle={[KIND[loc.kind] ?? "Spot", loc.name, loc.parent_code ? `in ${loc.parent_code}` : null].filter(Boolean).join(" · ")} />
      {loc.archived && <div className="mb-4"><Notice tone="amber" title="This one is archived">It no longer shows on the map. Adding it again from &ldquo;Add storage&rdquo; brings it back.</Notice></div>}

      <Card className="space-y-3">
        {cap !== null
          ? <Progress value={used} max={cap} label={nested ? "Space used inside" : "Items here"} tone={f.level === "over" || f.level === "full" ? "blush" : f.level === "nearly" ? "amber" : "sage"} />
          : <div className="flex items-baseline justify-between"><span>{nested ? "Items here and inside" : "Items here"}</span><span className="font-display text-2xl tabular-nums">{used}</span></div>}
        {nested && <p className="text-sm text-charcoal-soft">{rollup.count.toLocaleString()} {rollup.count === 1 ? "item" : "items"} in total{items.length ? `, ${items.length.toLocaleString()} sitting right here and not in a spot inside` : ""}.{loc.capacity !== null && cap !== loc.capacity ? " The limits on the spots inside are used, so nothing is counted twice." : ""}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={f.level === "over" ? "rose" : f.level === "full" ? "blush" : f.level === "nearly" ? "amber" : f.level === "open" || f.level === "empty" ? "neutral" : "sage"}>{f.label}</Badge>
          {lastAudit?.finished_at && <span className="text-sm text-charcoal-soft">Last counted {fmtDate(lastAudit.finished_at)}</span>}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <a href={`/api/labels/locations?${group ? "under" : "codes"}=${encodeURIComponent(loc.code)}`} target="_blank" rel="noopener" className={buttonClass("secondary", "md")}><Printer className="h-5 w-5" aria-hidden /> {group ? "Print all labels" : "Print label"}</a>
          {!group && <Link href={`/locations/audit?bin=${encodeURIComponent(loc.code)}`} className={buttonClass("secondary", "md")}><ClipboardCheck className="h-5 w-5" aria-hidden /> Count it</Link>}
        </div>
        <p className="text-sm text-charcoal-soft">The label opens as a PDF in your usual label size. To pick another size, use <Link href={`/labels/bins?codes=${encodeURIComponent(loc.code)}`} className="font-medium text-sage-deep underline underline-offset-4">Shelf and bin labels</Link>.</p>
      </Card>

      {children.length > 0 && (
        <>
          <SectionTitle>Inside {loc.code}</SectionTitle>
          <p className="-mt-1 mb-2 text-sm text-charcoal-soft">{childTotal} {childTotal === 1 ? "item" : "items"} directly in these spots.</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {children.map((c) => { const cf = fullness(c.count, c.capacity); return (
              <Row key={c.id} href={`/locations/${encodeURIComponent(c.code)}`} className="flex-col items-start gap-0.5">
                <span className="font-medium tabular-nums">{c.code}</span>
                <span className="text-sm tabular-nums text-charcoal-soft">{c.count}{c.capacity !== null ? ` of ${c.capacity}` : ""} · {cf.label}</span>
              </Row>); })}
          </div>
        </>
      )}

      {canMove && !loc.archived && (
        <BinTools loc={{ id: loc.id, code: loc.code, name: loc.name, capacity: loc.capacity }} count={items.length} canEdit={canEdit} canArchive={canEdit && items.length === 0}
          others={spots.filter((s) => s.id !== loc.id && !["unit", "rack", "room", "zone"].includes(s.kind)).map((s) => ({ code: s.code, name: s.name }))} />
      )}

      <SectionTitle>What&rsquo;s here</SectionTitle>
      {items.length === 0
        ? <EmptyState title="Nothing here yet" body={group ? "Items go in the shelves and bins inside it." : "Scan items into it above, or scan an item and then this label from the Scan tab."} />
        : <div className="grid grid-cols-3 gap-3 sm:grid-cols-5">
            {items.map((i, n) => (
              <Link key={i.id} href={`/inventory/${i.item_code}`} className="group block">
                <Thumb src={photos[n]} alt={i.display_name} />
                <div className="mt-1 truncate text-sm font-medium group-hover:underline">{i.display_name}</div>
                <div className="truncate text-xs tabular-nums text-charcoal-soft">{i.item_code}{i.size ? ` · ${i.size}` : ""}</div>
                {i.status === "sold" && <Badge tone="blush" className="mt-0.5">Sold, to ship</Badge>}
              </Link>
            ))}
          </div>}

      {missingHere.length > 0 && (
        <>
          <SectionTitle>Missing, last seen here</SectionTitle>
          <div className="space-y-2">{missingHere.map((i) => (
            <Row key={i.id} href={`/inventory/${i.item_code}`}><div className="min-w-0 flex-1"><div className="truncate font-medium">{i.display_name}</div><div className="text-sm tabular-nums text-charcoal-soft">{i.item_code}</div></div><Badge tone="rose">Missing</Badge></Row>
          ))}</div>
          <p className="mt-2 text-sm text-charcoal-soft">If one turns up, just scan it into any bin and it&rsquo;s marked found.</p>
        </>
      )}

      {movements.length > 0 && (
        <>
          <SectionTitle>Recent movement</SectionTitle>
          <ul className="space-y-1.5 text-sm">
            {movements.map((m, n) => (
              <li key={n} className="flex items-baseline justify-between gap-3 rounded-xl bg-paper px-3 py-2">
                <span className="min-w-0"><span className="font-medium tabular-nums">{m.item_code}</span>{" "}
                  <span className="text-charcoal-soft">{m.to_code === loc.code ? `came in${m.from_code ? ` from ${m.from_code}` : ""}` : `went to ${m.to_code ?? "no shelf"}`} · {REASON[m.reason] ?? m.reason.replace(/_/g, " ")}{m.moved_by_name ? ` by ${m.moved_by_name}` : ""}</span></span>
                <time className="shrink-0 text-xs text-taupe-deep" dateTime={m.moved_at.toISOString()}>{fmtDay(m.moved_at)}</time>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
