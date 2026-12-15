import Link from "next/link";
import { requireUser, can } from "@/lib/auth";
import { fileUrls } from "@/lib/storage";
import { cn } from "@/lib/cn";
import { Badge, EmptyState, LinkButton, Notice, PageHeader } from "@/components/ui";
import { fmtDay } from "@/lib/time";
import { aiConfigured } from "@/server/ai";
import { AI_FIELDS, AI_FIELD_NAMES, APPLY_FIELDS, TEMPLATE_KEYS, TEMPLATE_NAMES, getTemplates, identicalCandidates, isTemplateKey, latestSuggestion, photoItem, type TemplateKey } from "@/server/photos";
import { Session } from "./session";
import { Suggestions, type SuggestedField } from "./suggestions";

type Params = { code: string };
export async function generateMetadata({ params }: { params: Promise<Params> }) { return { title: `Photos · ${decodeURIComponent((await params).code).toUpperCase()}` }; }

export default async function PhotoItemPage({ params, searchParams }: { params: Promise<Params>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const code = decodeURIComponent((await params).code);
  const sp = await searchParams;
  const ctx = await requireUser();
  const data = await ctx.db(async (tx) => {
    const found = await photoItem(tx, code);
    if (!found) return null;
    const keywords = (await tx<{ keywords: string[] }[]>`select keywords from items where id = ${found.item.id}`)[0]?.keywords ?? [];
    return { ...found, templates: await getTemplates(tx), suggestion: await latestSuggestion(tx, found.item.id), identical: (await identicalCandidates(tx, found.item.id, 100)).items, keywords };
  });
  if (!data) {
    return (
      <div>
        <PageHeader title="Photos" back="/photo" />
        <EmptyState title={`${code.toUpperCase()} isn't in the system`} body="Check the label and scan again." action={<LinkButton href="/photo">Scan again</LinkButton>} />
      </div>
    );
  }
  const { item, photos, templates, suggestion, identical, keywords } = data;
  const asked = typeof sp.t === "string" ? sp.t : "";
  const template: TemplateKey = isTemplateKey(asked) ? asked : item.photo_template ?? "apparel";
  // one round trip for originals and display copies together
  const links = await fileUrls([...photos.map((p) => p.storage_path), ...photos.map((p) => p.display_path)]);
  const urls = links.slice(0, photos.length), displayUrls = links.slice(photos.length);
  const allowed = can(ctx, "photo");
  const shotNames = new Map<string, string>();
  for (const k of TEMPLATE_KEYS) for (const s of templates[k]) if (!shotNames.has(s.key)) shotNames.set(s.key, s.label);

  const fields: SuggestedField[] = suggestion && suggestion.status !== "rejected"
    ? AI_FIELDS.map((f) => {
        const s = suggestion.suggestion[f];
        const value = s?.value == null ? "" : Array.isArray(s.value) ? (s.value as string[]).join(", ") : String(s.value);
        const accepted = suggestion.suggestion._accepted?.[f];
        return { field: f, label: AI_FIELD_NAMES[f], value, confidence: s?.confidence ?? "low", accepted: typeof accepted === "string" ? accepted : null, canApply: APPLY_FIELDS.includes(f) || f === "keywords" };
      }).filter((f) => f.value)
    : [];

  return (
    <div>
      <PageHeader title={item.display_name} back="/photo" subtitle={[item.item_code, item.size, item.color, item.location_code ? `in ${item.location_code}` : null].filter(Boolean).join(" · ")} />
      {item.status === "reserved_label" && <div className="mb-4"><Notice tone="amber" title="This label isn't attached to an item yet">You can still take photos now. Add the item&rsquo;s details from the Add tab when you&rsquo;re ready.</Notice></div>}
      {item.product_id && item.shared_photos_ok === false && (
        <div className="mb-4"><Notice tone="blush" title="This item needs its own photos">Each one of these is photographed individually, so buyers see the exact item they&rsquo;ll get. Photos from another item aren&rsquo;t reused.</Notice></div>
      )}
      {!allowed && <div className="mb-4"><Notice tone="amber">Your account can look at photos but not add them.</Notice></div>}

      <div className="-mx-4 mb-3 flex items-center gap-2 overflow-x-auto px-4 pb-1" aria-label="Kind of item">
        <span className="shrink-0 text-sm text-charcoal-soft">Photo list:</span>
        {TEMPLATE_KEYS.map((k) => (
          <Link key={k} href={`/photo/${item.item_code}?t=${k}`} replace aria-current={k === template ? "true" : undefined}
            className={cn("flex h-11 shrink-0 items-center rounded-full border px-4 text-sm font-medium", k === template ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{TEMPLATE_NAMES[k]}</Link>
        ))}
      </div>

      <Session key={template}
        item={{ id: item.id, code: item.item_code, name: item.display_name }}
        shots={templates[template]}
        photos={photos.map((p, i) => ({ id: p.id, url: urls[i], displayUrl: displayUrls[i], needsDisplayCopy: p.needs_display_copy && !p.display_path, shot: p.shot_type, label: shotNames.get(p.shot_type) ?? (p.shot_type === "other" ? "Extra" : p.shot_type.replace(/_/g, " ")) }))}
        canShoot={allowed} canRemove={ctx.isAdmin}
      />

      <Suggestions itemId={item.id} suggestionId={suggestion && suggestion.status !== "rejected" ? suggestion.id : null} fields={fields} configured={aiConfigured()} photoCount={photos.length} canUse={allowed}
        madeAt={suggestion ? fmtDay(suggestion.created_at) : null} savedWords={keywords}
        identical={item.product_id ? identical.map((i) => ({ id: i.id, code: i.item_code, name: i.quick_name, where: i.location_code, reason: i.reason })) : []} hasVariant={!!item.variant_id} />

      <p className="mt-6 text-sm text-charcoal-soft">
        Photos are kept exactly as taken. The app never edits them, removes backgrounds or changes colors. <Badge>Originals kept</Badge>
      </p>
    </div>
  );
}
