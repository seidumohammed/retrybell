import type { LineRules } from '../queue/queue.js';
import { DAY } from './retries.js';

/** An endpoint that usually takes longer than this is slow. */
export const SLOW_MS = 2_000;
export const FAILURES_BEFORE_REST = 5;
/** Both must be true before an endpoint is paused for failing. */
export const FAILURES_BEFORE_PAUSE = 10;
export const FAILING_BEFORE_PAUSE = 5 * DAY;

const REST = { first: 60_000, longest: 30 * 60_000 };
/** Short, so that a demo visitor can watch the end of a rest. */
const DEMO_REST = { first: 20_000, longest: 40_000 };

/** The columns that say how an endpoint has been doing. */
export interface Health {
  usual_ms: number | null;
  failures_in_a_row: number;
  failing_since: Date | null;
  rests_until: Date | null;
  rests_in_a_row: number;
}

export const HEALTH_COLUMNS = [
  'usual_ms',
  'failures_in_a_row',
  'failing_since',
  'rests_until',
  'rests_in_a_row',
] as const satisfies (keyof Health)[];

/** A clean start after a pause. The usual speed is still worth knowing. */
export const FRESH_START = {
  failures_in_a_row: 0,
  failing_since: null,
  rests_until: null,
  rests_in_a_row: 0,
} satisfies Partial<Health>;

/** What the queue needs to know about an endpoint. */
export function rulesFor(health: Health): LineRules {
  return {
    isSlow: (health.usual_ms ?? 0) > SLOW_MS,
    // A new endpoint, or one that has just rested, first gets one attempt. If
    // that one hangs, it has cost us one place and not five.
    oneAtATime: health.usual_ms === null || health.rests_until !== null,
    notBefore: health.rests_until?.getTime() ?? 0,
  };
}

/** How is the endpoint doing after this attempt? */
export function healthAfter(
  old: Health,
  attempt: { delivered: boolean; durationMs: number; isDemo: boolean },
  now: number,
): Health {
  // One very slow answer makes an endpoint slow at once. It then takes several
  // quick ones to be trusted again.
  const usual =
    old.usual_ms === null
      ? attempt.durationMs
      : old.usual_ms * 0.7 + attempt.durationMs * 0.3;
  const usual_ms = Math.round(usual);
  if (attempt.delivered) return { ...FRESH_START, usual_ms };

  const next: Health = {
    ...old,
    usual_ms,
    failures_in_a_row: old.failures_in_a_row + 1,
    failing_since: old.failing_since ?? new Date(now),
  };
  // Attempts that were already running when the rest began must not make it
  // longer. Only a failed test after the rest does that.
  const isResting = old.rests_until !== null && old.rests_until.getTime() > now;
  if (isResting || next.failures_in_a_row < FAILURES_BEFORE_REST) return next;
  const { first, longest } = attempt.isDemo ? DEMO_REST : REST;
  next.rests_until = new Date(
    now + Math.min(first * 2 ** Math.min(old.rests_in_a_row, 20), longest),
  );
  next.rests_in_a_row = old.rests_in_a_row + 1;
  return next;
}

/** Has nothing at all got through for so long that a person must look? */
export const hasFailedForDays = (health: Health, now: number) =>
  health.failures_in_a_row >= FAILURES_BEFORE_PAUSE &&
  health.failing_since !== null &&
  now - health.failing_since.getTime() >= FAILING_BEFORE_PAUSE;
