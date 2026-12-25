import { useEffect, type ReactNode } from 'react';
import type { Delivery, Status } from './api';
import { fromNow, marksOf } from './marks';

export const WORDS: Record<Status, string> = {
  waiting: 'Waiting',
  sending: 'Sending',
  held: 'Held',
  delivered: 'Arrived',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const RECEIVERS: Record<string, string> = {
  healthy: 'Answers at once',
  slow: 'Answers after four seconds',
  recovers: 'Fails twice, then answers',
  failing: 'Always fails',
  gone: 'Says it is gone',
};

const SHAPES: Record<Status, ReactNode> = {
  delivered: <path d="M3 8.5l3.2 3.2L13 4.8" fill="none" strokeWidth="2.2" />,
  failed: <path d="M4 4l8 8M12 4l-8 8" fill="none" strokeWidth="2.2" />,
  waiting: <circle cx="8" cy="8" r="4.8" fill="none" strokeWidth="2.2" />,
  sending: <path d="M3 8h9M8.5 4.5L12 8l-3.5 3.5" fill="none" strokeWidth="2.2" />,
  held: <path d="M5.5 3.5v9M10.5 3.5v9" fill="none" strokeWidth="2.6" />,
  cancelled: <path d="M3.5 8h9" fill="none" strokeWidth="2.2" />,
};

export function State({ status }: { status: Status }) {
  return (
    <span className={`state is-${status}`}>
      <svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" aria-hidden>
        {SHAPES[status]}
      </svg>
      {WORDS[status]}
    </span>
  );
}

/** A rest matters only when it ends after the delivery was due. */
export function isHeldByRest(delivery: Delivery, now: number): boolean {
  const { status, dueAt, restsUntil } = delivery;
  if (status !== 'waiting' || !restsUntil) return false;
  const restEnds = Date.parse(restsUntil);
  return restEnds > now && (!dueAt || restEnds > Date.parse(dueAt));
}

/** What the row of marks says, in words. */
export function sentence(delivery: Delivery, now: number): string {
  const { attempts, status, dueAt, restsUntil, attemptsStarted } = delivery;
  const count = `${attempts.length} ${attempts.length === 1 ? 'attempt' : 'attempts'}`;
  if (status === 'sending') return `Attempt ${attemptsStarted} is running`;
  if (status === 'waiting') {
    if (isHeldByRest(delivery, now)) {
      const start = attempts.length ? count : 'Not sent yet';
      return `${start}, endpoint’s rest ends ${fromNow(restsUntil!, now)}`;
    }
    if (!attempts.length) return 'First attempt starts now';
    const isDue = !dueAt || Date.parse(dueAt) <= now;
    return `${count}, next ${isDue ? 'any moment' : fromNow(dueAt, now)}`;
  }
  if (status === 'held')
    return attempts.length ? `${count}, then held` : 'Not sent yet';
  return count;
}

/** The signature of Retrybell: one mark per attempt, with growing gaps. */
export function Marks({ delivery }: { delivery: Delivery }) {
  const marks = marksOf(delivery);
  return (
    <span className="marks" aria-hidden>
      {marks.map((mark) => (
        <span
          // The same mark changes from "next" to "running" to its result.
          key={mark.number}
          className={`mark is-${mark.kind}`}
          style={{ left: `${mark.at}%` }}
        />
      ))}
    </span>
  );
}

export function Title({ children }: { children: string }) {
  useEffect(() => {
    document.title = `${children} | Retrybell`;
  }, [children]);
  return <h1>{children}</h1>;
}

export function Problem({ text, retry }: { text: string; retry?: () => void }) {
  return (
    <div className="problem" role="alert">
      <p>{text}</p>
      {retry && (
        <button type="button" className="button is-quiet" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

export const Loading = () => (
  <p className="loading" role="status">
    Loading
  </p>
);

export const clock = (date: string) =>
  new Date(date).toLocaleTimeString('en-GB', { hour12: false });

export const day = (date: string) =>
  new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
