import Link from "next/link";
import { buttonClass } from "@/components/ui";

/** Previous / next page links with big tap targets. `href(page)` builds the link for a page number. */
export function Pager({ page, pages, total, noun, href }: { page: number; pages: number; total: number; noun: string; href: (page: number) => string }) {
  if (pages <= 1) return total > 0 ? <p className="mt-3 text-center text-sm text-charcoal-soft">{total} {noun}</p> : null;
  return (
    <nav aria-label="Pages" className="mt-4 flex items-center justify-between gap-3">
      {page > 1 ? <Link href={href(page - 1)} className={buttonClass("secondary", "md")}>‹ Previous</Link> : <span className={buttonClass("secondary", "md", "pointer-events-none opacity-40")} aria-disabled="true">‹ Previous</span>}
      <span className="text-center text-sm text-charcoal-soft">Page {page} of {pages}<br />{total} {noun}</span>
      {page < pages ? <Link href={href(page + 1)} className={buttonClass("secondary", "md")}>Next ›</Link> : <span className={buttonClass("secondary", "md", "pointer-events-none opacity-40")} aria-disabled="true">Next ›</span>}
    </nav>
  );
}
