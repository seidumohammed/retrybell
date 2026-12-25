import { describe, expect, it } from 'vitest';
import type { Attempt } from './api';
import { fromNow, lengthOf, marksOf } from './marks';

const START = Date.parse('2027-01-14T18:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const REAL = [
  5_000,
  5 * MINUTE,
  30 * MINUTE,
  ...[2, 5, 10, 14, 20, 24].map((h) => h * HOUR),
];

function tried(waits: number[], last = 'bad_reply'): Attempt[] {
  let time = START;
  return [0, ...waits].map((wait, i) => ({
    number: i + 1,
    startedAt: new Date((time += wait)).toISOString(),
    durationMs: 50,
    result: i === waits.length ? last : 'bad_reply',
    statusCode: 503,
  }));
}

const done = { status: 'failed', dueAt: null, attemptsStarted: 10 } as const;

describe('the row of marks', () => {
  it('fits every attempt on the line, in order, with room between', () => {
    // Up to 20 percent of extra waiting, as in real life.
    const attempts = tried(REAL.map((wait) => wait * 1.2));
    const places = marksOf({ ...done, attempts, waitsMs: REAL }).map((m) => m.at);
    expect(places).toHaveLength(10);
    expect(places[0]).toBeGreaterThanOrEqual(0);
    expect(places.at(-1)).toBeLessThanOrEqual(100);
    places.slice(1).forEach((place, i) => {
      expect(place - places[i]!).toBeGreaterThan(3.4);
    });
  });

  it.each([
    ['real', REAL, 6],
    ['demo', [2, 4, 8, 16, 30].map((s) => s * 1000), 5],
  ])('draws growing gaps for the %s waits', (_, waitsMs, count) => {
    const attempts = tried(waitsMs.slice(0, count));
    const places = marksOf({ ...done, attempts, waitsMs }).map((m) => m.at);
    const gaps = places.slice(1).map((place, i) => place - places[i]!);
    gaps.slice(1).forEach((gap, i) => expect(gap).toBeGreaterThanOrEqual(gaps[i]!));
    expect(gaps.at(-1)).toBeGreaterThan(gaps[0]! * 2);
  });

  it('shows when the next attempt is due', () => {
    const marks = marksOf({
      status: 'waiting',
      attemptsStarted: 2,
      dueAt: new Date(START + 6 * MINUTE).toISOString(),
      attempts: tried([5_000]),
      waitsMs: REAL,
    });
    expect(marks.map((m) => m.kind)).toEqual(['failed', 'failed', 'next']);
    expect(marks[2]!.number).toBe(3);
  });

  it('keeps the number when "next" becomes "running" and then a result', () => {
    const base = { attempts: [], waitsMs: REAL };
    const next = marksOf({
      ...base,
      status: 'waiting',
      attemptsStarted: 0,
      dueAt: null,
    });
    const running = marksOf({
      ...base,
      status: 'sending',
      attemptsStarted: 1,
      dueAt: null,
    });
    expect([next[0]!.number, running[0]!.number]).toEqual([1, 1]);
    expect(running[0]!.kind).toBe('running');
  });

  it('shows nothing for a held delivery that was never sent', () => {
    expect(marksOf({ ...done, status: 'held', attempts: [], waitsMs: REAL })).toEqual(
      [],
    );
  });
});

it('writes times in words', () => {
  expect(fromNow(START + 12_400, START)).toBe('in 12 seconds');
  expect(fromNow(START + 27 * MINUTE, START)).toBe('in 27 minutes');
  expect(fromNow(START - 50 * HOUR, START)).toBe('2 days ago');
  expect([lengthOf(240), lengthOf(4100), lengthOf(2 * HOUR)]).toEqual([
    '240 ms',
    '4.1 s',
    '2 h',
  ]);
});
