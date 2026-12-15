import Link from "next/link";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { Badge, buttonClass, Card, CardTitle, EmptyState, Field, Input, Notice, PageHeader, Row, SectionTitle, Select } from "@/components/ui";
import { fmtDate, fmtDateTime } from "@/lib/time";
import { importHistory, importHistoryCount, IMPORT_KINDS, type ImportKind } from "@/server/imports";
import { photoChunks } from "@/server/exports";
import { backupStatus, backupTokenInfo, listRuns, type RunInfo, type TokenInfo } from "@/server/backup";
import { dataAccess, KIND_INFO } from "./access";
import { BackupToken, CheckBackup, StartBackupButton } from "./_ui/full-backup";

export const metadata = { title: "Import & Export" };

const mb = (bytes: number) => (bytes >= 1_000_000 ? `${Math.max(1, Math.round(bytes / 1_000_000)).toLocaleString()} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`);
const code = (prefix: string, n: number) => `${prefix}-${String(n).padStart(6, "0")}`;

function Download({ href, children, variant = "secondary" }: { href: string; children: React.ReactNode; variant?: "primary" | "secondary" }) {
  // a plain link on purpose: downloads must not be prefetched or handled as page navigation
  return <a href={href} download className={buttonClass(variant, "md", "w-full sm:w-auto")}>{children}</a>;
}

const PAGE = 20;
const pageOf = (v: string | string[] | undefined) => Math.max(1, Math.min(10_000, Number(Array.isArray(v) ? v[0] : v) || 1));

function Pager({ page, pages, param, others, anchor }: { page: number; pages: number; param: string; others: Record<string, number>; anchor: string }) {
  if (pages <= 1) return null;
  const href = (n: number) => `/data?${new URLSearchParams(Object.entries({ ...others, [param]: n }).filter(([, v]) => v > 1).map(([k, v]) => [k, String(v)])).toString()}#${anchor}`;
  return (
    <nav className="mt-3 flex items-center justify-between gap-3 text-sm" aria-label={`Pages of ${anchor.replace(/-/g, " ")}`}>
      {page > 1 ? <Link className={buttonClass("secondary", "sm")} href={href(page - 1)}>Newer</Link> : <span />}
      <span className="text-charcoal-soft">Page {page} of {pages}</span>
      {page < pages ? <Link className={buttonClass("secondary", "sm")} href={href(page + 1)}>Older</Link> : <span />}
    </nav>
  );
}

