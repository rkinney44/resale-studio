"use client";
import { useEffect, useState } from "react";

/** A quiet clock: time spent and time left. No alarm, no color change, nothing happens at zero. */
export function GentleTimer({ startedAt, plannedMinutes }: { startedAt: string; plannedMinutes: number }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const t = setInterval(tick, 15000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, []);
  if (now === null) return <p className="text-sm text-charcoal-soft" aria-hidden>&nbsp;</p>;
  const spent = Math.max(0, Math.floor((now - new Date(startedAt).getTime()) / 60000));
  const left = plannedMinutes - spent;
  return (
    <p className="text-sm text-charcoal-soft" aria-live="off">
      <span className="tabular-nums">{spent} min</span> in · {left > 0 ? <><span className="tabular-nums">about {left} min</span> left</> : "you've reached the time you set. Wrap up whenever you like."}
    </p>
  );
}
