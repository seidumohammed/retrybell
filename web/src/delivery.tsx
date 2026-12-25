import { useState } from 'react';
import { useLive, useLoad, useNow, type Attempt, type Delivery } from './api';
import { fromNow, lengthOf } from './marks';
import {
  clock,
  day,
  isHeldByRest,
  Loading,
  Marks,
  Problem,
  RECEIVERS,
  sentence,
  State,
  Title,
} from './parts';
import { Link } from './router';

const REASONS: Record<string, string> = {
  timeout: 'No answer in time',
  connection_failed: 'Could not connect',
  name_not_found: 'The name was not found',
  certificate_problem: 'Certificate not accepted',
  interrupted: 'Cut off, because the worker stopped',
};

const resultOf = (a: Attempt) =>
  a.statusCode ? `Reply ${a.statusCode}` : (REASONS[a.result] ?? 'Address refused');

export function DeliveryPage({ id }: { id: string }) {
  const { data, error, reload } = useLoad<Delivery>(`/deliveries/${id}`);
  const [chosen, setChosen] = useState<number>();
  const now = useNow();
  useLive((changed) => {
    if (changed === null || changed === id) void reload();
  });

  if (!data) {
    return error ? <Problem text={error} retry={() => void reload()} /> : <Loading />;
  }
  // Follow the newest attempt until the reader picks one.
  const attempt =
    data.attempts.find((a) => a.number === chosen) ?? data.attempts.at(-1) ?? undefined;

  return (
    <>
      <p className="back">
        <Link href="/deliveries">All deliveries</Link>
      </p>
      <header className="page-head">
        <Title>{data.eventType}</Title>
        <State status={data.status} />
      </header>
      <p className="summary">
        To {data.customerName},{' '}
        {data.builtInReceiver ? (
          `a built-in demo receiver: ${RECEIVERS[data.builtInReceiver]?.toLowerCase()}`
        ) : (
          <code>{data.url}</code>
        )}
      </p>

      <div className="big-marks">
        <Marks delivery={data} />
      </div>
      <p className="next" role="status">
        {advice(data, now)}
      </p>

      <div className="details">
        <section aria-labelledby="attempts">
          <h2 id="attempts">Attempts</h2>
          {data.attempts.length === 0 && <p className="empty">Nothing was sent yet.</p>}
          <ol className="attempts">
            {data.attempts.map((a) => (
              <li key={a.number}>
                <button
                  type="button"
                  aria-pressed={a.number === attempt?.number}
                  onClick={() => setChosen(a.number)}
                >
                  <span className="number">{a.number}</span>
                  <span
                    className={a.result === 'delivered' ? 'is-delivered' : 'is-failed'}
                  >
                    {resultOf(a)}
                  </span>
                  <time dateTime={a.startedAt}>
                    {day(a.startedAt)}, {clock(a.startedAt)}
                  </time>
                </button>
              </li>
            ))}
          </ol>
        </section>

        <section aria-labelledby="message">
          {attempt && (
            <>
              <h2>Attempt {attempt.number}</h2>
              <p>
                {resultOf(attempt)}
                {attempt.durationMs !== null &&
                  ` after ${lengthOf(attempt.durationMs)}`}
              </p>
              {attempt.reply && (
                <>
                  <h3>What the receiver said</h3>
                  <pre tabIndex={0}>{attempt.reply}</pre>
                </>
              )}
            </>
          )}
          <h3 id="message">What we send</h3>
          <pre tabIndex={0}>{pretty(data.body ?? '')}</pre>
          <p className="quiet">
            Shown with line breaks. Every attempt sends the same body and the same
            message ID, <code>{data.eventId}</code>, so a receiver can spot a repeat.
          </p>
        </section>
      </div>
    </>
  );
}

function advice(d: Delivery, now: number): string {
  const most = d.waitsMs.length + 1;
  const words = sentence(d, now);
  if (isHeldByRest(d, now)) {
    return `The endpoint failed several times in a row, so it rests. The rest ends ${fromNow(d.restsUntil!, now)}, and one delivery then goes out as a test. Waiting does not use up an attempt.`;
  }
  if (d.status === 'waiting' || d.status === 'sending')
    return `${words}, of ${most} at most.`;
  if (d.status === 'failed') {
    return `${words}, and all were used. Nothing more happens by itself.`;
  }
  if (d.status === 'held') {
    return `${d.pauseReason ?? 'The endpoint is paused.'} This waits until the endpoint is resumed.`;
  }
  if (d.status === 'delivered' && d.finishedAt) {
    return `Arrived ${fromNow(d.finishedAt, now)}, on attempt ${d.attempts.length} of ${most} at most.`;
  }
  return `${words}.`;
}

function pretty(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
