import { fmtDay, fmtWeekday } from "@/lib/time";

/**
 * Items inventoried per day, as plain bars: one measure, one color, time left to right, today last.
 * Each bar names its day and count on hover and to a screen reader, the busiest day and today are labeled,
 * and the same numbers are available as a table underneath.
 */
export function Trend({ days }: { days: { day: string; count: number }[] }) {
  const max = Math.max(1, ...days.map((d) => d.count));
  const peak = days.reduce((b, d, i) => (d.count > days[b].count ? i : b), 0);
  const last = days.length - 1;
  return (
    <figure className="space-y-2">
      <div className="flex h-28 items-end gap-[2px]" role="img" aria-label={`Items inventoried per day for the last ${days.length} days. Today: ${days[last]?.count ?? 0}. Busiest day: ${days[peak]?.count ?? 0} on ${fmtDay(days[peak]?.day)}.`}>
        {days.map((d, i) => (
          <div key={d.day} className="group relative flex h-full min-w-0 flex-1 flex-col items-center justify-end" title={`${fmtWeekday(d.day)}: ${d.count.toLocaleString()} ${d.count === 1 ? "item" : "items"}`}>
            {(i === last || (i === peak && d.count > 0)) && <span className="mb-0.5 text-[11px] font-medium tabular-nums text-charcoal">{d.count.toLocaleString()}</span>}
            <div className={`w-full max-w-6 rounded-t-[4px] ${d.count === 0 ? "bg-taupe-soft" : "bg-sage-deep group-hover:brightness-90"}`}
              style={{ height: d.count === 0 ? "2px" : `${Math.max(4, Math.round((d.count / max) * 80))}%` }} />
          </div>
        ))}
      </div>
      <div className="flex justify-between border-t border-taupe-soft pt-1 text-[11px] text-taupe-deep" aria-hidden>
        <span>{fmtDay(days[0]?.day)}</span><span>Today</span>
      </div>
      <details className="text-sm text-charcoal-soft">
        <summary className="min-h-11 cursor-pointer py-2 font-medium">See the numbers</summary>
        <table className="w-full text-left tabular-nums">
          <thead><tr><th scope="col" className="py-1 font-medium">Day</th><th scope="col" className="py-1 text-right font-medium">Items inventoried</th></tr></thead>
          <tbody>{[...days].reverse().map((d) => <tr key={d.day} className="border-t border-taupe-soft/60"><td className="py-1">{fmtWeekday(d.day)}</td><td className="py-1 text-right">{d.count.toLocaleString()}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
}
