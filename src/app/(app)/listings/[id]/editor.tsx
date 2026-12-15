"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Card, CardTitle, Field, Input, Notice, Select, Textarea } from "@/components/ui";
import type { Result } from "@/lib/action";
import { CopyButton } from "../../orders/_components/client";
import { setListingPlaceAction, aiDraftAction, approveListingAction, confirmAiFieldAction, endListingAction, fillFromFactsAction, markListedAction, saveDraftAction, type DraftForm } from "../actions";

type AiField = "title" | "description" | "keywords";
export type EditorProps = {
  id: string; status: string; canEdit: boolean; aiReady: boolean; hasPhotos: boolean; photosShared: boolean;
  initial: { title: string; description: string; keywords: string; price: string; minPrice: string };
  aiPending: AiField[]; aiNotes: string[]; blocked: string | null; hasChannel: boolean; channelName: string | null;
  external: { id: string; url: string };
};

function AiMark({ id, field, onDone }: { id: string; field: AiField; onDone: (r: Result<unknown>) => void }) {
  const [pending, start] = useTransition();
  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-2 rounded-xl bg-amber-soft px-3 py-2 text-sm text-[#8a6420]">
      <span className="font-semibold">AI suggestion, please check</span>
      <button type="button" disabled={pending} className="ml-auto rounded-full bg-paper px-3 py-1.5 font-medium text-charcoal"
        onClick={() => start(async () => onDone(await confirmAiFieldAction(id, field)))}>{pending ? "Saving…" : "Looks good"}</button>
    </div>
  );
}

