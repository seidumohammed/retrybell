import type { Delivery } from './api';

export interface Mark {
  /** 0 is the first attempt and 100 is the last one planned. */
  at: number;
  kind: 'delivered' | 'failed' | 'running' | 'next';
  number: number;
}

const SMALLEST_GAP = 3.5;

/**
 * Place attempts on a line. The real waits run from seconds to a day, so an
 * exact line would put the early marks on top of each other. This one is bent
 * just enough to separate them, and later gaps are still wider.
 */
export function marksOf(
  delivery: Pick<
    Delivery,
    'attempts' | 'waitsMs' | 'status' | 'dueAt' | 'attemptsStarted'
  >,
): Mark[] {
  const { attempts, waitsMs, status, dueAt, attemptsStarted } = delivery;
  const total = waitsMs.reduce((sum, wait) => sum + wait, 0) || 1;
  const bend = Math.min(
    Math.max(Math.log(0.05) / Math.log((waitsMs[0] ?? 0) / total || 0.5), 0.4),
    0.9,
  );
  const first = attempts[0] ? Date.parse(attempts[0].startedAt) : 0;

  const wanted: { time: number; kind: Mark['kind']; number: number }[] = attempts.map(
    (a) => ({
      time: Date.parse(a.startedAt) - first,
      kind: a.result === 'delivered' ? 'delivered' : 'failed',
      number: a.number,
    }),
  );
  const planned = waitsMs
    .slice(0, attempts.length)
    .reduce((sum, wait) => sum + wait, 0);
  if (status === 'sending') {
    wanted.push({
      time: Math.max(planned, wanted.at(-1)?.time ?? 0),
      kind: 'running',
      number: attemptsStarted,
    });
  } else if (status === 'waiting') {
    const time = attempts.length && dueAt ? Date.parse(dueAt) - first : 0;
    wanted.push({ time, kind: 'next', number: attemptsStarted + 1 });
  }

  let before = -SMALLEST_GAP;
  const marks = wanted.map(({ time, kind, number }) => {
    const place = Math.min(Math.max(time, 0) / total, 1) ** bend * 100;
    before = Math.max(place, before + SMALLEST_GAP);
    return { at: before, kind, number };
  });
  // If pushing apart ran past the end, move the last ones back.
  let limit = 100;
  for (const mark of marks.toReversed()) {
    mark.at = Math.max(0, Math.min(mark.at, limit));
    limit = mark.at - SMALLEST_GAP;
  }
  return marks;
}

/** "in 12 seconds", "in 27 minutes", "3 days ago" */
export function fromNow(date: string | number, now: number): string {
  const seconds = Math.round((new Date(date).getTime() - now) / 1000);
  const size = Math.abs(seconds);
  const words = new Intl.RelativeTimeFormat('en', { numeric: 'always' });
  if (size < 60) return words.format(seconds, 'second');
  if (size < 3600) return words.format(Math.trunc(seconds / 60), 'minute');
  if (size < 86_400) return words.format(Math.trunc(seconds / 3600), 'hour');
  return words.format(Math.trunc(seconds / 86_400), 'day');
}

export function lengthOf(ms: number): string {
  const [size, unit] =
    ms < 1000
      ? [ms, 'ms']
      : ms < 60_000
        ? [Math.round(ms / 100) / 10, 's']
        : ms < 3_600_000
          ? [Math.round(ms / 60_000), 'min']
          : [Math.round(ms / 3_600_000), 'h'];
  return `${size} ${unit}`;
}
