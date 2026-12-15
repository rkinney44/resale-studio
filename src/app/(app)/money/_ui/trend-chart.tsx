import { fmtCents } from "@/lib/money";
import type { TrendPoint } from "@/server/accounting";

/** Revenue and profit per week or month as paired bars. Plain inline SVG; the same numbers are in a table underneath. */
export function TrendChart({ points, unit }: { points: TrendPoint[]; unit: "week" | "month" }) {
  if (!points.length) return <p className="text-charcoal-soft">Once there are sales in this period, a chart of money in and profit shows up here.</p>;
  const W = 640, H = 220, padL = 8, padR = 8, padT = 12, padB = 26;
  const max = Math.max(1, ...points.map((p) => Math.max(p.revenueCents, p.profitCents)));
  const min = Math.min(0, ...points.map((p) => Math.min(p.revenueCents, p.profitCents)));
  const span = max - min;
  const y = (v: number) => padT + ((max - v) / span) * (H - padT - padB);
  const slot = (W - padL - padR) / points.length;
  const bar = Math.max(3, Math.min(22, slot * 0.36));
  const every = Math.ceil(points.length / 8);
  const anyUnknown = points.some((p) => p.unknownCostSales > 0);
  return (
    <figure>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`Money kept from buyers and profit by ${unit}. Highest ${unit}: ${fmtCents(max)}.`}>
        <line x1={padL} x2={W - padR} y1={y(0)} y2={y(0)} stroke="var(--color-taupe)" strokeWidth="1" />
        <line x1={padL} x2={W - padR} y1={y(max)} y2={y(max)} stroke="var(--color-taupe-soft)" strokeWidth="1" strokeDasharray="3 4" />
        <text x={W - padR} y={y(max) - 3} textAnchor="end" fontSize="11" fill="var(--color-taupe-deep)">{fmtCents(max, { whole: true })}</text>
        {points.map((p, i) => {
          const cx = padL + slot * i + slot / 2;
          const rv = y(Math.max(0, p.revenueCents)), rh = Math.abs(y(p.revenueCents) - y(0));
          const pv = y(Math.max(0, p.profitCents)), ph = Math.abs(y(p.profitCents) - y(0));
          return (
            <g key={p.from}>
              <title>{`${unit === "week" ? "Week of " : ""}${p.label}: kept ${fmtCents(p.revenueCents)}, profit ${fmtCents(p.profitCents)}${p.unknownCostSales ? ` (${p.unknownCostSales} sold with cost unknown, so profit is overstated)` : ""}`}</title>
              <rect x={cx - bar - 1} y={rv} width={bar} height={Math.max(rh, 1)} rx="2" fill="var(--color-blush-deep)" />
              <rect x={cx + 1} y={pv} width={bar} height={Math.max(ph, 1)} rx="2" fill="var(--color-sage-deep)" opacity={p.unknownCostSales ? 0.55 : 1} />
              {i % every === 0 && <text x={cx} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--color-charcoal-soft)">{p.label}</text>}
            </g>
          );
        })}
      </svg>
      <figcaption className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-charcoal-soft">
        <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-blush-deep" aria-hidden />Money kept from buyers</span>
        <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-sage-deep" aria-hidden />Profit after cost, fees and shipping</span>
        {anyUnknown && <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-sage-deep opacity-55" aria-hidden />Lighter: includes sales with cost unknown</span>}
      </figcaption>
      <details className="mt-2">
        <summary className="flex min-h-11 cursor-pointer items-center text-sm text-charcoal-soft">See the numbers</summary>
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-wide text-taupe-deep"><tr><th className="py-1 font-medium">{unit === "week" ? "Week of" : "Month"}</th><th className="py-1 text-right font-medium">Kept</th><th className="py-1 text-right font-medium">Profit</th></tr></thead>
          <tbody>{points.map((p) => <tr key={p.from} className="border-t border-taupe-soft/60"><td className="py-1">{p.label}{p.unknownCostSales ? " *" : ""}</td><td className="py-1 text-right tabular-nums">{fmtCents(p.revenueCents)}</td><td className="py-1 text-right tabular-nums">{fmtCents(p.profitCents)}</td></tr>)}</tbody>
        </table>
        {anyUnknown && <p className="mt-1 text-xs text-taupe-deep">* Includes sales whose item cost is unknown, so profit there is overstated.</p>}
      </details>
    </figure>
  );
}
