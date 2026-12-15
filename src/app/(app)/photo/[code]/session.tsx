"use client";
import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, Camera, Check, Star } from "lucide-react";
import { Button, Card, LinkButton, Notice, Progress, SectionTitle } from "@/components/ui";
import { cn } from "@/lib/cn";
import { prepareUploads } from "@/lib/upload-client";
import { deletePhoto, makeCover, orderPhotos, uploadPhoto } from "../actions";

type Shot = { key: string; label: string };
type Photo = { id: string; url: string | null; shot: string; label: string };

/** A smaller JPEG copy so AI can read the photo quickly. The original file is uploaded untouched alongside it. */
async function smallCopy(file: File): Promise<{ blob: Blob | null; width: number | null; height: number | null }> {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1568 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.85));
    const size = { width: bmp.width, height: bmp.height };
    bmp.close();
    return { blob, ...size };
  } catch { return { blob: null, width: null, height: null }; }
}

export function Session({ item, shots, photos, canShoot, canRemove }: {
  item: { id: string; code: string; name: string }; shots: Shot[]; photos: Photo[]; canShoot: boolean; canRemove: boolean;
}) {
  const router = useRouter();
  const has = useMemo(() => new Set(photos.map((p) => p.shot)), [photos]);
  const firstOpen = shots.findIndex((s) => !has.has(s.key));
  const [index, setIndex] = useState(firstOpen === -1 ? shots.length : firstOpen);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const input = useRef<HTMLInputElement>(null);

  const current: Shot | null = index < shots.length ? shots[index] : null;
  const done = shots.filter((s) => has.has(s.key)).length;
  const advance = (from: number, taken?: string) => {
    for (let i = from + 1; i < shots.length; i++) if (!has.has(shots[i].key) && shots[i].key !== taken && !skipped.includes(shots[i].key)) { setIndex(i); return; }
    setIndex(shots.length);
  };

  const onFile = async (file: File | undefined, shot: Shot | { key: "other"; label: string }) => {
    if (!file) return;
    setError(null); setJustSaved(null); setUploading(shot.label);
    try {
      const small = await smallCopy(file);
      const form = new FormData();
      form.set("file", file); form.set("itemId", item.id); form.set("itemCode", item.code); form.set("shot", shot.key);
      if (small.blob) form.set("preview", new File([small.blob], "preview.jpg", { type: "image/jpeg" }));
      if (small.width) form.set("width", String(small.width));
      if (small.height) form.set("height", String(small.height));
      const r = await uploadPhoto(await prepareUploads(form));
      if (!r.ok) { setError(r.error); return; }
      setJustSaved(shot.label);
      if (shot.key !== "other" && current?.key === shot.key) advance(index, shot.key);
      router.refresh();
    } catch { setError("The photo didn't upload. Check your connection and try again. Nothing was lost on your phone."); }
    finally { setUploading(null); if (input.current) input.current.value = ""; }
  };
  const act = (fn: () => Promise<{ ok: boolean; error?: string }>) => { setError(null); start(async () => { const r = await fn(); if (!r.ok) setError(r.error ?? "That didn't save."); else router.refresh(); }); };
  const move = (i: number, by: -1 | 1) => { const ids = photos.map((p) => p.id); const j = i + by; if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; act(() => orderPhotos(item.id, ids)); };

  return (
    <div className="space-y-4">
      {shots.length > 0 && <Progress value={done} max={shots.length} label="Photos on the list" tone="blush" />}

      <ol className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1" aria-label="Photo list">
        {shots.map((s, i) => {
          const ok = has.has(s.key), on = i === index;
          return (
            <li key={s.key} className="shrink-0">
              <button type="button" onClick={() => setIndex(i)} aria-current={on ? "step" : undefined}
                className={cn("flex h-11 items-center gap-1.5 rounded-full border px-3.5 text-sm font-medium transition", on ? "border-charcoal bg-charcoal text-ivory" : ok ? "border-sage bg-sage-soft text-sage-deep" : "border-taupe-soft bg-paper text-charcoal-soft")}>
                {ok && <Check className="h-4 w-4" aria-hidden />}{s.label}<span className="sr-only">{ok ? " (taken)" : skipped.includes(s.key) ? " (skipped)" : " (not taken yet)"}</span>
              </button>
            </li>
          );
        })}
      </ol>

      {canShoot && (
        <Card className="text-center">
          {current ? (
            <div className="space-y-3 animate-rise" key={current.key}>
              <div className="text-sm text-charcoal-soft">Photo {index + 1} of {shots.length}</div>
              <h2 className="font-display text-3xl">{current.label}</h2>
              {has.has(current.key) && <p className="text-sm text-sage-deep">Already taken. Taking another adds a new photo and keeps the first.</p>}
              <label className={cn("mx-auto flex h-36 w-36 cursor-pointer flex-col items-center justify-center gap-2 rounded-full bg-charcoal text-ivory shadow-[var(--shadow-soft)] transition active:scale-95 focus-within:outline focus-within:outline-2 focus-within:outline-offset-4 focus-within:outline-sage-deep", uploading && "pointer-events-none opacity-60")}>
                <Camera className="h-10 w-10" aria-hidden />
                <span className="text-base font-medium">{uploading ? "Saving…" : has.has(current.key) ? "Retake" : "Take photo"}</span>
                <input ref={input} type="file" accept="image/*" capture="environment" className="sr-only" disabled={!!uploading} aria-label={`Take photo: ${current.label}`} onChange={(e) => onFile(e.target.files?.[0], current)} />
              </label>
              <div aria-live="polite" className="min-h-6 text-sm">
                {uploading && <span className="text-charcoal-soft">Saving {uploading.toLowerCase()}…</span>}
                {!uploading && justSaved && <span className="inline-flex items-center gap-1 font-medium text-sage-deep animate-pop"><Check className="h-4 w-4" aria-hidden /> {justSaved} saved</span>}
              </div>
              <Button variant="ghost" disabled={!!uploading} onClick={() => { setSkipped((s) => [...s, current.key]); setJustSaved(null); advance(index); }}>{has.has(current.key) ? "Next photo" : "Skip this one"}</Button>
            </div>
          ) : (
            <div className="space-y-3 animate-rise">
              <h2 className="font-display text-2xl">{done === shots.length ? "All photos taken" : "That's the list"}</h2>
              <p className="text-charcoal-soft">{done === shots.length ? `${item.code} is ready.` : `${shots.length - done} skipped. Tap one above to go back to it, or move on.`}</p>
              <LinkButton href={`/photo?done=${item.code}`} size="lg" className="w-full">Next item</LinkButton>
              <label className={cn("flex h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-full border border-taupe-soft bg-paper font-medium focus-within:outline focus-within:outline-2 focus-within:outline-sage-deep", uploading && "pointer-events-none opacity-60")}>
                <Camera className="h-5 w-5" aria-hidden /> {uploading ? "Saving…" : "Add an extra photo"}
                <input ref={input} type="file" accept="image/*" capture="environment" className="sr-only" disabled={!!uploading} onChange={(e) => onFile(e.target.files?.[0], { key: "other", label: "Extra photo" })} />
              </label>
              <div aria-live="polite" className="min-h-6 text-sm">{!uploading && justSaved && <span className="inline-flex items-center gap-1 font-medium text-sage-deep animate-pop"><Check className="h-4 w-4" aria-hidden /> {justSaved} saved</span>}</div>
            </div>
          )}
          {error && <div className="mt-3 text-left"><Notice tone="rose">{error}</Notice></div>}
        </Card>
      )}

      {photos.length > 0 && (
        <section>
          <SectionTitle>This item&rsquo;s photos</SectionTitle>
          <p className="-mt-1 mb-2 text-sm text-charcoal-soft">The first one is the cover. {canShoot ? "Use the arrows to change the order." : ""}</p>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {photos.map((p, i) => (
              <li key={p.id} className="rounded-2xl border border-taupe-soft/70 bg-paper p-2">
                <div className="relative aspect-square overflow-hidden rounded-xl bg-ivory-deep">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  {p.url ? <img src={p.url} alt={`${p.label} of ${item.name}`} loading="lazy" className="h-full w-full object-cover" /> : <div className="flex h-full items-center justify-center text-xs text-taupe">No preview</div>}
                  {i === 0 && <span className="absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded-full bg-charcoal/85 px-2 py-0.5 text-xs font-medium text-ivory"><Star className="h-3 w-3" aria-hidden /> Cover</span>}
                </div>
                <div className="mt-1.5 truncate text-sm font-medium capitalize">{p.label}</div>
                {canShoot && (
                  <div className="mt-1 flex items-center gap-1">
                    <button type="button" disabled={pending || i === 0} onClick={() => move(i, -1)} aria-label={`Move ${p.label} earlier`} className="flex h-11 w-11 items-center justify-center rounded-full border border-taupe-soft disabled:opacity-30"><ArrowLeft className="h-4 w-4" aria-hidden /></button>
                    <button type="button" disabled={pending || i === photos.length - 1} onClick={() => move(i, 1)} aria-label={`Move ${p.label} later`} className="flex h-11 w-11 items-center justify-center rounded-full border border-taupe-soft disabled:opacity-30"><ArrowRight className="h-4 w-4" aria-hidden /></button>
                    {i > 0 && <button type="button" disabled={pending} onClick={() => act(() => makeCover(item.id, p.id))} className="h-11 flex-1 rounded-full border border-taupe-soft px-2 text-xs font-medium">Make cover</button>}
                  </div>
                )}
                {canRemove && (
                  <button type="button" disabled={pending} onClick={() => { if (window.confirm(`Remove this ${p.label.toLowerCase()} photo from ${item.code}?`)) act(() => deletePhoto(p.id)); }}
                    className="mt-1 h-11 w-full rounded-full text-xs font-medium text-rose underline underline-offset-4">Remove</button>
                )}
              </li>
            ))}
          </ul>
          {!canRemove && canShoot && <p className="mt-2 text-sm text-charcoal-soft">Took a bad one? Retake it. The owner can remove the old photo.</p>}
        </section>
      )}
    </div>
  );
}
