"use client";
import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Scanner } from "@/components/scanner";
import { Button, Card, Field, Input, Notice, SectionTitle } from "@/components/ui";
import { cn } from "@/lib/cn";
import { archiveSpot, moveEverything, saveLocation, scanItemInto } from "../actions";

type Log = { key: number; ok: boolean; title: string; detail: string };

export function BinTools({ loc, count, canEdit, canArchive, others }: {
  loc: { id: string; code: string; name: string | null; capacity: number | null }; count: number; canEdit: boolean; canArchive: boolean; others: { code: string; name: string | null }[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState<"scan" | "move" | "edit" | null>(null);
  const [log, setLog] = useState<Log[]>([]);
  const [busy, setBusy] = useState(0);
  const seq = useRef(0);
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [target, setTarget] = useState("");
  const [name, setName] = useState(loc.name ?? "");
  const [capacity, setCapacity] = useState(loc.capacity === null ? "" : String(loc.capacity));

  const onScan = async (raw: string) => {
    setBusy((b) => b + 1);
    const r = await scanItemInto(loc.id, raw);
    setBusy((b) => b - 1);
    const key = ++seq.current;
    setLog((l) => [r.ok
      ? { key, ok: true, title: `${r.data.item_code} · ${r.data.name}`, detail: [r.data.note ?? (r.data.from ? `Moved from ${r.data.from}` : "Shelved"), `${r.data.count}${r.data.capacity !== null ? ` of ${r.data.capacity}` : ""} here now`, r.data.over ? "This is over its limit" : null].filter(Boolean).join(" · ") }
      : { key, ok: false, title: raw, detail: r.error }, ...l].slice(0, 30));
    if (r.ok) router.refresh();
  };
  const tab = (k: "scan" | "move" | "edit", label: string) => (
    <button type="button" aria-expanded={open === k} onClick={() => { setOpen(open === k ? null : k); setMsg(null); }}
      className={cn("h-12 flex-1 rounded-full border px-3 text-sm font-medium transition", open === k ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{label}</button>
  );

  return (
    <section>
      <SectionTitle>Do something here</SectionTitle>
      <div className="flex gap-2">
        {tab("scan", "Scan items in")}
        {tab("move", "Move everything")}
        {canEdit && tab("edit", "Edit")}
      </div>

      {open === "scan" && (
        <Card className="mt-3 space-y-3 animate-rise">
          <p className="text-charcoal-soft">Scan one item after another. Each goes into {loc.code} right away.</p>
          <Scanner onScan={onScan} placeholder="Scan an item label" />
          <div aria-live="polite" className="space-y-1.5">
            {busy > 0 && <p className="text-sm text-charcoal-soft">Saving…</p>}
            {log.map((l) => (
              <div key={l.key} className={cn("rounded-2xl px-3 py-2 text-sm animate-pop", l.ok ? "bg-sage-soft text-sage-deep" : "bg-rose-soft text-rose")}>
                <div className="font-medium">{l.ok ? "Added: " : "Not added: "}{l.title}</div><div>{l.detail}</div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {open === "move" && (
        <Card className="mt-3 space-y-3 animate-rise">
          {count === 0 ? <p className="text-charcoal-soft">There&rsquo;s nothing here to move.</p> : (
            <form className="space-y-3" onSubmit={(e) => {
              e.preventDefault(); setMsg(null);
              if (!window.confirm(`Move all ${count} ${count === 1 ? "item" : "items"} from ${loc.code} to ${target.toUpperCase()}?`)) return;
              start(async () => { const r = await moveEverything(loc.id, target); setMsg(r.ok ? { ok: true, text: `Moved ${r.data.moved} ${r.data.moved === 1 ? "item" : "items"} to ${r.data.to}.` } : { ok: false, text: r.error }); if (r.ok) { setTarget(""); router.refresh(); } });
            }}>
              <Field label={`Move all ${count} ${count === 1 ? "item" : "items"} to`} hint="Type or scan the other shelf or bin. Each item's history shows the move.">
                <Input list="other-spots" value={target} onChange={(e) => setTarget(e.target.value.toUpperCase().replace(/^LOC:/, ""))} placeholder="A-01-02" autoCapitalize="characters" autoCorrect="off" required />
                <datalist id="other-spots">{others.map((o) => <option key={o.code} value={o.code}>{o.name ?? ""}</option>)}</datalist>
              </Field>
              <Button type="submit" className="w-full" disabled={pending || !target.trim()}>{pending ? "Moving…" : "Move everything"}</Button>
            </form>
          )}
          {msg && <Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice>}
        </Card>
      )}

      {open === "edit" && canEdit && (
        <Card className="mt-3 space-y-4 animate-rise">
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); setMsg(null); start(async () => { const r = await saveLocation(loc.id, name, capacity); setMsg(r.ok ? { ok: true, text: "Saved." } : { ok: false, text: r.error }); if (r.ok) router.refresh(); }); }}>
            <Field label="Name (optional)"><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Summer dresses" /></Field>
            <Field label="How many items fit?" hint="Leave empty for no limit."><Input inputMode="numeric" value={capacity} onChange={(e) => setCapacity(e.target.value.replace(/\D/g, "").slice(0, 5))} /></Field>
            <Button type="submit" className="w-full" disabled={pending}>{pending ? "Saving…" : "Save"}</Button>
          </form>
          {msg && <Notice tone={msg.ok ? "sage" : "rose"}>{msg.text}</Notice>}
          <div className="border-t border-taupe-soft pt-3">
            {canArchive
              ? <Button variant="ghost" className="w-full text-rose" disabled={pending} onClick={() => { if (!window.confirm(`Archive ${loc.code}? It comes off the map. Its history is kept.`)) return; setMsg(null); start(async () => { const r = await archiveSpot(loc.id); if (r && !r.ok) setMsg({ ok: false, text: r.error }); }); }}>Archive {loc.code}</Button>
              : <p className="text-sm text-charcoal-soft">To archive {loc.code}, move everything out of it first.</p>}
          </div>
        </Card>
      )}
    </section>
  );
}
