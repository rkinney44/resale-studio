"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Trash2 } from "lucide-react";
import { Button, Field, Input, Textarea } from "@/components/ui";
import { Chips, ErrorNote } from "../inventory/ui";
import { PHOTO_TEMPLATES } from "../inventory/shared";
import { archiveProductAction, deleteVariantAction, saveProductAction, saveVariantAction, type ProductFormValues } from "./actions";

export function ProductForm({ id, initial, brands, categories }: { id: string | null; initial: ProductFormValues; brands: string[]; categories: string[] }) {
  const router = useRouter();
  const [v, setV] = useState(initial);
  const [more, setMore] = useState(!!id);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, start] = useTransition();
  const set = (patch: Partial<ProductFormValues>) => { setV({ ...v, ...patch }); setSaved(false); };
  const text = (k: keyof ProductFormValues) => ({ value: v[k] as string, onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set({ [k]: e.target.value } as Partial<ProductFormValues>), autoComplete: "off" });
  const submit = (e: React.FormEvent) => {
    e.preventDefault(); setErr(null);
    start(async () => {
      const r = await saveProductAction(id, v);
      if (!r.ok) { setErr(r.error); return; }
      if (id) { setSaved(true); router.refresh(); } else router.push(`/products/${r.data.id}`);
    });
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="Name"><Input {...text("name")} required placeholder="Floral wrap dress" /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Brand"><Input {...text("brand")} list="pf-brands" /></Field>
        <Field label="Category"><Input {...text("category")} list="pf-categories" /></Field>
      </div>
      <datalist id="pf-brands">{brands.map((b) => <option key={b} value={b} />)}</datalist>
      <datalist id="pf-categories">{categories.map((c) => <option key={c} value={c} />)}</datalist>
      <div>
        <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">Photo style</span>
        <Chips label="Photo style" options={PHOTO_TEMPLATES} clearable={false} value={v.photoTemplate as (typeof PHOTO_TEMPLATES)[number]["value"]} onChange={(t) => set({ photoTemplate: t ?? "apparel" })} />
        <p className="mt-1 text-xs text-taupe-deep">Decides which shots the photo guide asks for.</p>
      </div>
      {!more && <button type="button" className="min-h-11 text-sm text-charcoal-soft underline" onClick={() => setMore(true)}>Add more details (optional)</button>}
      {more && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Style or model number"><Input {...text("model")} /></Field>
            <Field label="Barcode number" hint="The number under the barcode on the tag."><Input {...text("upc")} inputMode="numeric" /></Field>
            <Field label="Subcategory"><Input {...text("subcategory")} /></Field>
            <Field label="Material"><Input {...text("material")} /></Field>
            <Field label="Original retail price"><Input {...text("retail")} inputMode="decimal" placeholder="68.00" /></Field>
            <Field label="Suggested price" hint="A starting point for listings."><Input {...text("suggested")} inputMode="decimal" placeholder="34.00" /></Field>
          </div>
          <Field label="Description"><Textarea {...text("description")} rows={3} /></Field>
          <Field label="Authenticity notes" hint="Serial numbers, date codes, paperwork you have."><Textarea {...text("authenticityNotes")} rows={2} /></Field>
          <label className="flex min-h-11 items-center gap-3">
            <input type="checkbox" className="h-5 w-5 accent-[var(--color-sage-deep)]" checked={v.sharedPhotosOk} onChange={(e) => set({ sharedPhotosOk: e.target.checked })} />
            <span>These are new and identical, so one set of photos can be used for all of them</span>
          </label>
          <p className="text-sm text-taupe-deep">What you paid isn&apos;t kept here. Cost belongs to each item, from the purchase it came in.</p>
        </>
      )}
      <ErrorNote>{err}</ErrorNote>
      {saved && <p role="status" className="rounded-2xl bg-sage-soft px-4 py-3 text-sm text-sage-deep">Saved.</p>}
      <Button type="submit" size="lg" className="w-full" disabled={busy}>{busy ? "Saving…" : id ? "Save changes" : "Create product"}</Button>
    </form>
  );
}

export function ArchiveButton({ id, archived }: { id: string; archived: boolean }) {
  const router = useRouter();
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  return (
    <div className="space-y-2">
      <Button type="button" variant="secondary" disabled={busy} onClick={() => {
        if (!archived && !window.confirm("Hide this product from pickers? Its items stay exactly as they are, and you can bring it back any time.")) return;
        start(async () => { const r = await archiveProductAction(id, !archived); if (!r.ok) setErr(r.error); else router.refresh(); });
      }}>{archived ? "Bring this product back" : "Hide this product"}</Button>
      <ErrorNote>{err}</ErrorNote>
    </div>
  );
}

type V = { id: string; size: string; color: string; pattern: string; material: string; style: string };
const EMPTY = { size: "", color: "", pattern: "", material: "", style: "" };

function VariantFields({ v, set }: { v: typeof EMPTY; set: (p: Partial<typeof EMPTY>) => void }) {
  const f = (k: keyof typeof EMPTY, label: string, ph: string) => (
    <Field label={label}><Input value={v[k]} onChange={(e) => set({ [k]: e.target.value })} placeholder={ph} autoComplete="off" /></Field>
  );
  return <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">{f("size", "Size", "M")}{f("color", "Color", "Sage")}{f("pattern", "Pattern", "Floral")}{f("material", "Material", "Linen")}{f("style", "Style", "Petite")}</div>;
}

/** Add a size/color, or rename or remove one. Removing is only possible while no item uses it. */
export function VariantEditor({ productId, variant, canDelete }: { productId: string; variant: V | null; canDelete?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [v, setV] = useState(variant ? { size: variant.size, color: variant.color, pattern: variant.pattern, material: variant.material, style: variant.style } : EMPTY);
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const save = () => {
    setErr(null);
    start(async () => {
      const r = await saveVariantAction(productId, variant?.id ?? null, v);
      if (!r.ok) { setErr(r.error); return; }
      if (!variant) setV(EMPTY);
      setOpen(false); router.refresh();
    });
  };
  const remove = () => {
    if (!variant || !window.confirm("Remove this size and color?")) return;
    setErr(null);
    start(async () => { const r = await deleteVariantAction(productId, variant.id); if (!r.ok) setErr(r.error); else router.refresh(); });
  };
  if (!open) {
    return variant
      ? <button type="button" aria-label="Edit this size and color" onClick={() => setOpen(true)} className="flex h-11 w-11 items-center justify-center rounded-full text-charcoal-soft hover:bg-taupe-soft"><Pencil className="h-5 w-5" /></button>
      : <Button type="button" variant="secondary" className="w-full" onClick={() => setOpen(true)}>Add a size or color</Button>;
  }
  return (
    <div className="w-full space-y-3 rounded-2xl bg-ivory-deep p-3">
      <VariantFields v={v} set={(p) => setV({ ...v, ...p })} />
      <ErrorNote>{err}</ErrorNote>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={save} disabled={busy}>{busy ? "Saving…" : variant ? "Save" : "Add"}</Button>
        <Button type="button" variant="ghost" onClick={() => { setOpen(false); setErr(null); }} disabled={busy}>Cancel</Button>
        {variant && canDelete && <Button type="button" variant="ghost" className="ml-auto text-rose" onClick={remove} disabled={busy}><Trash2 className="h-4 w-4" aria-hidden />Remove</Button>}
      </div>
    </div>
  );
}
