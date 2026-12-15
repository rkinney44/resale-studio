import Link from "next/link";
import { Search } from "lucide-react";
import { can, requireUser } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { Badge, EmptyState, Input, LinkButton, PageHeader, Select, Thumb, buttonClass } from "@/components/ui";
import { listLocations, searchItems, type ItemCard } from "@/server/inventory";
import { STATUS_GROUPS, statusLabel, statusTone } from "./shared";

export const metadata = { title: "Inventory" };

type SP = { q?: string; status?: string; bin?: string; nophotos?: string; noshelf?: string; nocost?: string; before?: string; variant?: string };

function href(sp: SP, patch: Partial<SP>) {
  const next: Record<string, string | undefined> = { ...sp, before: undefined, ...patch };
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(next)) if (v) qs.set(k, v);
  const s = qs.toString();
  return s ? `/inventory?${s}` : "/inventory";
}

function Chip({ on, href: to, children }: { on: boolean; href: string; children: React.ReactNode }) {
  return (
    <Link href={to} aria-current={on ? "true" : undefined} scroll={false}
      className={cn("inline-flex min-h-11 shrink-0 items-center rounded-full border px-4 text-[15px] transition", on ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper hover:border-taupe")}>
      {on && <span className="sr-only">Selected: </span>}{children}
    </Link>
  );
}

function ItemTile({ item, src }: { item: ItemCard; src: string | null }) {
  const sold = item.status === "sold";
  return (
    <Link href={`/inventory/${item.item_code}`} className="group block rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-2 shadow-[var(--shadow-soft)] transition hover:border-taupe active:scale-[0.99]">
      <div className="relative">
        <Thumb src={src} alt={item.display_name} />
        <span className="absolute left-2 top-2"><Badge tone={statusTone(item.status)}>{statusLabel(item.status)}</Badge></span>
      </div>
      <div className="px-1 pb-1 pt-2">
        <div className="truncate font-medium leading-snug">{item.display_name}</div>
        <div className="truncate text-sm text-charcoal-soft">{[item.brand, item.size, item.color].filter(Boolean).join(" · ") || "No details yet"}</div>
        <div className="mt-1 flex items-center justify-between gap-2 text-sm">
          <span className="tabular-nums text-taupe-deep">{item.item_code}</span>
          <span className={cn("truncate font-medium", sold ? "rounded-full bg-amber-soft px-2 text-[#8a6420]" : item.location_code ? "text-sage-deep" : "text-taupe-deep")}>
            {item.location_code ?? (["in_stock", "processing", "listed", "reserved", "sold", "returned"].includes(item.status) ? "No shelf yet" : "")}
          </span>
        </div>
      </div>
    </Link>
  );
}

export default async function InventoryPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const q = (sp.q ?? "").trim().slice(0, 200);
  const before = sp.before && /^\d+$/.test(sp.before) ? Number(sp.before) : null;
  const filters = { q, status: sp.status, locationId: sp.bin, variantId: sp.variant, noPhotos: sp.nophotos === "1", noShelf: sp.noshelf === "1", costUnknown: ctx.canFin && sp.nocost === "1", before };
  const { result, locations } = await ctx.db(async (tx) => ({ result: await searchItems(tx, filters, { canFin: ctx.canFin }), locations: await listLocations(tx) }));
  const shown = result.exact && !result.items.some((i) => i.id === result.exact!.id) ? [result.exact, ...result.items] : result.items;
  const urls = await fileUrls(shown.map((i) => i.photo_path));
  const filtered = !!(q || sp.status || sp.bin || sp.variant || filters.noPhotos || filters.noShelf || filters.costUnknown);
  const canAdd = can(ctx, "inventory");

  return (
    <div>
      <PageHeader title="Inventory" subtitle="Everything you have, and where it is." action={canAdd ? <LinkButton href="/add" size="sm">Add item</LinkButton> : undefined} />

      <form action="/inventory" method="get" role="search" className="mb-3">
        {sp.status && <input type="hidden" name="status" value={sp.status} />}
        {sp.bin && <input type="hidden" name="bin" value={sp.bin} />}
        {sp.variant && <input type="hidden" name="variant" value={sp.variant} />}
        {filters.noPhotos && <input type="hidden" name="nophotos" value="1" />}
        {filters.noShelf && <input type="hidden" name="noshelf" value="1" />}
        {filters.costUnknown && <input type="hidden" name="nocost" value="1" />}
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-taupe" aria-hidden />
            <Input type="search" name="q" defaultValue={q} placeholder="Brand, size, color, name or item number" aria-label="Search inventory" className="h-14 rounded-full pl-12 text-lg" autoComplete="off" enterKeyHint="search" />
          </div>
          <button type="submit" className={buttonClass("primary", "lg", "px-5")}>Search</button>
        </div>
      </form>

      <nav aria-label="Filters" className="-mx-4 mb-2 flex gap-2 overflow-x-auto px-4 pb-2">
        <Chip on={!sp.status} href={href(sp, { status: undefined })}>All</Chip>
        {STATUS_GROUPS.map((g) => <Chip key={g.key} on={sp.status === g.key} href={href(sp, { status: sp.status === g.key ? undefined : g.key })}>{g.label}</Chip>)}
      </nav>
      <div className="-mx-4 mb-4 flex items-center gap-2 overflow-x-auto px-4 pb-2">
        <Chip on={filters.noPhotos} href={href(sp, { nophotos: filters.noPhotos ? undefined : "1" })}>No photos</Chip>
        <Chip on={filters.noShelf} href={href(sp, { noshelf: filters.noShelf ? undefined : "1", bin: undefined })}>No shelf</Chip>
        {ctx.canFin && <Chip on={filters.costUnknown} href={href(sp, { nocost: filters.costUnknown ? undefined : "1" })}>Cost unknown</Chip>}
        {locations.length > 0 && (
          <form action="/inventory" method="get" className="flex shrink-0 items-center gap-2">
            {q && <input type="hidden" name="q" value={q} />}
            {sp.status && <input type="hidden" name="status" value={sp.status} />}
            {filters.noPhotos && <input type="hidden" name="nophotos" value="1" />}
            {filters.costUnknown && <input type="hidden" name="nocost" value="1" />}
            <Select name="bin" defaultValue={sp.bin ?? ""} aria-label="Shelf or bin" className="h-11 w-40 rounded-full py-0 text-[15px]">
              <option value="">Any shelf or bin</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.code}{l.name ? ` · ${l.name}` : ""}</option>)}
            </Select>
            <button type="submit" className={buttonClass("secondary", "sm", "h-11")}>Show</button>
          </form>
        )}
        {filtered && <Link href="/inventory" className="shrink-0 px-2 text-sm text-charcoal-soft underline">Clear all</Link>}
      </div>

      {result.exact && result.exact.status === "reserved_label" && (
        <div className="mb-4 rounded-2xl bg-blush-soft px-4 py-3 text-sm">
          <span className="font-semibold">{result.exact.item_code}</span> is a printed label that isn&apos;t on an item yet.{" "}
          {canAdd && <Link className="font-semibold underline" href={`/recovery?label=${result.exact.item_code}`}>Put it on something</Link>}
        </div>
      )}

      {shown.filter((i) => i.status !== "reserved_label").length === 0 ? (
        filtered || before ? (
          <EmptyState title="Nothing matches that" body="Try fewer words, or clear the filters. You can search by brand, size, color, product name or item number."
            action={<LinkButton href="/inventory" variant="secondary">Clear search</LinkButton>} />
        ) : (
          <EmptyState title="Your inventory starts here" body="Add your first item, or use Get Organized to label and shelve what you already have."
            action={canAdd ? <div className="flex flex-wrap justify-center gap-2"><LinkButton href="/add">Add an item</LinkButton><LinkButton href="/recovery" variant="secondary">Get Organized</LinkButton></div> : undefined} />
        )
      ) : (
        <>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {shown.map((item, i) => item.status === "reserved_label" ? null : <li key={item.id}><ItemTile item={item} src={urls[i]} /></li>)}
          </ul>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {before && <Link href={href(sp, {})} className={buttonClass("ghost", "md")}>Back to newest</Link>}
            {result.nextBefore && <Link href={href(sp, { before: String(result.nextBefore) })} className={buttonClass("secondary", "md")}>Show more</Link>}
          </div>
          {!result.nextBefore && shown.length > 12 && <p className="mt-4 text-center text-sm text-taupe-deep">That&apos;s everything{filtered ? " that matches" : ""}.</p>}
        </>
      )}
    </div>
  );
}
