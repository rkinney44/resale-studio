import * as React from "react";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { fmtCents } from "@/lib/money";

// Small shared kit in the shadcn style: plain components, Tailwind classes, no hidden behavior.

type BtnVariant = "primary" | "secondary" | "ghost" | "danger" | "blush";
type BtnSize = "md" | "lg" | "sm";
const btnBase = "inline-flex items-center justify-center gap-2 rounded-full font-medium transition active:scale-[0.98] disabled:opacity-50 disabled:pointer-events-none select-none";
const btnVariants: Record<BtnVariant, string> = {
  primary: "bg-charcoal text-ivory hover:bg-charcoal/90",
  secondary: "bg-paper text-charcoal border border-taupe-soft hover:bg-ivory-deep",
  ghost: "text-charcoal hover:bg-taupe-soft/60",
  danger: "bg-rose text-white hover:bg-rose/90",
  blush: "bg-blush text-charcoal hover:bg-blush/80",
};
const btnSizes: Record<BtnSize, string> = { sm: "h-9 px-4 text-sm", md: "h-12 px-5 text-base", lg: "h-14 px-7 text-lg" };
export function buttonClass(variant: BtnVariant = "primary", size: BtnSize = "md", className?: string) {
  return cn(btnBase, btnVariants[variant], btnSizes[size], className);
}
export function Button({ variant = "primary", size = "md", className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: BtnSize }) {
  return <button className={buttonClass(variant, size, className)} {...props} />;
}
export function LinkButton({ variant = "primary", size = "md", className, href, children }: { variant?: BtnVariant; size?: BtnSize; className?: string; href: string; children: React.ReactNode }) {
  return <Link href={href} className={buttonClass(variant, size, className)}>{children}</Link>;
}

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("rounded-[var(--radius-card)] bg-paper border border-taupe-soft/70 shadow-[var(--shadow-soft)] p-4 sm:p-5", className)} {...props} />;
}
export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn("font-display text-lg text-charcoal", className)} {...props} />;
}

export function PageHeader({ title, subtitle, back, action }: { title: string; subtitle?: string; back?: string; action?: React.ReactNode }) {
  return (
    <header className="mb-5 flex items-start justify-between gap-3 animate-rise">
      <div className="min-w-0">
        {back && <Link href={back} className="mb-1 inline-block text-sm text-charcoal-soft hover:text-charcoal">← Back</Link>}
        <h1 className="font-display text-[1.75rem] leading-tight text-charcoal sm:text-3xl">{title}</h1>
        {subtitle && <p className="mt-1 text-charcoal-soft">{subtitle}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </header>
  );
}

const fieldBase = "w-full h-12 rounded-2xl border border-taupe-soft bg-paper px-4 text-charcoal placeholder:text-taupe focus:border-sage-deep focus:outline-none";
export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...props }, ref) {
  return <input ref={ref} className={cn(fieldBase, className)} {...props} />;
});
export function Select({ className, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cn(fieldBase, "appearance-none pr-8", className)} {...props} />;
}
export function Textarea({ className, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(fieldBase, "h-auto min-h-24 py-3", className)} {...props} />;
}
export function Field({ label, hint, children, className }: { label: string; hint?: string; children: React.ReactNode; className?: string }) {
  return (
    <label className={cn("block", className)}>
      <span className="mb-1.5 block text-sm font-medium text-charcoal-soft">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-taupe-deep">{hint}</span>}
    </label>
  );
}

type Tone = "neutral" | "sage" | "blush" | "amber" | "rose";
const tones: Record<Tone, string> = {
  neutral: "bg-taupe-soft text-charcoal",
  sage: "bg-sage-soft text-sage-deep",
  blush: "bg-blush-soft text-blush-deep",
  amber: "bg-amber-soft text-[#8a6420]",
  rose: "bg-rose-soft text-rose",
};
export function Badge({ tone = "neutral", className, children }: { tone?: Tone; className?: string; children: React.ReactNode }) {
  return <span className={cn("inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium", tones[tone], className)}>{children}</span>;
}

/** Money for display. Unknown renders as "Unknown", never as $0. */
export function Money({ cents, className, unknown = "Unknown" }: { cents: number | null | undefined; className?: string; unknown?: string }) {
  if (cents === null || cents === undefined) return <span className={cn("text-taupe-deep italic", className)}>{unknown}</span>;
  return <span className={cn("tabular-nums", className)}>{fmtCents(cents)}</span>;
}

export function Stat({ label, value, sub, tone, href }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: Tone; href?: string }) {
  const body = (
    <div className={cn("rounded-[var(--radius-card)] border border-taupe-soft/70 bg-paper p-4 shadow-[var(--shadow-soft)] transition", href && "hover:border-taupe")}>
      <div className="text-xs font-medium uppercase tracking-wide text-taupe-deep">{label}</div>
      <div className={cn("mt-1 font-display text-2xl tabular-nums", tone === "rose" && "text-rose", tone === "sage" && "text-sage-deep")}>{value}</div>
      {sub && <div className="mt-0.5 text-sm text-charcoal-soft">{sub}</div>}
    </div>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

export function Progress({ value, max, tone = "sage", label }: { value: number; max: number; tone?: "sage" | "blush" | "amber"; label?: string }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  const bar = tone === "sage" ? "bg-sage" : tone === "blush" ? "bg-blush-deep" : "bg-amber";
  return (
    <div>
      {label && <div className="mb-1 flex justify-between text-sm"><span>{label}</span><span className="tabular-nums text-charcoal-soft">{value.toLocaleString()} of {max.toLocaleString()}</span></div>}
      <div className="h-2.5 w-full overflow-hidden rounded-full bg-taupe-soft" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className={cn("h-full rounded-full transition-all duration-500", bar)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function EmptyState({ title, body, action }: { title: string; body?: string; action?: React.ReactNode }) {
  return (
    <div className="rounded-[var(--radius-card)] border border-dashed border-taupe bg-paper/60 px-6 py-10 text-center">
      <p className="font-display text-xl">{title}</p>
      {body && <p className="mx-auto mt-1 max-w-sm text-charcoal-soft">{body}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function Notice({ tone = "amber", title, children }: { tone?: "amber" | "sage" | "rose" | "blush"; title?: string; children?: React.ReactNode }) {
  return (
    <div className={cn("rounded-2xl px-4 py-3 text-sm", tones[tone])} role="status">
      {title && <div className="font-semibold">{title}</div>}
      {children && <div className={cn(title && "mt-0.5")}>{children}</div>}
    </div>
  );
}

export function Thumb({ src, alt, className }: { src: string | null | undefined; alt: string; className?: string }) {
  return (
    <div className={cn("relative aspect-square overflow-hidden rounded-2xl bg-ivory-deep", className)}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {src ? <img src={src} alt={alt} loading="lazy" className="h-full w-full object-cover" /> : <div className="flex h-full w-full items-center justify-center text-xs text-taupe">No photo</div>}
    </div>
  );
}

export function Row({ href, children, className }: { href?: string; children: React.ReactNode; className?: string }) {
  const cls = cn("flex items-center gap-3 rounded-2xl border border-taupe-soft/70 bg-paper p-3 transition", href && "hover:border-taupe active:scale-[0.995]", className);
  return href ? <Link href={href} className={cls}>{children}</Link> : <div className={cls}>{children}</div>;
}

export function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return <div className="mb-2 mt-6 flex items-center justify-between"><h2 className="font-display text-xl">{children}</h2>{action}</div>;
}
