import { useCallback, useEffect, useRef, useState } from 'react';

export type Status =
  'waiting' | 'sending' | 'held' | 'delivered' | 'failed' | 'cancelled';

export interface Attempt {
  number: number;
  startedAt: string;
  durationMs: number | null;
  result: string;
  statusCode: number | null;
  reply?: string | null;
}

export interface Delivery {
  id: string;
  status: Status;
  eventId: string;
  eventType: string;
  customerId: string;
  customerName: string;
  url: string;
  builtInReceiver: string | null;
  pauseReason: string | null;
  /** The end of the endpoint's rest. In the past, it waits for a test. */
  restsUntil: string | null;
  createdAt: string;
  attemptsStarted: number;
  dueAt: string | null;
  finishedAt: string | null;
  attempts: Attempt[];
  waitsMs: number[];
  body?: string;
}

export interface Counts {
  delivered: number;
  waiting: number;
  failed: number;
  held: number;
}

export interface Endpoint {
  id: string;
  url: string;
  builtInReceiver: string | null;
  eventTypes: string[];
  pausedAt: string | null;
  pauseReason: string | null;
  restsUntil: string | null;
  failuresInARow: number;
  usualMs: number | null;
  counts: Counts;
}

export interface Overview {
  days: number;
  totals: Counts;
  customers: { id: string; name: string; endpoints: Endpoint[] }[];
}

export interface Session {
  demoEnabled: boolean;
  session: {
    name: string;
    email: string | null;
    isDemo: boolean;
    endsAt: string;
  } | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Set by the app, to go back to the start when a session has ended. */
export const onSignedOut = { run: () => {} };

export async function call<T>(
  path: string,
  method: 'GET' | 'POST' | 'DELETE' = 'GET',
  body?: object,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/v1${path}`, {
      method,
      headers: {
        'x-retrybell': '1',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new ApiError(0, 'Retrybell cannot be reached. Check your connection.');
  }
  const answer = await response.json().catch(() => null);
  if (response.ok) return answer as T;
  if (response.status === 401 && path !== '/session') onSignedOut.run();
  throw new ApiError(
    response.status,
    answer?.error?.message ?? 'Something went wrong. Try again.',
  );
}

export const messageOf = (error: unknown) =>
  error instanceof ApiError ? error.message : 'Something went wrong. Try again.';

/** Load something, and load it again on demand without hiding the old value. */
export function useLoad<T>(path: string) {
  const [state, setState] = useState<{ path: string; data?: T; error?: string }>({
    path,
  });
  const newest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++newest.current;
    let next: { path: string; data?: T; error?: string };
    try {
      next = { path, data: await call<T>(path) };
    } catch (error) {
      next = { path, error: messageOf(error) };
    }
    // A slow old answer must not replace a newer one.
    if (mine === newest.current) setState(next);
  }, [path]);
  useEffect(() => void load(), [load]);
  const current = state.path === path ? state : { path };
  return { data: current.data, error: current.error, reload: load };
}

/**
 * Hear about changes. Messages hold only an ID, so the page reads the delivery
 * again. After a lost connection we may have missed some, so `null` is sent,
 * which means "load everything again".
 */
export function useLive(onChange: (deliveryId: string | null) => void) {
  const [isLive, setLive] = useState(false);
  const latest = useRef(onChange);
  useEffect(() => {
    latest.current = onChange;
  });
  useEffect(() => {
    const source = new EventSource('/v1/live');
    source.onopen = () => {
      setLive(true);
      latest.current(null);
    };
    source.onerror = () => setLive(false);
    source.onmessage = (message) =>
      latest.current(
        (JSON.parse(message.data) as { deliveryId: string | null }).deliveryId,
      );
    return () => source.close();
  }, []);
  return isLive;
}

/** The time, updated every second, for "in 12 seconds". */
export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
