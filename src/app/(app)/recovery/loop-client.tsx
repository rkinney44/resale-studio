"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Sparkles } from "lucide-react";
import { Button, Card, Field, Input, LinkButton } from "@/components/ui";
import { Scanner } from "@/components/scanner";
import { COMMON_SIZES } from "../inventory/shared";
import { BinPicker, Chips, ErrorNote, PhotoInput, uploadPhotosFor } from "../inventory/ui";
import { recoverySaveAction, recoveryScanAction } from "./actions";

type Note = { tone: "amber" | "rose" | "sage"; text: string; href?: string; link?: string };
const TONE = { sage: "bg-sage-soft text-sage-deep", amber: "bg-amber-soft text-[#8a6420]", rose: "bg-rose-soft text-rose" };
const CHEERS = ["Nice.", "Got it.", "On the shelf.", "One more done.", "Lovely."];

/**
 * The fast loop: scan a printed label (or make a new number), say roughly what it is, scan a bin, next.
 * Nothing here asks about cost, receipts or listings. Those come later.
 */
export function RecoveryLoop({ initialLabel, brands, categories, labelsWaiting }: { initialLabel: string | null; brands: string[]; categories: string[]; labelsWaiting: number }) {
  const router = useRouter();
  // null = waiting for a label; "new" = make a new number on save; otherwise the scanned label's item number
  const [label, setLabel] = useState<string | "new" | null>(null);
  const [name, setName] = useState("");
  const [brand, setBrand] = useState<string | null>(null);
  const [otherBrand, setOtherBrand] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [size, setSize] = useState<string | null>(null);
  const [otherSize, setOtherSize] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [bin, setBin] = useState<{ id: string; code: string } | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [count, setCount] = useState(0);
  const [last, setLast] = useState<{ code: string; bin: string | null; fresh: boolean; what: string | null; photoError: string | null } | null>(null);
  const started = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);

  const scan = async (raw: string) => {
    setNote(null); setBusy("Checking…");
    try {
      const r = await recoveryScanAction(raw);
      if (!r.ok) { setNote({ tone: "rose", text: r.error }); return; }
      const d = r.data;
      if (d.kind === "bin") { setBin(d.bin); setNote({ tone: "sage", text: `Everything you save now goes into ${d.bin.code}.` }); }
      else if (d.kind === "other") setNote({ tone: "amber", text: "That isn't an item label. Scan one of your printed item labels, or make a new number below." });
      else if (d.state === "ready") { setLabel(d.code); setLast(null); }
      else if (d.state === "in_use") setNote({ tone: "amber", text: `${d.code} is already on ${d.label ? `"${d.label}"` : "another item"}. Grab the next label.`, href: `/inventory/${d.code}`, link: "Open it" });
      else setNote({ tone: "amber", text: `${d.code} hasn't been printed from this app yet, so it can't be used.`, href: "/labels", link: "Print labels" });
    } catch { setNote({ tone: "rose", text: "That scan didn't go through. Check your connection and scan it again." }); }
    finally { setBusy(null); }
  };

  // arriving from a scanned label elsewhere in the app
  useEffect(() => {
    if (initialLabel && !started.current) { started.current = true; void scan(initialLabel); }
  }, [initialLabel]);
  useEffect(() => { if (label) nameRef.current?.focus(); }, [label]);

  const reset = () => { setLabel(null); setName(""); setBrand(null); setOtherBrand(""); setCategory(null); setSize(null); setOtherSize(""); setFiles([]); setErr(null); };

  const save = async () => {
    if (!label) return;
    setErr(null); setBusy("Saving…");
    try {
      const r = await recoverySaveAction({ itemCode: label === "new" ? null : label, name, brand: otherBrand.trim() || brand || "", category: category ?? "", size: otherSize.trim() || size || "", binCode: bin?.code ?? null });
      if (!r.ok) { setErr(r.error); return; }
      let photoError: string | null = null;
      if (files.length) {
        const up = await uploadPhotosFor(r.data.item_code, files, (d, t) => setBusy(d < t ? `Saving photo ${d + 1} of ${t}…` : "Finishing…"));
        if (up.failed) photoError = up.error;
      }
      setCount((c) => c + 1);
      setLast({ code: r.data.item_code, bin: r.data.locationCode, fresh: !r.data.activated, what: r.data.quickName, photoError });
      reset();
      router.refresh(); // the progress numbers below
    } catch { setErr("That didn't go through. Check your connection and try again."); }
    finally { setBusy(null); }
  };

  return (
    <div className="space-y-4">
      {last && !label && (
        <Card className="animate-pop border-sage bg-sage-soft" role="status" aria-live="polite">
          <p className="text-sm font-medium text-sage-deep">{CHEERS[count % CHEERS.length]} {count > 1 ? `${count} done this session.` : "Your first one this session."}</p>
          <p className="font-display text-4xl leading-tight tabular-nums" data-testid="recovery-saved-code">{last.code}</p>
          <p className="text-charcoal-soft">{last.what ?? "No description yet"}{last.bin ? ` · in ${last.bin}` : " · no shelf yet"}</p>
          {last.fresh && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <LinkButton href={`/labels?items=${last.code}`} size="sm">Print its label</LinkButton>
              <span className="text-sm text-charcoal-soft">or write the number on a tag for now.</span>
            </div>
          )}
          {last.photoError && <p className="mt-2 rounded-xl bg-amber-soft px-3 py-2 text-sm text-[#8a6420]">It&apos;s saved, but a photo didn&apos;t make it: {last.photoError}</p>}
        </Card>
      )}

      {!label ? (
        <Card>
          <h3 className="font-display text-xl">{count ? "Next one" : "Stick a label on something, then scan it"}</h3>
          <p className="mb-3 text-charcoal-soft">{labelsWaiting > 0 ? `${labelsWaiting.toLocaleString()} printed ${labelsWaiting === 1 ? "label is" : "labels are"} ready to use.` : "No printed labels are waiting. You can print a sheet, or make numbers one at a time."}</p>
          <Scanner onScan={(c) => void scan(c)} placeholder="Scan the item's label" paused={!!busy} />
          {busy && <p className="mt-2 text-sm text-charcoal-soft">{busy}</p>}
          {note && <div role="status" className={`mt-3 rounded-2xl px-4 py-3 text-sm ${TONE[note.tone]}`}>{note.text} {note.href && <Link href={note.href} className="font-semibold underline">{note.link}</Link>}</div>}
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-taupe-soft/70 pt-4">
            <Button type="button" variant="secondary" onClick={() => { setLabel("new"); setLast(null); setNote(null); }}>No printed label? Make a new number</Button>
          </div>
          {bin && <p className="mt-3 text-sm text-sage-deep">Saving into {bin.code}. <button type="button" className="min-h-11 underline" onClick={() => setBin(null)}>Change bin</button></p>}
        </Card>
      ) : (
        <Card className="animate-rise space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-sm text-charcoal-soft">{label === "new" ? "New item" : "Label"}</div>
              <div className="font-display text-3xl leading-tight tabular-nums">{label === "new" ? "Number comes when you save" : label}</div>
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={reset} disabled={!!busy}>Cancel</Button>
          </div>

          <Field label="What is it?" hint="A few words is plenty. You can leave anything blank.">
            <Input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} placeholder="Floral maxi dress" autoComplete="off" enterKeyHint="done" />
          </Field>

          {categories.length > 0 && (
            <div><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Kind of thing</span><Chips label="Kind of thing" options={categories} value={category} onChange={setCategory} /></div>
          )}
          <div>
            <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Brand</span>
            {brands.length > 0 && <Chips label="Brand" options={brands} value={otherBrand ? null : brand} onChange={(b) => { setBrand(b); setOtherBrand(""); }} className="mb-2" />}
            <Input value={otherBrand} onChange={(e) => { setOtherBrand(e.target.value); if (e.target.value) setBrand(null); }} placeholder={brands.length ? "Another brand" : "Brand, if you know it"} aria-label="Another brand" autoComplete="off" />
          </div>
          <div>
            <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Size</span>
            <Chips label="Size" options={COMMON_SIZES} value={otherSize ? null : size} onChange={(s) => { setSize(s); setOtherSize(""); }} className="mb-2" />
            <Input value={otherSize} onChange={(e) => { setOtherSize(e.target.value); if (e.target.value) setSize(null); }} placeholder="Another size, like 8 or 32x30" aria-label="Another size" autoComplete="off" autoCapitalize="characters" className="w-56" />
          </div>

          <div><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Photo, if it&apos;s easy</span><PhotoInput files={files} onChange={setFiles} max={4} /></div>

          <div><span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Where is it going?</span><BinPicker value={bin} onChange={setBin} /></div>

          <ErrorNote>{err}</ErrorNote>
          <Button type="button" size="lg" className="w-full" onClick={save} disabled={!!busy}>{busy ?? "Save and next"}</Button>
          <p className="flex items-center justify-center gap-1.5 text-center text-sm text-taupe-deep"><Sparkles className="h-4 w-4" aria-hidden />Cost, receipts and listings can all wait.</p>
        </Card>
      )}
    </div>
  );
}
