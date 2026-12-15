"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import { Search } from "lucide-react";
import { findItemAction, type FindResult } from "./actions";

/**
 * Type or scan an item number, a brand, a size: the first matches appear right here with the bin in large type.
 * Without JavaScript (or if the lookup fails) the form simply opens Inventory with the same search.
 */
export function ItemFinder() {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<FindResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const gone = (s: string) => ["shipped", "donated", "disposed", "removed"].includes(s);
  return (
    <div>
      <form action="/inventory" method="get" role="search"
        onSubmit={(e) => {
          if (!q.trim()) return;
          e.preventDefault();
          start(async () => {
            const r = await findItemAction(q);
            if (r.ok) { setRes(r.data); setError(null); } else { setRes(null); setError(r.error); }
          });
        }}>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-taupe" aria-hidden />
            <input type="search" name="q" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find an item: number, brand, size" aria-label="Find an item and see its bin"
              autoComplete="off" enterKeyHint="search" className="h-12 w-full rounded-full border border-taupe-soft bg-paper pl-12 pr-4 text-charcoal placeholder:text-taupe focus:border-sage-deep focus:outline-none" />
          </div>
          <button type="submit" disabled={pending} className="inline-flex h-12 shrink-0 items-center justify-center rounded-full bg-charcoal px-5 font-medium text-ivory disabled:opacity-60">{pending ? "Looking" : "Find"}</button>
        </div>
      </form>
      <div aria-live="polite">
        {error && <p role="alert" className="mt-2 rounded-2xl bg-rose-soft px-4 py-2.5 text-sm text-rose">{error}</p>}
        {res && res.items.length === 0 && <p className="mt-2 text-sm text-charcoal-soft">Nothing matches &quot;{res.q}&quot;. Try fewer words or the item number.</p>}
        {res && res.items.length > 0 && (
          <ul className="mt-2 space-y-2">
            {res.items.map((i) => (
              <li key={i.code}>
                <Link href={`/inventory/${i.code}`} className="flex min-h-16 items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3 hover:border-taupe">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{i.name}</span>
                    <span className="block truncate text-sm text-charcoal-soft">{i.code}{i.details ? ` · ${i.details}` : ""} · {i.status}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block text-xs uppercase tracking-wide text-taupe-deep">{i.bin ? "Bin" : ""}</span>
                    <span className={i.bin ? "block font-display text-3xl leading-none text-sage-deep" : "block text-sm text-taupe-deep"}>{i.bin ?? (gone(i.statusKey) ? "Not on a shelf" : "No shelf yet")}</span>
                  </span>
                </Link>
              </li>
            ))}
            {res.total > res.items.length && (
              <li><Link href={`/inventory?q=${encodeURIComponent(res.q)}`} className="block px-1 py-2 text-sm text-charcoal-soft underline">Showing the first {res.items.length} of {res.total.toLocaleString()}. See them all</Link></li>
            )}
          </ul>
        )}
      </div>
    </div>
  );
}