export default async function DataPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireUser();
  const access = dataAccess(ctx);
  if (!access.any) redirect("/?denied=financials");
  const isOwner = ctx.profile.role === "owner" && ctx.canFin;
  const pImports = pageOf(sp.imports), pPhotos = pageOf(sp.photos), pBackups = pageOf(sp.backups);
  const { history, historyTotal, chunks, counts, backup } = await ctx.db(async (tx) => ({
    history: await importHistory(tx, PAGE, (pImports - 1) * PAGE),
    historyTotal: await importHistoryCount(tx),
    chunks: await photoChunks(tx),
    counts: (await tx`select (select count(*)::int from items where status <> 'reserved_label') as items, (select count(*)::int from photos where is_original) as photos`)[0] as { items: number; photos: number },
    // the full backup is the owner's: its tables are readable by the owner only, and nobody else is asked about them
    backup: isOwner ? {
      status: await backupStatus(tx), token: await backupTokenInfo(tx) as TokenInfo,
      runs: await listRuns(tx, 6, (pBackups - 1) * 5) as RunInfo[],
      total: (await tx`select count(*)::int as n from backup_runs`)[0].n as number,
    } : null,
  }));
  const pages = { imports: pImports, photos: pPhotos, backups: pBackups };
  const photoPage = chunks.slice((pPhotos - 1) * PAGE, pPhotos * PAGE);
  const current = backup && pBackups === 1 ? backup.runs.find((r) => r.status === "started" && r.part_list.some((p) => p.file_count > 0 || p.kind === "database")) ?? null : null;
  const earlier = backup ? backup.runs.filter((r) => r !== current).slice(0, 5) : [];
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
      {backup ? (
        <Card className="mb-3" id="full-backup">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <CardTitle>Full backup</CardTitle>
            {backup.status.lastCompleteAt ? <Badge tone={backup.status.nudge ? "amber" : "sage"}>Last full backup: {backup.status.daysAgo === 0 ? "today" : backup.status.daysAgo === 1 ? "yesterday" : `${backup.status.daysAgo} days ago`}</Badge> : <Badge tone="amber">No full backup yet</Badge>}
          </div>
          <p className="mt-1 text-sm text-charcoal-soft">
            Everything in one set: every record, and every photo, receipt, invoice and shipping label file, each with a checksum so a copy can be proven complete.
            It comes in parts so each download is a manageable size. A backup counts once you have downloaded every part and the files list.
            {backup.status.lastCompleteAt && <> Your last complete one was {fmtDate(backup.status.lastCompleteAt)}.</>}
          </p>
          {backup.status.nudge && backup.status.lastCompleteAt && <p className="mt-2 text-sm">It has been more than a week. A fresh one is a good idea when you have a few minutes.</p>}

          {current ? (
            <div className="mt-4">
              <p className="font-medium">Backup started {fmtDateTime(current.started_at)}: download each part</p>
              <ol className="mt-2 space-y-2">
                {current.part_list.map((p) => (
                  <li key={p.part}>
                    <a download href={`/api/backup/runs/${current.id}/parts/${p.part}`} className="flex min-h-12 items-center justify-between gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3 hover:border-taupe">
                      <span>
                        <span className="font-medium">{p.served_at ? "✓ " : ""}Part {p.part + 1} of {current.parts}: {p.kind === "database" ? "all your records" : `${p.file_count.toLocaleString()} photo and document file${p.file_count === 1 ? "" : "s"}`}</span>
                        <span className="block text-sm text-charcoal-soft">
                          {p.kind === "database" ? (p.served_bytes ? mb(p.served_bytes) : "size known once made") : `about ${mb(p.bytes)}`}
                          {p.served_at ? ` · downloaded ${fmtDateTime(p.served_at)}` : " · not downloaded yet"}
                          {p.missing > 0 ? ` · ${p.missing} file${p.missing === 1 ? "" : "s"} could not be read` : ""}
                        </span>
                      </span>
                      <span className="shrink-0 text-sm underline">{p.served_at ? "Download again" : "Download"}</span>
                    </a>
                  </li>
                ))}
                <li>
                  {current.part_list.every((p) => p.served_at) ? (
                    <a download href={`/api/backup/runs/${current.id}/files-manifest`} className="flex min-h-12 items-center justify-between gap-3 rounded-2xl border border-sage bg-sage-soft p-3">
                      <span><span className="font-medium">Last step: the files list</span><span className="block text-sm text-charcoal-soft">A small file naming every photo and document with its checksum. Downloading it marks this backup complete.</span></span>
                      <span className="shrink-0 text-sm underline">Download</span>
                    </a>
                  ) : (
                    <div className="rounded-2xl border border-dashed border-taupe-soft p-3 text-sm text-charcoal-soft">Last step: the files list. It unlocks once every part above has been downloaded ({current.part_list.filter((p) => p.served_at).length} of {current.parts} so far). Reload this page to see the ticks.</div>
                  )}
                </li>
              </ol>
              <p className="mt-3 text-sm text-taupe-deep">Keep all of these files together in one folder, somewhere that is itself backed up (a cloud drive or an external disk). They hold private business records.</p>
              <div className="mt-3"><StartBackupButton label="Start over with a fresh backup" /></div>
            </div>
          ) : (
            <div className="mt-4"><StartBackupButton label="Start a full backup" /></div>
          )}

          {(current?.problems.rows_without_files as number) > 0 && (
            <div className="mt-3"><Notice tone="amber">{String(current!.problems.rows_without_files)} record{current!.problems.rows_without_files === 1 ? " points" : "s point"} to a photo or document file that is no longer in storage. The backup notes which (orphans.json in part 1). Nothing else is affected.</Notice></div>
          )}

          {earlier.length > 0 && (
            <div className="mt-5" id="backup-history">
              <p className="font-medium">Earlier backups</p>
              <ul className="mt-2 divide-y divide-taupe-soft text-sm">
                {earlier.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>{fmtDateTime(r.started_at)} · {r.parts} part{r.parts === 1 ? "" : "s"}, {r.file_count.toLocaleString()} files{r.file_bytes ? `, ${mb(r.file_bytes)}` : ""} · {r.via === "token" ? "scheduled" : "by hand"}</span>
                    {r.status === "complete" ? <Badge tone="sage">Complete</Badge> : <Badge tone="neutral">Not finished</Badge>}
                  </li>
                ))}
              </ul>
              <Pager page={pBackups} pages={Math.max(1, Math.ceil(backup.total / 5))} param="backups" others={pages} anchor="backup-history" />
            </div>
          )}

          <details className="mt-5 rounded-2xl border border-taupe-soft p-3">
            <summary className="cursor-pointer font-medium">Automatic off-site backups (set up once by whoever looks after the computer)</summary>
            <p className="mt-2 text-sm text-charcoal-soft">A small program on a home computer can fetch a full backup on a schedule, check every checksum, and keep dated copies. It signs in with a token made here. The steps are in the backup guide (docs/09-backup-and-recovery.md).</p>
            <div className="mt-3"><BackupToken exists={backup.token.exists} madeOn={backup.token.created_at ? fmtDate(backup.token.created_at) : null} hint={backup.token.hint} /></div>
          </details>

          <details className="mt-3 rounded-2xl border border-taupe-soft p-3">
            <summary className="cursor-pointer font-medium">Check my backup</summary>
            <p className="mt-2 text-sm text-charcoal-soft">Compares this site with a backup you hold: every record, every item&apos;s photos and shelf, every sale&apos;s profit, the report totals, and every stored file. Use it straight after making a backup, or on a restored copy of the site. Nothing is changed.</p>
            <div className="mt-3"><CheckBackup /></div>
          </details>
        </Card>
      ) : access.completeExport ? (
        <div className="mb-3"><Notice tone="amber">The full backup (records plus every photo and receipt file) is made by the owner.</Notice></div>
      ) : null}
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
            <p className="mt-3 text-sm text-taupe-deep">This zip holds records only. Photos and receipt files are in the full backup above, and passwords are never exported. It contains private business records, so store it like you would bank statements.</p>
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
            <ul className="mt-3 space-y-2" id="photo-backup">
              {photoPage.map((c, k) => { const i = (pPhotos - 1) * PAGE + k; return (
                <li key={`${c.scope}-${c.from}`}>
                  <a download href={`/api/data/export/photos?scope=${c.scope}&from=${c.from}&to=${c.to}`} className="flex min-h-12 items-center justify-between gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3 hover:border-taupe">
                    <span>
                      <span className="font-medium">Part {i + 1}: {c.scope === "items" ? `${code("ITM", c.from)}${c.to !== c.from ? ` to ${code("ITM", c.to)}` : ""}` : `Product photos ${code("PRD", c.from)}${c.to !== c.from ? ` to ${code("PRD", c.to)}` : ""}`}</span>
                      <span className="block text-sm text-charcoal-soft">{c.photos.toLocaleString()} photo{c.photos === 1 ? "" : "s"}, about {mb(c.bytes)}{c.sizeEstimated ? " (rough guess)" : ""}</span>
                    </span>
                    <span className="shrink-0 text-sm underline">Download</span>
                  </a>
                </li>
              ); })}
            </ul>
            <Pager page={pPhotos} pages={Math.ceil(chunks.length / PAGE)} param="photos" others={pages} anchor="photo-backup" />
            <p className="mt-3 text-sm text-taupe-deep">
              Why in parts: each download has to finish within the hosting service&apos;s time limit (five minutes per request as this app is set up), so the library is split into pieces of about 150 MB or 250 photos.
              On a slow connection a part can still be cut off; if a zip won&apos;t open, download that part again. Each zip includes photos.csv, which also notes any photo that couldn&apos;t be read.
            </p>
          </>
        )}
      </Card>

      <div id="import-history" />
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
                  {fmtDate(b.created_at)} · {b.in_progress ? `stopped at row ${b.rows_done.toLocaleString()} of ${b.rows_total.toLocaleString()} · ` : ""}{b.rows_imported.toLocaleString()} imported{b.rows_skipped_duplicate ? `, ${b.rows_skipped_duplicate.toLocaleString()} skipped` : ""}{b.rows_failed ? `, ${b.rows_failed.toLocaleString()} left out` : ""}
                </div>
              </div>
              {b.status === "rolled_back" ? <Badge tone="amber">Rolled back</Badge> : b.in_progress ? <Badge tone="amber">Not finished</Badge> : b.rows_failed ? <Badge tone="rose">Some left out</Badge> : <Badge tone="sage">Done</Badge>}
            </Row>
          ))}
          <Pager page={pImports} pages={Math.ceil(historyTotal / PAGE)} param="imports" others={pages} anchor="import-history" />
        </div>
      )}
    </div>
  );
}