export function ListingEditor(p: EditorProps) {
  const router = useRouter();
  const [f, setF] = useState(p.initial);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const [ext, setExt] = useState(p.external);
  const editable = p.canEdit && ["draft", "ready", "active"].includes(p.status);
  const dirty = JSON.stringify(f) !== JSON.stringify(p.initial);
  const set = (k: keyof typeof f, v: string) => { setF((x) => ({ ...x, [k]: v })); setMsg(null); };

  const after = (okText: string) => (r: Result<unknown>) => {
    if (!r.ok) { setMsg({ ok: false, text: r.error }); return false; }
    setMsg({ ok: true, text: okText }); router.refresh(); return true;
  };
  const save = (extra?: Partial<DraftForm>, okText = "Saved.") => saveDraftAction(p.id, { ...f, ...extra }).then(after(okText));
  /** Run something that rewrites the text on the server, then reload so the boxes show the new text. */
  const rewrite = (fn: () => Promise<Result<unknown>>) => start(async () => {
    if (dirty && !(await save())) return;
    const r = await fn();
    if (!r.ok) { setMsg({ ok: false, text: r.error }); return; }
    window.location.reload();
  });
  const hasText = !!(f.title || f.description);

  const mark = (field: AiField) => p.aiPending.includes(field) && f[field] === p.initial[field] && editable
    ? <AiMark id={p.id} field={field} onDone={after("Marked as checked.")} /> : null;

  return (
    <div className="space-y-4">
      {editable && p.status === "draft" && (
        <Card>
          <CardTitle>Write it</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">Both options use only the facts on file above. Nothing is added that you haven&apos;t recorded.</p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <Button type="button" disabled={pending || !p.aiReady} onClick={() => { if (hasText && !window.confirm("Replace what's written with a new AI draft?")) return; rewrite(() => aiDraftAction(p.id)); }}>
              {pending ? "Working…" : "Write it for me"}
            </Button>
            <Button type="button" variant="secondary" disabled={pending} onClick={() => { const over = hasText && window.confirm("Replace what's written with the plain facts? Cancel keeps your text and only fills the blanks."); rewrite(() => fillFromFactsAction(p.id, over)); }}>
              Start from the facts
            </Button>
          </div>
          {!p.aiReady && <p className="mt-2 text-sm text-charcoal-soft">AI help isn&apos;t set up yet, so “Write it for me” is off. “Start from the facts” and writing it yourself both work.</p>}
        </Card>
      )}

      <Card className="space-y-3">
        <CardTitle>The listing</CardTitle>
        {p.aiNotes.length > 0 && p.aiPending.length > 0 && <Notice tone="amber" title="The AI wasn't sure about">{p.aiNotes.join("; ")}</Notice>}
        <div>
          {mark("title")}
          <Field label="Title" hint={`${f.title.length} characters. Many places cut titles off around 80.`}><Input value={f.title} disabled={!editable} onChange={(e) => set("title", e.target.value)} maxLength={200} /></Field>
        </div>
        <div>
          {mark("description")}
          <Field label="Description"><Textarea value={f.description} disabled={!editable} rows={8} onChange={(e) => set("description", e.target.value)} /></Field>
        </div>
        <div>
          {mark("keywords")}
          <Field label="Keywords" hint="Search words, separated by commas."><Input value={f.keywords} disabled={!editable} onChange={(e) => set("keywords", e.target.value)} /></Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Asking price"><Input value={f.price} disabled={!editable} inputMode="decimal" placeholder="not set" onChange={(e) => set("price", e.target.value)} /></Field>
          <Field label="Lowest you'd take"><Input value={f.minPrice} disabled={!editable} inputMode="decimal" placeholder="optional" onChange={(e) => set("minPrice", e.target.value)} /></Field>
        </div>
        {editable && <Button type="button" size="lg" className="w-full" disabled={pending || !dirty} onClick={() => start(async () => { await save(undefined, p.status === "ready" ? "Saved. Because it changed, it needs approving again." : "Saved."); })}>{pending ? "Saving…" : dirty ? "Save" : "Saved"}</Button>}
        {p.status === "ready" && editable && <p className="text-sm text-charcoal-soft">Changing an approved listing sends it back for approval.</p>}
        {msg && <p role={msg.ok ? "status" : "alert"} className={`rounded-2xl px-4 py-2 text-sm ${msg.ok ? "bg-sage-soft text-sage-deep" : "bg-rose-soft text-rose"}`}>{msg.text}</p>}
      </Card>

      <Card>
        <CardTitle>Post it yourself</CardTitle>
        <p className="mt-1 text-sm text-charcoal-soft">Copy the text and download the photos, then create the listing on {p.channelName ?? "the marketplace"} by hand.</p>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <CopyButton text={f.title} label="Copy title" />
          <CopyButton text={f.description} label="Copy description" />
          {p.hasPhotos
            ? <a href={`/api/listings/${p.id}/photos.zip`} className="inline-flex h-12 items-center justify-center rounded-full border border-taupe-soft bg-paper px-5 font-medium hover:bg-ivory-deep">Download photos</a>
            : <span className="inline-flex h-12 items-center justify-center rounded-full border border-dashed border-taupe px-5 text-sm text-charcoal-soft">No photos yet</span>}
        </div>
        {p.hasPhotos && <p className="mt-2 text-xs text-taupe-deep">{p.photosShared ? "These are the shared style photos, since this item has none of its own. " : ""}Photos download as the untouched originals in one zip file.</p>}
      </Card>

      {p.canEdit && p.status === "draft" && (
        <Card>
          <CardTitle>Approve</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">Approving says this draft is right and ready to post. It doesn&apos;t post anything.</p>
          {p.blocked ? <div className="mt-3"><Notice tone="rose">{p.blocked}</Notice></div> : (
            <Button type="button" size="lg" className="mt-3 w-full" disabled={pending || dirty} onClick={() => start(async () => { after("Approved. Post it when you're ready, then mark it as listed.")(await approveListingAction(p.id)); })}>Approve</Button>
          )}
          {dirty && <p className="mt-2 text-sm text-charcoal-soft">Save your changes first.</p>}
          {!p.hasChannel && <p className="mt-2 text-sm text-charcoal-soft">This draft has no place chosen yet, so it can&apos;t be approved. Choose one at the top of this page.</p>}
        </Card>
      )}

      {p.canEdit && p.status === "ready" && (
        <Card className="space-y-3">
          <div className="flex items-center gap-2"><CardTitle>Mark as listed</CardTitle><Badge tone="sage">Approved</Badge></div>
          <p className="text-sm text-charcoal-soft">After you&apos;ve posted it on {p.channelName ?? "the marketplace"} yourself, confirm here. The item then shows as listed.</p>
          {p.blocked && <Notice tone="rose">{p.blocked}</Notice>}
          <Field label="Listing number" hint="Optional. The marketplace's number for this listing."><Input value={ext.id} onChange={(e) => setExt({ ...ext, id: e.target.value })} autoCorrect="off" /></Field>
          <Field label="Link to the listing" hint="Optional."><Input value={ext.url} onChange={(e) => setExt({ ...ext, url: e.target.value })} inputMode="url" placeholder="https://" autoCorrect="off" autoCapitalize="none" /></Field>
          <Button type="button" size="lg" className="w-full" disabled={pending || dirty || !!p.blocked} onClick={() => start(async () => { after("Marked as listed.")(await markListedAction(p.id, { externalId: ext.id, externalUrl: ext.url })); })}>I posted it. Mark as listed</Button>
        </Card>
      )}

      {p.canEdit && ["draft", "ready", "active", "delist_needed"].includes(p.status) && (
        <Card>
          <CardTitle>{p.status === "active" || p.status === "delist_needed" ? "End this listing" : "Discard this draft"}</CardTitle>
          <p className="mt-1 text-sm text-charcoal-soft">{p.status === "active" ? "Use this after you've taken the listing down on the marketplace. The item goes back to being available unless it sold or is listed elsewhere." : p.status === "delist_needed" ? "Use this once you've removed the listing on the marketplace." : "The item stays in stock and goes back to the listing queue."}</p>
          <Button type="button" variant="secondary" className="mt-3" disabled={pending}
            onClick={() => { if (!window.confirm(p.status === "active" || p.status === "delist_needed" ? "End this listing? Make sure it's also been taken down on the marketplace." : "Discard this draft?")) return; start(async () => { after("Done.")(await endListingAction(p.id)); }); }}>
            {p.status === "active" || p.status === "delist_needed" ? "I took it down. End listing" : "Discard draft"}
          </Button>
        </Card>
      )}
    </div>
  );
}

