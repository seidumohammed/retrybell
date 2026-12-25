import { useState } from 'react';
import {
  call,
  messageOf,
  useLive,
  useLoad,
  useNow,
  type Endpoint,
  type Overview,
} from './api';
import { fromNow, lengthOf } from './marks';
import { Loading, Problem, RECEIVERS, Title } from './parts';
import { Link } from './router';

/** The same limit as in the worker. */
const SLOW_MS = 2_000;

export function Endpoints() {
  const { data, error, reload } = useLoad<Overview>('/overview');
  useLive(() => void reload());
  if (!data) {
    return error ? <Problem text={error} retry={() => void reload()} /> : <Loading />;
  }
  return (
    <>
      <header className="page-head">
        <Title>Endpoints</Title>
      </header>
      <p className="summary">
        An endpoint is the address where a customer wants to hear about events. Counts
        are for the last {data.days} days.
      </p>
      {data.customers.length === 0 && (
        <p className="empty">No customers yet. Add them with the API.</p>
      )}
      <ul className="endpoints">
        {data.customers.map((customer) => (
          <li key={customer.id}>
            <h2>{customer.name}</h2>
            {customer.endpoints.length === 0 && (
              <p className="quiet">No endpoint, so nothing is sent.</p>
            )}
            {customer.endpoints.map((endpoint) => (
              <OneEndpoint
                key={endpoint.id}
                endpoint={endpoint}
                customerId={customer.id}
                reload={reload}
              />
            ))}
          </li>
        ))}
      </ul>
    </>
  );
}

function OneEndpoint(props: {
  endpoint: Endpoint;
  customerId: string;
  reload: () => Promise<void>;
}) {
  const { endpoint, customerId, reload } = props;
  const { counts, restsUntil, usualMs } = endpoint;
  const now = useNow();
  const isResting = restsUntil !== null && Date.parse(restsUntil) > now;
  const [isBusy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  async function resume() {
    setBusy(true);
    try {
      const { deliveries } = await call<{ deliveries: number }>(
        `/endpoints/${endpoint.id}/resume`,
        'POST',
      );
      setNote(
        `Resumed. ${deliveries} held deliveries go out within about ten seconds.`,
      );
      await reload();
    } catch (error) {
      setNote(messageOf(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="endpoint">
      <p>
        {endpoint.builtInReceiver ? (
          `Demo receiver: ${RECEIVERS[endpoint.builtInReceiver]?.toLowerCase()}`
        ) : (
          <code>{endpoint.url}</code>
        )}
      </p>
      <p className="quiet">
        {endpoint.eventTypes.length ? endpoint.eventTypes.join(', ') : 'All events'}
      </p>
      <p className="counts">
        <span className="is-delivered">{counts.delivered} arrived</span>
        {counts.waiting > 0 && (
          <span className="is-waiting">{counts.waiting} waiting</span>
        )}
        {counts.failed > 0 && <span className="is-failed">{counts.failed} failed</span>}
        {counts.held > 0 && <span className="is-held">{counts.held} held</span>}
        <Link href={`/deliveries?customer=${customerId}`}>See deliveries</Link>
      </p>
      {usualMs !== null && usualMs > SLOW_MS && (
        <p className="quiet">
          Slow: usually answers after {lengthOf(usualMs)}. It shares places with other
          slow endpoints, so that quick ones do not wait.
        </p>
      )}
      {restsUntil && !endpoint.pausedAt && (
        <div className="paused is-resting">
          <p>
            <strong>{isResting ? 'Resting.' : 'Rest over.'}</strong>{' '}
            {endpoint.failuresInARow} failures in a row.{' '}
            {isResting
              ? `One delivery goes out as a test ${fromNow(restsUntil, now)}.`
              : 'The next delivery is a test.'}
          </p>
        </div>
      )}
      {endpoint.pausedAt && (
        <div className="paused">
          <p>
            <strong>Paused.</strong> {endpoint.pauseReason}
          </p>
          <button
            type="button"
            className="button is-quiet"
            disabled={isBusy}
            onClick={resume}
          >
            Resume endpoint
          </button>
        </div>
      )}
      <p className="note" role="status">
        {note}
      </p>
    </div>
  );
}
