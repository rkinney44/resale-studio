import Link from "next/link";
import { requireAdmin } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { Badge, Card, CardTitle, LinkButton, Notice, PageHeader, SectionTitle } from "@/components/ui";
import * as wn from "@/server/whatnot";
import * as api from "@/server/whatnot-api";
import { ConnectionButtons, ExportBuilder, PayoutImport, SalesImport, TemplateUpload, type Candidate, type ExportDefaults } from "./panels";

export const metadata = { title: "Whatnot" };

const LEVEL: Record<api.SupportLevel, { label: string; tone: "sage" | "amber" | "rose" | "neutral" }> = {
  supported: { label: "Supported", tone: "sage" }, partly: { label: "Partly", tone: "amber" }, not_supported: { label: "Not supported", tone: "rose" }, unknown: { label: "Unknown", tone: "neutral" },
};
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const day = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { dateStyle: "long" });

export default async function WhatnotPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const ctx = await requireAdmin();
  const sp = await searchParams;
  const hasToken = api.connectionState() === "token_present";
  const live = api.liveSyncEnabled();

  const data = await ctx.db(async (tx) => {
    const [profile, status, defaults, candidates, shows] = [
      await wn.getProfile(tx), await wn.getStatus(tx), await wn.getSetting<ExportDefaults>(tx, "whatnot_export_defaults"), await wn.exportCandidates(tx, { limit: 300 }),
      await tx`select s.id, s.title, s.status, (select count(*)::int from show_items si where si.show_id = s.id and si.result in ('queued','current','skipped')) as open_count
               from shows s order by s.scheduled_at desc nulls last, s.created_at desc limit 40`,
    ];
    return { profile, status, defaults, candidates, shows };
  });
  const photos = await fileUrls(data.candidates.map((c) => c.photo_path));
  const candidates: Candidate[] = data.candidates.map((c, i) => ({ id: c.id, code: c.item_code, name: c.display_name, detail: [c.brand, c.size, c.color].filter(Boolean).join(" · "), photo: photos[i], hasListing: c.has_listing }));
  const planning = data.shows.filter((s) => ["planning", "ready", "live"].includes(s.status)).map((s) => ({ id: s.id as string, title: s.title as string, count: s.open_count as number }));
  const initialShow = sp.show && planning.some((s) => s.id === sp.show) ? sp.show : null;
  const v = data.profile.verified;
  const status = hasToken ? data.status : null; // a saved test result means nothing once the token is gone

  return (
    <div className="space-y-8">
      <PageHeader title="Whatnot" subtitle="Listing files, sales and payouts for Whatnot" back="/channels" action={<LinkButton href="/live" variant="secondary" size="sm">Live Shows</LinkButton>} />

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Connection to Whatnot</CardTitle>
          {!hasToken ? <Badge tone="neutral">Not connected yet</Badge>
            : !status ? <Badge tone="amber">Token found, not tested yet</Badge>
            : status.ok ? <Badge tone="sage">Connected, sync is off until tested</Badge>
            : <Badge tone="rose">Last test didn&apos;t work</Badge>}
        </div>
        <div className="mt-2 space-y-2 text-charcoal-soft">
          {!hasToken && <p>Resale Studio isn&apos;t connected to your Whatnot account. Everything on this page still works with files you download and upload yourself.</p>}
          {hasToken && !status && <p>A Whatnot token is set up on the server, but it hasn&apos;t been tried yet. Tap Test connection to check it.</p>}
          {status?.ok && <p>Tested OK on {when(status.testedAt)}{status.username ? `, signed in to Whatnot as ${status.username}` : ""}.{status.productsOnFirstPage !== null ? " Whatnot let us read your product list." : ""}{status.detail ? ` ${status.detail}` : ""}</p>}
          {status && !status.ok && <p>Tested on {when(status.testedAt)}: {status.detail}</p>}
          {hasToken && <p>{live ? "Sending changes to Whatnot has been switched on in the server settings, but no screen in Resale Studio sends anything yet. Listing still happens with the file below." : "Resale Studio only reads from Whatnot. It does not create or change anything there. Listing happens with the file below."}</p>}
          <p className="text-sm">This connection was written from Whatnot&apos;s documentation and has not yet been run against a real Whatnot account. Treat the first test as a trial.</p>
        </div>
        <ConnectionButtons hasToken={hasToken} canFin={ctx.canFin} />
        {!hasToken && (
          <details className="mt-4 rounded-2xl bg-ivory-deep p-4">
            <summary className="cursor-pointer font-medium">How to connect (about 5 minutes, on a computer)</summary>
            <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-sm">
              <li>Signed in to Whatnot as the account owner, open your <a className="underline" href="https://www.whatnot.com/dashboard/developer?tab=tokens" target="_blank" rel="noreferrer">developer dashboard</a> and go to the Personal access tokens tab.</li>
              <li>Choose Generate new token. Name it &quot;Resale Studio&quot;. Give it read access to inventory, orders, shows and reports. Leave write access off for now.</li>
              <li>Copy the token right away. Whatnot shows it only once.</li>
              <li>In Vercel, open this project, then Settings, then Environment Variables. Add one named <code className="rounded bg-paper px-1">WHATNOT_API_TOKEN</code> with the token as its value, then redeploy.</li>
              <li>Come back here and tap Test connection.</li>
            </ol>
            <p className="mt-2 text-sm">Keep the token private. Don&apos;t paste it into a chat, an email or this app. If it ever leaks, delete it in the Whatnot dashboard and make a new one.</p>
          </details>
        )}
      </Card>

      <section>
        <SectionTitle>What Whatnot&apos;s connection can do</SectionTitle>
        <p className="mb-3 text-sm text-charcoal-soft">
          From Whatnot&apos;s own developer documentation (Seller API version {api.WHATNOT_DOCS.apiVersion}), read on {day(api.WHATNOT_DOCS.readOn)}. This is what Whatnot says is possible, not what Resale Studio has tested.{" "}
          <a className="underline" href={api.WHATNOT_DOCS.home} target="_blank" rel="noreferrer">Whatnot developer site</a>
        </p>
        <div className="overflow-x-auto rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper">
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">What Whatnot&apos;s Seller API supports</caption>
            <thead className="bg-ivory-deep"><tr><th scope="col" className="px-3 py-2 font-medium">Area</th><th scope="col" className="px-3 py-2 font-medium">Whatnot says</th><th scope="col" className="px-3 py-2 font-medium">Details</th></tr></thead>
            <tbody>
              {api.API_SUPPORT.map((s) => (
                <tr key={s.area} className="border-t border-taupe-soft/60 align-top">
                  <th scope="row" className="whitespace-nowrap px-3 py-2 font-medium">{s.area}</th>
                  <td className="whitespace-nowrap px-3 py-2"><Badge tone={LEVEL[s.level].tone}>{LEVEL[s.level].label}</Badge></td>
                  <td className="px-3 py-2 text-charcoal-soft">{s.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section id="export">
        <SectionTitle>Make a listing file for Whatnot</SectionTitle>
        <Card className="space-y-5">
          <Notice tone={v.official ? "sage" : "amber"} title={v.official ? "Columns checked against Whatnot's template" : "Columns come from a file you uploaded"}>
            <p>Source: {v.url ? <a className="underline" href={v.url} target="_blank" rel="noreferrer">{v.source}</a> : v.source}. Last checked {day(v.date)}.</p>
            <p className="mt-1">{v.note}</p>
          </Notice>
          <ExportBuilder candidates={candidates} shows={planning} defaults={data.defaults ?? {}} initialShowId={initialShow}
            profile={{ categories: data.profile.values.categories, subCategories: data.profile.values.subCategories, shippingProfiles: data.profile.values.shippingProfiles, hazmat: data.profile.values.hazmat }} />
          <details className="rounded-2xl bg-ivory-deep p-4">
            <summary className="cursor-pointer font-medium">How to upload the file in Whatnot</summary>
            <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-sm">
              <li>Use a computer. Whatnot only takes these files on whatnot.com, not in the phone app.</li>
              <li>For your regular inventory: Seller Hub, then Inventory, then Import from CSV. The rows arrive as drafts you can check and publish.</li>
              <li>For one show: open the show, choose Add, then Create Temporary Listing, then Upload CSV.</li>
              <li>Add at least one photo to each listing in Whatnot before publishing.</li>
              <li>Upload each file once. Uploading it again makes a second copy of every listing.</li>
            </ol>
          </details>
          <details className="rounded-2xl bg-ivory-deep p-4">
            <summary className="cursor-pointer font-medium">Did Whatnot change its template?</summary>
            <p className="mt-2 text-sm">Download the current template from Whatnot&apos;s help page (as .xlsx or .csv) and upload it here. Resale Studio will follow its column names and order. {data.profile.columns.length} columns are in use now: {data.profile.columns.map((c) => c.header).join(", ")}.</p>
            <div className="mt-3"><TemplateUpload isDefault={v.official} /></div>
          </details>
        </Card>
      </section>

      <section id="sales">
        <SectionTitle>Bring in sales from Whatnot</SectionTitle>
        {ctx.canFin ? (
          <Card className="space-y-4">
            <p className="text-charcoal-soft">Upload Whatnot&apos;s Financial report and Resale Studio records each sale with the real fees. You&apos;ll see everything before anything is saved, and a file can be uploaded twice without doubling anything.</p>
            <SalesImport fields={wn.SALES_FIELDS.map((f) => ({ key: f.key, label: f.label, required: !!f.required }))} shows={data.shows.filter((s) => ["live", "ended"].includes(s.status)).map((s) => ({ id: s.id as string, title: s.title as string }))} />
            <p className="text-sm text-charcoal-soft">Rows are matched by item number first, then by show label number. Refunds, tips and shipping adjustments in the file are left alone for now; record refunds under Sales.</p>
          </Card>
        ) : <Notice tone="blush">Bringing in sales needs access to money. Ask the owner if you need it.</Notice>}
      </section>

      {ctx.canFin && (
        <section id="payouts">
          <SectionTitle>Bring in payouts</SectionTitle>
          <Card className="space-y-4">
            <p className="text-charcoal-soft">Whatnot doesn&apos;t publish a payout file layout, so pick the columns once and Resale Studio does the rest. Each payout is only added once.</p>
            <PayoutImport fields={wn.PAYOUT_FIELDS.map((f) => ({ key: f.key, label: f.label, required: !!f.required }))} />
          </Card>
        </section>
      )}

      <p className="text-sm text-charcoal-soft">Planning a show? <Link className="underline" href="/live">Go to Live Shows</Link>.</p>
    </div>
  );
}
