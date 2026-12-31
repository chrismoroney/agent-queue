import type { Repeat } from '../shared/types.ts';

/**
 * The next time in a series, after `now`. It always counts in days from the first time, in local
 * time, so that a clock change or a late start never shifts the rest of the series.
 */
export function nextRepeat(repeat: Repeat, from: number, now: number): number {
  const step = repeat === 'weekly' ? 7 : 1;
  const first = new Date(from);
  const at = (n: number) => new Date(
    first.getFullYear(), first.getMonth(), first.getDate() + n * step, first.getHours(), first.getMinutes());
  // Start a little early, since days with a clock change are not 24 hours long.
  let n = Math.max(0, Math.floor((now - from) / (step * 24 * 60 * 60_000)) - 1);
  for (;; n++) {
    const next = at(n);
    if (next.getTime() <= now) continue;
    if (repeat === 'weekdays' && (next.getDay() === 0 || next.getDay() === 6)) continue;
    return next.getTime();
  }
}
