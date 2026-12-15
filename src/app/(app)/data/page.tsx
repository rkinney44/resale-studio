import Link from "next/link";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { Badge, buttonClass, Card, CardTitle, EmptyState, Field, Input, Notice, PageHeader, Row, SectionTitle, Select } from "@/components/ui";
import { importHistory, IMPORT_KINDS, type ImportKind } from "@/server/imports";
import { photoChunks } from "@/server/exports";
import { dataAccess, KIND_INFO } from "./access";

export const metadata = { title: "Import & Export" };

const mb = (bytes: number) => (bytes >= 1_000_000 ? `${Math.max(1, Math.round(bytes / 1_000_000)).toLocaleString()} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`);
const code = (prefix: string, n: number) => `${prefix}-${String(n).padStart(6, "0")}`;

function Download({ href, children, variant = "secondary" }: { href: string; children: React.ReactNode; variant?: "primary" | "secondary" }) {
  // a plain link on purpose: downloads must not be prefetched or handled as page navigation
  return <a href={href} download className={buttonClass(variant, "md", "w-full sm:w-auto")}>{children}</a>;
}

export default async function DataPage() {
  const ctx = await requireUser();
  const access = dataAccess(ctx);
  if (!access.any) redirect("/?denied=financials");
  const { history, chunks, counts } = await ctx.db(async (tx) => ({
    history: await importHistory(tx, 25),
    chunks: await photoChunks(tx),
    counts: (await tx`select (select count(*)::int from items where status <> 'reserved_label') as items, (select count(*)::int from photos where is_original) as photos`)[0] as { items: number; photos: number },
  }));
  const kinds = IMPORT_KINDS.filter((k) => (k === "inventory" ? access.importInventory : access.importMoney));

  return (
    <div>
      <PageHeader title="Import & Export" subtitle="Bring spreadsheets in, take copies out, and keep your own backup." />

      <SectionTitle>Bring data in</SectionTitle>
      {kinds.length === 0 && <Notice tone="amber">Your account can look at exports but can&apos;t import. Ask the owner if you need to.</Notice>}
      <div className="grid gap-3 sm:grid-cols-3">
        {kinds.map((k: ImportKind) => (
          <Card key={k} className="flex flex-col">
            <CardTitle>{KIND_INFO[k].title}</CardTitle>
            <p className="mt-1 flex-1 text-sm text-charcoal-soft">{KIND_INFO[k].blurb}</p>
            <Link href={`/data/import/${k}`} className={buttonClass("primary", "md", "mt-3 w-full")}>Import {KIND_INFO[k].title.toLowerCase()}</Link>
            <a href={KIND_INFO[k].template} download className="mt-2 block text-center text-sm underline">Download a blank template</a>
          </Card>
        ))}
      </div>
      {kinds.length > 0 && (
        <p className="mt-3 text-sm text-charcoal-soft">
          Every import shows you a preview first, lets you match the columns, points out rows that need fixing, and can be undone afterwards.
          Importing the same file twice never doubles anything. {access.importMoney && <>For Whatnot&apos;s own sales report, use the <Link className="underline" href="/whatnot">Whatnot page</Link>.</>}
        </p>
      )}

      <SectionTitle>Take data out</SectionTitle>
      <div className="grid gap-3 sm:grid-cols-2">
        <Card>
          <CardTitle>Inventory spreadsheet</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">Every item with its product, size, shelf, status and dates.{ctx.canFin ? " Includes what each cost you; an empty cost means not known yet." : " Costs are not included for your account."}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Download href="/api/data/export/inventory">Download inventory</Download>
            {ctx.canFin && <Download href="/api/data/export/inventory?costs=0">Without costs</Download>}
          </div>
        </Card>
        <Card>
          <CardTitle>Shelf check</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">What should be on each shelf and when it was last checked, what&apos;s missing, and every move an item has made.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Download href="/api/data/export/audit?kind=shelves">Items by shelf</Download>
            <Download href="/api/data/export/audit?kind=missing">Missing items</Download>
            <Download href="/api/data/export/audit?kind=movements">Movement history</Download>
          </div>
        </Card>
        <Card className="sm:col-span-2">
          <CardTitle>Label spreadsheet</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">For label software such as Brother P-touch Editor: item number, barcode value, name, size and color. Never any cost. Leave everything blank for all items in stock.</p>
          <form method="get" action="/api/data/export/labels" className="mt-3 grid gap-3 sm:grid-cols-5">
            <Field label="Which items">
              <Select name="status" defaultValue="on_hand">
                <option value="on_hand">In stock</option>
                <option value="reserved_label">Blank labels set aside</option>
                <option value="listed">Listed</option>
                <option value="all">Everything</option>
              </Select>
            </Field>
            <Field label="Shelf"><Input name="shelf" placeholder="A-03-02" autoCapitalize="characters" /></Field>
            <Field label="Purchase"><Input name="purchase" placeholder="LOT-000012" autoCapitalize="characters" /></Field>
            <Field label="From item"><Input name="from" placeholder="ITM-000001" inputMode="numeric" /></Field>
            <Field label="To item"><Input name="to" placeholder="ITM-000100" inputMode="numeric" /></Field>
            <div className="sm:col-span-5"><button type="submit" className={buttonClass("secondary")}>Download label spreadsheet</button></div>
          </form>
        </Card>
      </div>

      <p className="mt-3 text-sm text-charcoal-soft">
        Looking for something else? Print-ready labels are on the <Link className="underline" href="/labels">Labels</Link> page
        {ctx.canFin && <>, Whatnot files are on the <Link className="underline" href="/whatnot">Whatnot</Link> page, and money reports for your accountant are on the <Link className="underline" href="/money">Money</Link> page</>}.
      </p>

      <SectionTitle>Your own backup</SectionTitle>
      <Card>
        <CardTitle>Everything, in one download</CardTitle>
        <p className="mt-1 text-sm text-charcoal-soft">
          A zip with one spreadsheet for every kind of record the app keeps, a list of what&apos;s inside with row counts, and a script a developer can use to load it into a fresh copy of the app.
          It&apos;s a second copy that you hold, separate from the database&apos;s own backups. A good habit: download it once a month and keep it somewhere safe.
        </p>
        {access.completeExport ? (
          <>
            {!(ctx.profile.role === "owner") && <div className="mt-3"><Notice tone="amber">This download only contains what your account can see{ctx.canFin ? "" : " (no costs, sales or other money records)"}. A full backup has to be made by the owner.</Notice></div>}
            <div className="mt-3"><Download href="/api/data/export/complete" variant="primary">Download all my data</Download></div>
            <p className="mt-3 text-sm text-taupe-deep">Photos and receipt files aren&apos;t in this zip (see below), and passwords are never exported. It contains private business records, so store it like you would bank statements.</p>
          </>
        ) : <div className="mt-3"><Notice tone="amber">The full data download is for the owner, partners and people with financial access.</Notice></div>}
      </Card>

      <Card className="mt-3">
        <CardTitle>Photo backup</CardTitle>
        <p className="mt-1 text-sm text-charcoal-soft">
          Your original photos, untouched, with a list saying which item each belongs to.
          {counts.photos > 0 ? ` You have ${counts.photos.toLocaleString()} original photo${counts.photos === 1 ? "" : "s"}.` : ""}
        </p>
        {chunks.length === 0 ? (
          <div className="mt-3"><EmptyState title="No photos yet" body="Once you take item photos, the downloads will appear here." /></div>
        ) : (
          <>
            <ul className="mt-3 space-y-2">
              {chunks.map((c, i) => (
                <li key={`${c.scope}-${c.from}`}>
                  <a download href={`/api/data/export/photos?scope=${c.scope}&from=${c.from}&to=${c.to}`} className="flex min-h-12 items-center justify-between gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3 hover:border-taupe">
                    <span>
                      <span className="font-medium">Part {i + 1}: {c.scope === "items" ? `${code("ITM", c.from)}${c.to !== c.from ? ` to ${code("ITM", c.to)}` : ""}` : `Product photos ${code("PRD", c.from)}${c.to !== c.from ? ` to ${code("PRD", c.to)}` : ""}`}</span>
                      <span className="block text-sm text-charcoal-soft">{c.photos.toLocaleString()} photo{c.photos === 1 ? "" : "s"}, about {mb(c.bytes)}{c.sizeEstimated ? " (rough guess)" : ""}</span>
                    </span>
                    <span className="shrink-0 text-sm underline">Download</span>
                  </a>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-sm text-taupe-deep">
              Why in parts: each download has to finish within the hosting service&apos;s time limit (five minutes per request as this app is set up), so the library is split into pieces of about 150 MB or 250 photos.
              On a slow connection a part can still be cut off; if a zip won&apos;t open, download that part again. Each zip includes photos.csv, which also notes any photo that couldn&apos;t be read.
            </p>
          </>
        )}
      </Card>

      <SectionTitle>Import history</SectionTitle>
      {history.length === 0 ? (
        <EmptyState title="No imports yet" body="When you import a spreadsheet it will be listed here, with the option to undo it." />
      ) : (
        <div className="space-y-2">
          {history.map((b) => (
            <Row key={b.id} href={`/data/imports/${b.id}`}>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{b.filename || "Import"} <span className="font-normal text-charcoal-soft">· {b.kind}</span></div>
                <div className="text-sm text-charcoal-soft">
                  {b.created_at.toLocaleDateString()} · {b.rows_imported.toLocaleString()} imported{b.rows_skipped_duplicate ? `, ${b.rows_skipped_duplicate.toLocaleString()} skipped` : ""}{b.rows_failed ? `, ${b.rows_failed.toLocaleString()} left out` : ""}
                </div>
              </div>
              {b.status === "rolled_back" ? <Badge tone="amber">Rolled back</Badge> : b.rows_failed ? <Badge tone="rose">Some left out</Badge> : <Badge tone="sage">Done</Badge>}
            </Row>
          ))}
        </div>
      )}
    </div>
  );
}
