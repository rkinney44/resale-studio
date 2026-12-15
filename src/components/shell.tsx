"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Home, ScanLine, Plus, Package, Shirt, Menu } from "lucide-react";
import { cn } from "@/lib/cn";
import { PendingWork } from "@/components/offline/pending-work";

const TABS = [
  { href: "/", label: "Home", Icon: Home },
  { href: "/scan", label: "Scan", Icon: ScanLine },
  { href: "/add", label: "Add Item", Icon: Plus, primary: true },
  { href: "/orders", label: "Orders", Icon: Package },
  { href: "/inventory", label: "Inventory", Icon: Shirt },
];

export function Shell({ children, name, badge }: { children: React.ReactNode; name: string; badge?: { orders?: number } }) {
  const path = usePathname();
  const active = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));
  const bare = /\/run$/.test(path) || path.startsWith("/labels/print"); // full-screen surfaces
  if (bare) return <>{children}</>;
  return (
    <div className="min-h-dvh lg:flex">
      {/* desktop sidebar */}
      <aside className="no-print hidden lg:flex lg:w-60 lg:flex-col lg:border-r lg:border-taupe-soft lg:bg-paper/70 lg:px-4 lg:py-6">
        <Link href="/" className="mb-6 px-2 font-display text-2xl">Resale Studio</Link>
        <nav className="space-y-1">
          {TABS.map(({ href, label, Icon }) => (
            <Link key={href} href={href} className={cn("flex items-center gap-3 rounded-2xl px-3 py-2.5 text-[15px] transition", active(href) ? "bg-blush-soft font-medium" : "hover:bg-taupe-soft/50")}>
              <Icon className="h-5 w-5" strokeWidth={1.75} />{label}
              {href === "/orders" && !!badge?.orders && <span className="ml-auto rounded-full bg-rose px-2 text-xs text-white">{badge.orders}</span>}
            </Link>
          ))}
          <Link href="/more" className={cn("flex items-center gap-3 rounded-2xl px-3 py-2.5 text-[15px] transition", active("/more") ? "bg-blush-soft font-medium" : "hover:bg-taupe-soft/50")}>
            <Menu className="h-5 w-5" strokeWidth={1.75} />More
          </Link>
        </nav>
        <div className="mt-auto px-2 text-sm text-charcoal-soft">{name}</div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="no-print safe-top flex items-center justify-between px-4 pt-3 lg:hidden">
          <Link href="/" className="font-display text-xl">Resale Studio</Link>
          <Link href="/more" aria-label="More" className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-taupe-soft/60"><Menu className="h-6 w-6" strokeWidth={1.75} /></Link>
        </div>
        <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-36 pt-4 sm:px-6 lg:pb-24 lg:pt-8">{children}</main>
      </div>

      {/* work waiting to reach the server (photos, scans). Pinned above the tab bar on phones, bottom right on desktop; shows nothing when empty */}
      <PendingWork floating />

      {/* mobile tab bar */}
      <nav className="no-print safe-bottom fixed inset-x-0 bottom-0 z-40 border-t border-taupe-soft bg-paper/95 backdrop-blur lg:hidden" aria-label="Main">
        <div className="mx-auto grid max-w-md grid-cols-5 items-end px-2 pt-1.5">
          {TABS.map(({ href, label, Icon, primary }) => (
            <Link key={href} href={href} className="flex flex-col items-center gap-0.5 py-1 text-[11px]" aria-current={active(href) ? "page" : undefined}>
              <span className={cn("relative flex items-center justify-center rounded-full transition",
                primary ? "-mt-5 h-14 w-14 bg-charcoal text-ivory shadow-lg" : "h-9 w-12",
                !primary && active(href) && "bg-blush-soft")}>
                <Icon className={primary ? "h-7 w-7" : "h-[22px] w-[22px]"} strokeWidth={1.75} />
                {href === "/orders" && !!badge?.orders && <span className="absolute -right-0.5 -top-0.5 min-w-5 rounded-full bg-rose px-1 text-center text-[10px] leading-5 text-white">{badge.orders}</span>}
              </span>
              <span className={cn(active(href) ? "font-semibold text-charcoal" : "text-charcoal-soft")}>{label}</span>
            </Link>
          ))}
        </div>
      </nav>
    </div>
  );
}
