// Small inline SVG charts. No chart library. Both series share one axis, there is a legend, every bar has a
// hover/long-press title, and the same numbers are available as a table for screen readers and anyone who prefers it.
import * as React from "react";
import Link from "next/link";

// Checked for color-blind separation and contrast against the paper surface (see docs/_notes/ops.md).
export const SERIES_A = "#2f7d4f";
export const SERIES_B = "#c4873a";

export type PairPoint = { label: string; a: number; b: number; note?: string };

export function PairedBars({ points, aName, bName, format, summary, caption }: {
  points: PairPoint[]; aName: string; bName: string; format: (n: number) => string; summary: string; caption: string;
}) {
  const W = 360, H = 150, top = 8, bottom = 18, left = 2;
  const max = Math.max(1, ...points.flatMap((p) => [p.a, p.b]));
  const min = Math.min(0, ...points.flatMap((p) => [p.a, p.b]));
  const span = max - min;
  const plotH = H - top - bottom;
  const y = (v: number) => top + ((max - v) / span) * plotH;
  const slot = (W - left) / Math.max(1, points.length);
  const bw = Math.max(3, Math.min(11, (slot - 6) / 2));
  const zero = y(0);
  const bar = (v: number, x: number, fill: string, title: string, key: string) => {
    const h = Math.abs(y(v) - zero);
    if (v === 0) return <rect key={key} x={x} y={zero - 1} width={bw} height={1} fill={fill} opacity={0.35}><title>{title}</title></rect>;
    return <rect key={key} x={x} y={v > 0 ? zero - h : zero} width={bw} height={Math.max(1.5, h)} rx={Math.min(2, bw / 2)} fill={fill}><title>{title}</title></rect>;
  };
  const allZero = points.every((p) => p.a === 0 && p.b === 0);
  return (
    <figure className="m-0">
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-charcoal-soft">
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: SERIES_A }} />{aName}</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: SERIES_B }} />{bName}</span>
        <span className="ml-auto tabular-nums text-xs text-taupe-deep">top of chart: {format(max)}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={summary}>
        <line x1={0} x2={W} y1={top} y2={top} stroke="#e8e0d6" strokeWidth={1} strokeDasharray="2 4" />
        <line x1={0} x2={W} y1={zero} y2={zero} stroke="#b8a898" strokeWidth={1} />
        {points.map((p, i) => {
          const cx = left + slot * i + slot / 2;
          return (
            <g key={i}>
              {bar(p.a, cx - bw - 1, SERIES_A, `${p.label}: ${aName} ${format(p.a)}${p.note ? ` (${p.note})` : ""}`, "a")}
              {bar(p.b, cx + 1, SERIES_B, `${p.label}: ${bName} ${format(p.b)}${p.note ? ` (${p.note})` : ""}`, "b")}
              {(i === 0 || i === points.length - 1 || i === Math.floor(points.length / 2)) &&
                <text x={cx} y={H - 4} textAnchor={i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"} fontSize={10} fill="#86776a">{p.label}</text>}
            </g>
          );
        })}
        {allZero && <text x={W / 2} y={H / 2} textAnchor="middle" fontSize={12} fill="#86776a">Nothing to chart yet</text>}
      </svg>
      <figcaption className="mt-2 text-sm text-charcoal-soft">{summary}</figcaption>
      <details className="mt-1 text-sm">
        <summary className="cursor-pointer py-2 text-charcoal-soft underline-offset-2 hover:underline">See the numbers</summary>
        <div className="overflow-x-auto">
          <table className="w-full text-left tabular-nums">
            <caption className="sr-only">{caption}</caption>
            <thead><tr className="text-xs uppercase tracking-wide text-taupe-deep"><th className="py-1 pr-3 font-medium">Week of</th><th className="py-1 pr-3 font-medium">{aName}</th><th className="py-1 font-medium">{bName}</th></tr></thead>
            <tbody>{points.map((p, i) => <tr key={i} className="border-t border-taupe-soft/70"><td className="py-1 pr-3">{p.label}</td><td className="py-1 pr-3">{format(p.a)}</td><td className="py-1">{format(p.b)}{p.note ? <span className="text-taupe-deep"> ({p.note})</span> : null}</td></tr>)}</tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

/** Horizontal share bars for age ranges and the like: one hue, value written beside each bar. */
export function ShareBars({ rows }: { rows: { label: string; value: number; sub?: string; href?: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="space-y-2.5">
      {rows.map((r) => {
        const inner = (
          <>
            <div className="flex items-baseline justify-between gap-3 text-sm"><span>{r.label}</span><span className="tabular-nums text-charcoal-soft">{r.value.toLocaleString()}{r.sub ? ` · ${r.sub}` : ""}</span></div>
            <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-taupe-soft/70" aria-hidden><div className="h-full rounded-full" style={{ width: `${r.value === 0 ? 0 : Math.max(2, Math.round((r.value / max) * 100))}%`, background: SERIES_A }} /></div>
          </>
        );
        return <li key={r.label}>{r.href ? <Link href={r.href} className="block rounded-xl py-1 hover:bg-ivory-deep/60">{inner}</Link> : inner}</li>;
      })}
    </ul>
  );
}

/**
 * A small trend line for one measure over days. Days that were never measured are simply not on the line (no invented points);
 * the first and last values are written out, and the same numbers are in a table underneath.
 */
export function TrendLine({ points, summary, caption, unit }: { points: { label: string; value: number }[]; summary: string; caption: string; unit: string }) {
  const W = 320, H = 64, pad = 6;
  if (points.length < 2) return null;
  const max = Math.max(...points.map((p) => p.value)), min = Math.min(...points.map((p) => p.value));
  const span = Math.max(1, max - min);
  const x = (i: number) => pad + (i * (W - pad * 2)) / (points.length - 1);
  const y = (v: number) => pad + ((max - v) / span) * (H - pad * 2);
  const last = points[points.length - 1];
  return (
    <figure className="m-0">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-16 w-full" role="img" aria-label={summary} preserveAspectRatio="none">
        <polyline fill="none" stroke={SERIES_A} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" points={points.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ")} />
        <circle cx={x(points.length - 1)} cy={y(last.value)} r={3.5} fill={SERIES_A}><title>{`${last.label}: ${last.value.toLocaleString()} ${unit}`}</title></circle>
      </svg>
      <div className="flex justify-between text-xs tabular-nums text-taupe-deep"><span>{points[0].label}: {points[0].value.toLocaleString()}</span><span>{last.label}: {last.value.toLocaleString()}</span></div>
      <details className="mt-1 text-sm">
        <summary className="cursor-pointer py-2 text-charcoal-soft underline-offset-2 hover:underline">See the numbers</summary>
        <table className="w-full text-left tabular-nums">
          <caption className="sr-only">{caption}</caption>
          <thead><tr className="text-xs uppercase tracking-wide text-taupe-deep"><th className="py-1 pr-3 font-medium">Day</th><th className="py-1 font-medium">{unit}</th></tr></thead>
          <tbody>{points.map((p, i) => <tr key={i} className="border-t border-taupe-soft/70"><td className="py-1 pr-3">{p.label}</td><td className="py-1">{p.value.toLocaleString()}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
}
