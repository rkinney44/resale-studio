"use client";
import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { MapPin, PackageCheck } from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge, Button, Card, LinkButton, Thumb } from "@/components/ui";
import { Scanner, scanFeedback } from "@/components/scanner";
import { enqueueAction } from "@/lib/offline";
import { moveItemsAction, scanAction } from "../inventory/actions";
import { statusLabel, statusTone } from "../inventory/shared";

type Hit = Extract<Awaited<ReturnType<typeof scanAction>>, { ok: true }>["data"];
type Pending = { id: string; code: string; name: string };
type Note = { tone: "sage" | "amber" | "rose"; text: string; href?: string; link?: string };
type Moved = { key: number; code: string; name: string; bin: string };

const NOTE_TONE = { sage: "bg-sage-soft text-sage-deep", amber: "bg-amber-soft text-[#8a6420]", rose: "bg-rose-soft text-rose" };

export function ScanClient({ canMove, canFin, initialMode }: { canMove: boolean; canFin: boolean; initialMode: "lookup" | "shelve" }) {
  const router = useRouter();
  const [mode, setMode] = useState<"lookup" | "shelve">(initialMode);
  const [hit, setHit] = useState<Hit | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [busy, setBusy] = useState(false);
  // put-away state. Refs mirror the state so scans that arrive back to back always see the latest values.
  const [bin, setBinState] = useState<{ id: string; code: string } | null>(null);
  const [pending, setPendingState] = useState<Pending[]>([]);
  const [count, setCount] = useState(0);
  const [log, setLog] = useState<Moved[]>([]);
  const binRef = useRef(bin), pendingRef = useRef(pending), modeRef = useRef(mode), queue = useRef<Promise<void>>(Promise.resolve()), seq = useRef(0);
  const setBin = (b: typeof bin) => { binRef.current = b; setBinState(b); };
  const setPending = (p: Pending[]) => { pendingRef.current = p; setPendingState(p); };
  const switchMode = (m: "lookup" | "shelve") => { modeRef.current = m; setMode(m); setNote(null); };

  const place = async (items: Pending[], target: { code: string }) => {
    let r: Awaited<ReturnType<typeof moveItemsAction>>;
    try { r = await moveItemsAction(items.map((i) => i.id), target.code); }
    catch {
      // no connection: each move waits on this device and finishes by itself (safe to repeat: one key per move)
      try {
        for (const i of items) await enqueueAction("assign_bin", { itemCode: i.code, binCode: target.code }, `${i.code} to ${target.code}`);
      } catch { setNote({ tone: "rose", text: "That didn't go through and couldn't be saved on this device. Check your connection and scan it again." }); return false; }
      setCount((c) => c + items.length);
      setLog((l) => [...items.map((i) => ({ key: ++seq.current, code: i.code, name: i.name, bin: `${target.code} (waiting to send)` })).reverse(), ...l].slice(0, 8));
      setNote({ tone: "amber", text: `No connection right now. ${items.length === 1 ? `${items[0].code} going in ${target.code} is` : `${items.length} items going in ${target.code} are`} saved on this device and will finish by itself.` });
      return true;
    }
    if (!r.ok) { scanFeedback("error"); setNote({ tone: "rose", text: r.error }); return false; }
    setCount((c) => c + items.length);
    setLog((l) => [...items.map((i) => ({ key: ++seq.current, code: i.code, name: i.name, bin: r.data.locationCode })).reverse(), ...l].slice(0, 8));
    setNote({ tone: "sage", text: items.length === 1 ? `${items[0].code} is in ${r.data.locationCode}.` : `${items.length} items are in ${r.data.locationCode}.` });
    return true;
  };

  const handle = async (raw: string) => {
    setBusy(true);
    try {
      const r = await scanAction(raw);
      if (!r.ok) { setNote({ tone: "rose", text: r.error }); return; }
      const d = r.data;
      // a printed label that isn't on anything yet: go attach it
      if (d.kind === "item" && d.status === "reserved_label") { router.push(`/recovery?label=${d.code}`); return; }
      if (modeRef.current === "lookup") { setHit(d); setNote(null); return; }

      if (d.kind === "item" && d.id) {
        const item = { id: d.id, code: d.code, name: d.item?.display_name ?? d.label };
        if (["shipped", "donated", "disposed", "removed"].includes(d.status ?? "")) { setNote({ tone: "amber", text: `${d.code} is marked ${statusLabel(d.status ?? "").toLowerCase()}, so it isn't shelved.`, href: `/inventory/${d.code}`, link: "Open it" }); return; }
        if (binRef.current) await place([item], binRef.current);
        else {
          if (!pendingRef.current.some((p) => p.id === item.id)) setPending([...pendingRef.current, item]);
          setNote({ tone: "amber", text: `Got ${d.code}. Now scan the bin it's going in.` });
        }
      } else if (d.kind === "location" && d.id) {
        if (pendingRef.current.length) { const items = pendingRef.current; if (await place(items, d)) setPending([]); }
        else { setBin({ id: d.id, code: d.code }); setNote({ tone: "sage", text: `Filling ${d.code}. Scan each item that goes in it.` }); }
      } else if (d.kind === "unknown" && d.href?.startsWith("/locations")) {
        setNote({ tone: "amber", text: d.label, href: d.href, link: "Add this bin" });
      } else {
        setNote({ tone: "amber", text: d.kind === "unknown" ? d.label : "To shelve, scan an item label or a bin label." });
      }
    } catch { setNote({ tone: "rose", text: "That scan didn't go through. Check your connection and scan it again." }); }
    finally { setBusy(false); }
  };
  const onScan = (raw: string) => { queue.current = queue.current.then(() => handle(raw)); };

  const tab = (m: "lookup" | "shelve", label: string) => (
    <button type="button" role="tab" aria-selected={mode === m} onClick={() => switchMode(m)}
      className={cn("min-h-12 flex-1 rounded-full px-4 text-[15px] font-medium transition", mode === m ? "bg-charcoal text-ivory" : "text-charcoal hover:bg-taupe-soft/60")}>{label}</button>
  );

  return (
    <div className="space-y-4">
      {canMove && <div role="tablist" aria-label="What scanning does" className="flex gap-1 rounded-full border border-taupe-soft bg-paper p-1">{tab("lookup", "Look up")}{tab("shelve", "Put away")}</div>}

      {mode === "shelve" && (
        <Card className={bin ? "border-sage bg-sage-soft" : undefined}>
          {bin ? (
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <MapPin className="h-8 w-8 shrink-0 text-sage-deep" aria-hidden />
                <div className="min-w-0"><div className="text-sm text-sage-deep">Filling</div><div className="truncate font-display text-4xl leading-none">{bin.code}</div></div>
              </div>
              <Button type="button" variant="secondary" size="sm" onClick={() => { setBin(null); setNote(null); }}>Done with this bin</Button>
            </div>
          ) : pending.length ? (
            <div>
              <p className="font-display text-xl">Now scan the bin</p>
              <ul className="mt-2 space-y-1">
                {pending.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="min-w-0 truncate"><span className="font-medium tabular-nums">{p.code}</span> · {p.name}</span>
                    <button type="button" className="min-h-11 px-2 text-charcoal-soft underline" onClick={() => setPending(pending.filter((x) => x.id !== p.id))}>Remove</button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div>
              <p className="font-display text-xl">Scan an item, then its bin</p>
              <p className="text-charcoal-soft">Or scan a bin first, then every item going into it.</p>
            </div>
          )}
        </Card>
      )}

      <Scanner onScan={onScan} placeholder={mode === "shelve" ? (bin ? "Scan the next item" : pending.length ? "Scan the bin" : "Scan an item or a bin") : "Scan or type a code"} />
      {busy && <p className="text-sm text-charcoal-soft" aria-live="polite">Looking…</p>}
      {note && (
        <div role="status" aria-live="assertive" className={cn("animate-pop rounded-2xl px-4 py-3 text-lg font-medium", NOTE_TONE[note.tone])}>
          {note.text} {note.href && <Link href={note.href} className="underline">{note.link}</Link>}
        </div>
      )}

      {mode === "shelve" && count > 0 && (
        <Card>
          <div className="flex items-center gap-3">
            <PackageCheck className="h-7 w-7 text-sage-deep" aria-hidden />
            <p className="font-display text-2xl"><span className="tabular-nums" data-testid="shelved-count">{count.toLocaleString()}</span> put away this session</p>
          </div>
          <ul className="mt-3 divide-y divide-taupe-soft/70 text-sm">
            {log.map((m) => (
              <li key={m.key} className="flex items-center justify-between gap-3 py-2">
                <Link href={`/inventory/${m.code}`} className="min-w-0 truncate"><span className="font-medium tabular-nums">{m.code}</span> · {m.name}</Link>
                <span className="shrink-0 font-medium text-sage-deep">{m.bin}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {mode === "lookup" && hit && <Result hit={hit} canMove={canMove} canFin={canFin}
        onShelveItem={() => { if (hit.id) { setPending([{ id: hit.id, code: hit.code, name: hit.item?.display_name ?? hit.label }]); setBin(null); switchMode("shelve"); setNote({ tone: "amber", text: `Got ${hit.code}. Now scan the bin it's going in.` }); } }}
        onFillBin={() => { if (hit.id) { setPending([]); setBin({ id: hit.id, code: hit.code }); switchMode("shelve"); setNote({ tone: "sage", text: `Filling ${hit.code}. Scan each item that goes in it.` }); } }} />}

      {mode === "lookup" && !hit && !note && (
        <p className="text-center text-charcoal-soft">Use the camera button, a handheld scanner, or type the code and press return.</p>
      )}
    </div>
  );
}

function Result({ hit, canMove, canFin, onShelveItem, onFillBin }: { hit: Hit; canMove: boolean; canFin: boolean; onShelveItem: () => void; onFillBin: () => void }) {
  if (hit.kind === "item") {
    const sold = hit.status === "sold";
    const shelvable = !["shipped", "donated", "disposed", "removed"].includes(hit.status ?? "");
    return (
      <Card className="animate-pop">
        <div className="flex gap-4">
          <Thumb src={hit.photoUrl} alt={hit.label} className="w-24 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2"><span className="font-medium tabular-nums">{hit.code}</span><Badge tone={statusTone(hit.status ?? "")}>{statusLabel(hit.status ?? "")}</Badge></div>
            <div className="mt-1 truncate font-display text-xl">{hit.item?.display_name ?? hit.label}</div>
            <div className="truncate text-sm text-charcoal-soft">{[hit.item?.brand, hit.item?.size, hit.item?.color].filter(Boolean).join(" · ")}</div>
          </div>
        </div>
        <div className={cn("mt-4 flex items-center gap-3 rounded-2xl px-4 py-3", sold ? "bg-amber-soft" : "bg-ivory-deep")}>
          <MapPin className="h-6 w-6 shrink-0 text-sage-deep" aria-hidden />
          <div><div className="text-sm text-charcoal-soft">{sold ? "Sold. It's in" : "It's in"}</div><div className="font-display text-3xl leading-none">{hit.item?.location_code ?? "No shelf yet"}</div></div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <LinkButton href={hit.href ?? `/inventory/${hit.code}`} className="flex-1">Open item</LinkButton>
          {canMove && shelvable && <Button type="button" variant="secondary" onClick={onShelveItem}>{hit.item?.location_code ? "Move it" : "Put it away"}</Button>}
        </div>
      </Card>
    );
  }
  if (hit.kind === "location") {
    return (
      <Card className="animate-pop">
        <div className="text-sm text-charcoal-soft">Shelf or bin</div>
        <div className="font-display text-5xl leading-tight">{hit.code}</div>
        <p className="text-charcoal-soft">{hit.label !== `Bin ${hit.code}` ? `${hit.label} · ` : ""}{hit.bin ? `${hit.bin.item_count.toLocaleString()} ${hit.bin.item_count === 1 ? "item" : "items"} in it${hit.bin.capacity ? `, room for about ${hit.bin.capacity.toLocaleString()}` : ""}` : ""}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <LinkButton href={`/inventory?bin=${hit.id}`} className="flex-1">See what&apos;s in it</LinkButton>
          {canMove && <Button type="button" variant="secondary" onClick={onFillBin}>Put items here</Button>}
        </div>
      </Card>
    );
  }
  if (hit.kind === "product") {
    return (
      <Card className="animate-pop">
        <div className="text-sm text-charcoal-soft">Product</div>
        <div className="font-display text-2xl">{hit.label}</div>
        <div className="mt-4 flex flex-wrap gap-2">
          <LinkButton href={`/add?product=${hit.id}`} className="flex-1">Add one of these</LinkButton>
          <LinkButton href={`/products/${hit.id}`} variant="secondary">Open product</LinkButton>
        </div>
      </Card>
    );
  }
  if (hit.kind === "upc") {
    return (
      <Card className="animate-pop">
        <div className="text-sm text-charcoal-soft">Barcode {hit.code}</div>
        <div className="font-display text-2xl">This one is new to you</div>
        <p className="text-charcoal-soft">Name it once and every future scan of this barcode will know what it is.</p>
        <div className="mt-4"><LinkButton href={hit.href ?? `/add?upc=${hit.code}`} className="w-full">Add it</LinkButton></div>
      </Card>
    );
  }
  if (hit.kind === "lot") {
    return (
      <Card className="animate-pop">
        <div className="text-sm text-charcoal-soft">Purchase</div>
        <div className="font-display text-3xl">{hit.code}</div>
        <div className="mt-4 flex flex-wrap gap-2">
          <LinkButton href={`/inventory?q=${hit.code}`} className="flex-1">See its items</LinkButton>
          {hit.id && <LinkButton href={`/labels/purchases?lot=${hit.id}`} variant="secondary">Print box labels</LinkButton>}
          {canFin && hit.href && <LinkButton href={hit.href} variant="secondary">Open purchase</LinkButton>}
        </div>
      </Card>
    );
  }
  return (
    <Card className="animate-pop">
      <div className="font-display text-xl">{hit.label}</div>
      <p className="mt-1 break-all text-sm text-charcoal-soft">Scanned: {hit.code}</p>
      {hit.href && <div className="mt-4"><LinkButton href={hit.href} className="w-full">{hit.href.startsWith("/locations") ? "Add this bin" : "Continue"}</LinkButton></div>}
    </Card>
  );
}