/** For a draft started without a place: choose where it will be listed. Places that can't take it are shown with the reason. */
export function ChoosePlaceLater({ id, places }: { id: string; places: { id: string; name: string; blocked: string | null }[] }) {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const blocked = places.filter((x) => x.blocked);
  return (
    <Card className="space-y-3">
      <CardTitle>Where will this be listed?</CardTitle>
      <p className="text-sm text-charcoal-soft">This draft doesn&apos;t have a place yet. It needs one before it can be approved.</p>
      <Field label="Place">
        <Select value={value} onChange={(e) => { setValue(e.target.value); setError(null); }}>
          <option value="">Choose…</option>
          {places.filter((x) => !x.blocked).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </Select>
      </Field>
      <Button type="button" variant="secondary" disabled={!value || pending} onClick={() => start(async () => {
        const r = await setListingPlaceAction(id, value);
        if (!r.ok) setError(r.error); else router.refresh();
      })}>{pending ? "Saving…" : "Set place"}</Button>
      {error && <p role="alert" className="rounded-2xl bg-rose-soft px-4 py-2 text-sm text-rose">{error}</p>}
      {blocked.length > 0 && (
        <details className="text-sm text-charcoal-soft"><summary className="cursor-pointer">Places that aren&apos;t available ({blocked.length})</summary>
          <ul className="mt-1 list-disc space-y-1 pl-5">{blocked.map((x) => <li key={x.id}>{x.blocked}</li>)}</ul>
        </details>
      )}
    </Card>
  );
}
