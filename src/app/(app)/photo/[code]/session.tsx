"use client";
import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, Camera, Check, Star } from "lucide-react";
import { Button, Card, LinkButton, Notice, Progress, SectionTitle } from "@/components/ui";
import { cn } from "@/lib/cn";
import { PendingWork, usePendingWork } from "@/components/offline/pending-work";
import { PhotoView } from "@/components/offline/photo-view";
import { QueueFullError, enqueuePhoto, getQueue, newKey, settled } from "@/lib/offline";
import { displayCopyFromUrl } from "@/lib/offline/copies";
import { photoHandler } from "@/lib/offline/handlers";
import { MAX_UPLOAD_BYTES, TOO_LARGE_MESSAGE } from "@/lib/upload-client";
import { addDisplayCopy, deletePhoto, makeCover, orderPhotos } from "../actions";

type Shot = { key: string; label: string };
type Photo = { id: string; url: string | null; displayUrl: string | null; needsDisplayCopy: boolean; shot: string; label: string };

export function Session({ item, shots, photos, canShoot, canRemove }: {
  item: { id: string; code: string; name: string }; shots: Shot[]; photos: Photo[]; canShoot: boolean; canRemove: boolean;
}) {
  const router = useRouter();
  const work = usePendingWork();
  // photos for this item that are saved on the phone but not on the server yet still count as taken
  const queued = useMemo(() => work.jobs.filter((j) => j.kind === "photo" && j.payload.itemCode === item.code), [work.jobs, item.code]);
  const has = useMemo(() => new Set([...photos.map((p) => p.shot), ...queued.filter((j) => j.state !== "failed").map((j) => String(j.payload.shot))]), [photos, queued]);
  const sending = queued.find((j) => j.state === "working");
  const pct = sending?.progress && sending.progress.total > 0 ? Math.min(100, Math.round((sending.progress.loaded / sending.progress.total) * 100)) : null;
  const madeCopies = useRef(new Set<string>());
  const firstOpen = shots.findIndex((s) => !has.has(s.key));
  const [index, setIndex] = useState(firstOpen === -1 ? shots.length : firstOpen);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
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
    setError(null); setJustSaved(null); setNote(null);
    if (file.size > MAX_UPLOAD_BYTES) { setError(TOO_LARGE_MESSAGE); if (input.current) input.current.value = ""; return; }
    setUploading(shot.label);
    try {
      // 1. keep it on the phone first, so a dropped connection or a closed app can't lose it
      const job = await enqueuePhoto({ file, itemCode: item.code, shot: shot.key, shotLabel: shot.label });
      // she can move on right away: the photo counts as taken once it is safely on the phone
      if (shot.key !== "other" && current?.key === shot.key) advance(index, shot.key);
      setUploading(null); if (input.current) input.current.value = ""; // the camera button is free again straight away
      // 2. the queue uploads it; wait a moment to be able to say "saved" when the connection is fine
      const state = await settled(job.id, 45_000);
      if (state === "sent") { setJustSaved(shot.label); router.refresh(); }
      else if (state === "failed") setError(`${shot.label} couldn't be saved: ${getQueue().snapshot().jobs.find((j) => j.id === job.id)?.lastError ?? "see the waiting list for the reason."} The photo is still on this phone: open the waiting list below to save it or try again.`);
      else setNote(`${shot.label} is saved on this phone and will upload by itself when the connection is back. Keep going.`);
    } catch (e) {
      if (e instanceof QueueFullError) {
        // no room to keep it on the phone: try sending it straight away instead, and say plainly if that fails too
        const now = Date.now();
        const r = await photoHandler({ id: newKey(), kind: "photo", payload: { itemCode: item.code, shot: shot.key }, idempotencyKey: newKey(), label: shot.label, blob: file, blobName: file.name, blobType: file.type, attempts: 0, state: "working", nextAt: 0, lastError: null, createdAt: now, updatedAt: now }, { onProgress: () => {} }).catch(() => null);
        if (r?.ok) { setJustSaved(shot.label); if (shot.key !== "other" && current?.key === shot.key) advance(index, shot.key); router.refresh(); }
        else setError(`${e.message} This photo was NOT saved.`);
      } else setError("The photo couldn't be kept on this phone, so it wasn't saved. Please take it again.");
    }
    finally { setUploading(null); if (input.current) input.current.value = ""; }
  };
  // a HEIC photo that has no JPEG copy yet, opened in a browser that can read it (Safari): make the copy now, once, quietly
  const fillDisplayCopy = (p: Photo) => {
    if (!canShoot || !p.url || madeCopies.current.has(p.id)) return;
    madeCopies.current.add(p.id);
    void (async () => {
      const blob = await displayCopyFromUrl(p.url!);
      if (!blob || blob.size > 4 * 1024 * 1024) return;
      const fd = new FormData(); fd.set("display", new File([blob], "display.jpg", { type: "image/jpeg" }));
      await addDisplayCopy(p.id, fd).catch(() => null);
    })();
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
                {uploading && <span className="text-charcoal-soft">Saving {uploading.toLowerCase()}…{pct !== null ? ` ${pct}%` : ""}</span>}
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
          {(uploading || sending) && (
            <div className="mx-auto mt-2 max-w-xs" data-testid="upload-progress">
              <div className="h-2 overflow-hidden rounded-full bg-ivory-deep" role="progressbar" aria-label="Upload progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
                <div className={cn("h-full rounded-full bg-sage transition-[width]", pct === null && "w-1/3 animate-pulse")} style={pct === null ? undefined : { width: `${pct}%` }} />
              </div>
            </div>
          )}
          {note && <div className="mt-3 text-left"><Notice tone="amber">{note}</Notice></div>}
          {error && <div className="mt-3 text-left"><Notice tone="rose">{error}</Notice></div>}
          <PendingWork className="mt-3 text-left" />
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
                  <PhotoView src={p.url} displaySrc={p.displayUrl} needsDisplayCopy={p.needsDisplayCopy} alt={`${p.label} of ${item.name}`} onShown={() => fillDisplayCopy(p)} />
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
