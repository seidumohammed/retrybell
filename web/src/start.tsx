import { useState, type FormEvent } from 'react';
import { call, messageOf, type Delivery } from './api';
import { Marks } from './parts';
import { go, Link } from './router';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const REAL_WAITS = [
  5_000,
  5 * MINUTE,
  30 * MINUTE,
  2 * HOUR,
  5 * HOUR,
  10 * HOUR,
  14 * HOUR,
  20 * HOUR,
  24 * HOUR,
];

/** A receiver that was down for a night: six misses, then an answer. */
const NIGHT: Delivery = (() => {
  const start = Date.parse('2027-01-14T18:00:00Z');
  let time = start;
  const attempts = [0, ...REAL_WAITS.slice(0, 6)].map((wait, i) => {
    time += wait;
    return {
      number: i + 1,
      startedAt: new Date(time).toISOString(),
      durationMs: 80,
      result: i === 6 ? 'delivered' : 'bad_reply',
      statusCode: i === 6 ? 200 : 503,
    };
  });
  return {
    status: 'delivered',
    attempts,
    waitsMs: REAL_WAITS,
    attemptsStarted: 7,
  } as unknown as Delivery;
})();

export function Start(props: {
  demoEnabled: boolean;
  isSignedIn: boolean;
  onSignedIn: () => Promise<void>;
}) {
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function openDemo() {
    setBusy(true);
    try {
      await call('/demo', 'POST');
      await props.onSignedIn();
      go('/deliveries');
    } catch (problem) {
      setError(messageOf(problem));
      setBusy(false);
    }
  }

  return (
    <div className="start">
      <h1>When nobody answers, it rings again.</h1>
      <p className="lead">
        Retrybell tells your customers&rsquo; systems when something happens: a booking,
        a payment, a cancellation. If their system is down, it keeps trying for three
        days and shows you every attempt.
      </p>
      <div className="actions">
        {props.isSignedIn ? (
          <Link href="/deliveries" className="button">
            Go to deliveries
          </Link>
        ) : (
          <>
            {props.demoEnabled && (
              <button
                type="button"
                className="button"
                disabled={isBusy}
                onClick={openDemo}
              >
                {isBusy ? 'Opening the demo' : 'Open the demo'}
              </button>
            )}
            <Link href="/sign-in" className="button is-quiet">
              Sign in
            </Link>
          </>
        )}
      </div>
      {error && (
        <p className="note is-error" role="alert">
          {error}
        </p>
      )}

      <figure className="night">
        <Marks delivery={NIGHT} />
        <figcaption>
          One message to a system that was down for a night. The first six attempts
          failed, after waits that grew from five seconds to five hours. The seventh
          arrived. Three more were still possible.
        </figcaption>
      </figure>

      <div className="promises">
        <section>
          <h2>Nothing accepted is lost</h2>
          <p>
            Events are saved before we say yes. If a worker dies halfway, another one
            takes over.
          </p>
        </section>
        <section>
          <h2>Receivers can check the sender</h2>
          <p>Every message is signed, so a customer knows it is real and unchanged.</p>
        </section>
        <section>
          <h2>Problems are easy to see</h2>
          <p>
            Each delivery shows its attempts, the replies, and when the next one is due.
          </p>
        </section>
      </div>
      {props.demoEnabled && (
        <p className="quiet">
          The demo is your own workspace with made-up data. It is deleted after an hour,
          and its waits are seconds, not hours. It cannot send anything outside
          Retrybell.
        </p>
      )}
    </div>
  );
}

export function SignIn({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await call('/session', 'POST', {
        email: form.get('email'),
        password: form.get('password'),
      });
      await onSignedIn();
      go('/deliveries', { replace: true });
    } catch (problem) {
      setError(messageOf(problem));
      setBusy(false);
    }
  }

  return (
    <div className="sign-in">
      <h1>Sign in</h1>
      <form onSubmit={submit}>
        <label>
          Email
          <input name="email" type="email" autoComplete="username" required />
        </label>
        <label>
          Password
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
        </label>
        {error && (
          <p className="note is-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="button" disabled={isBusy}>
          Sign in
        </button>
      </form>
      <p className="quiet">Accounts are created by the owner of Retrybell for now.</p>
    </div>
  );
}
