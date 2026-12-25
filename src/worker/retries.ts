const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export const DAY = 24 * HOUR;

/** The waits before attempts 2 to 10, from the Standard Webhooks guide. */
export const STANDARD_WAITS = [
  5 * SECOND,
  5 * MINUTE,
  30 * MINUTE,
  2 * HOUR,
  5 * HOUR,
  10 * HOUR,
  14 * HOUR,
  20 * HOUR,
  24 * HOUR,
];

/** Short waits for the demo's built-in receivers, so a visitor can watch them. */
export const BUILT_IN_WAITS = [2, 4, 8, 16, 30].map((seconds) => seconds * SECOND);

/** Which schedule does an endpoint follow? */
export const waitsFor = (builtIn: string | null, waits = STANDARD_WAITS) =>
  builtIn ? BUILT_IN_WAITS : waits;

/**
 * How long to wait after this many attempts, or null when all are used. Up to
 * 20 percent is added at random, so that deliveries which failed together do
 * not all come back together.
 */
export function waitAfter(
  attemptsStarted: number,
  askedToWait: number | null,
  waits: number[] = STANDARD_WAITS,
  random: () => number = Math.random,
): number | null {
  const wait = waits[attemptsStarted - 1];
  if (wait === undefined) return null;
  return Math.round(Math.max(wait * (1 + 0.2 * random()), askedToWait ?? 0));
}

/** Read a Retry-After header, in seconds or as a date. At most one day. */
export function readRetryAfter(
  value: string | string[] | undefined,
  now: number,
): number | null {
  const text = (Array.isArray(value) ? value[0] : value)?.trim();
  if (!text) return null;
  const wait = /^\d+$/.test(text) ? Number(text) * SECOND : Date.parse(text) - now;
  return wait > 0 ? Math.min(wait, DAY) : null; // Also refuses NaN.
}
