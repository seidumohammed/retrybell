import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  call,
  messageOf,
  useLive,
  useLoad,
  useNow,
  type Delivery,
  type Overview,
} from './api';
import { fromNow } from './marks';
import { Loading, Marks, Problem, RECEIVERS, sentence, State, Title } from './parts';
import { go, Link, useAddress } from './router';

const FILTERS = [
  ['', 'All'],
  ['attention', 'Need attention'],
  ['waiting', 'Waiting'],
  ['failed', 'Failed'],
  ['held', 'Held'],
  ['delivered', 'Arrived'],
] as const;

interface Page {
  items: Delivery[];
  next: string | null;
}

export function Deliveries() {
  const address = useAddress();
  const show = address.searchParams.get('show') ?? '';
  const customer = address.searchParams.get('customer') ?? '';
  const query = new URLSearchParams({ limit: '25' });
  if (show === 'attention') query.set('attention', 'true');
  else if (show) query.set('status', show);
  if (customer) query.set('customerId', customer);

  const overview = useLoad<Overview>('/overview');
  const [items, setItems] = useState<Delivery[]>();
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState('');
  const now = useNow();
  const path = `/deliveries?${query}`;
  const newest = useRef(0);

  const loadFirst = useCallback(async () => {
    const mine = ++newest.current;
    try {
      const page = await call<Page>(path);
      if (mine !== newest.current) return;
      setItems(page.items);
      setNext(page.next);
      setError('');
    } catch (problem) {
      if (mine === newest.current) setError(messageOf(problem));
    }
  }, [path]);

  useEffect(() => {
    setItems(undefined);
    void loadFirst();
  }, [loadFirst]);

  async function loadMore() {
    const mine = newest.current;
    try {
      const page = await call<Page>(`${path}&before=${next}`);
      if (mine !== newest.current) return;
      setItems((old) => [...(old ?? []), ...page.items]);
      setNext(page.next);
    } catch (problem) {
      setError(messageOf(problem));
    }
  }

  // Many changes can arrive at once, so counting waits until they calm down.
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const isLive = useLive((id) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void overview.reload(), 400);
    // With a filter, a change can add or remove rows, so ask for the page again.
    if (id === null || show) void loadFirst();
    else {
      void call<Delivery>(`/deliveries/${id}`)
        .then((fresh) => {
          if (customer && fresh.customerId !== customer) return;
          setItems((old) => old && place(old, fresh));
        })
        .catch(() => undefined);
    }
  });

  const totals = overview.data?.totals;
  const attention = totals ? totals.failed + totals.held : 0;
  const customers = overview.data?.customers ?? [];

  function choose(name: string, value: string) {
    const params = new URLSearchParams(address.search);
    if (value) params.set(name, value);
    else params.delete(name);
    go(`/deliveries${params.size ? `?${params}` : ''}`, { replace: true });
  }

  return (
    <>
      <header className="page-head">
        <Title>Deliveries</Title>
        <p className={`live ${isLive ? 'is-on' : ''}`} role="status">
          {isLive ? 'Live' : 'Connecting'}
        </p>
      </header>
      {totals && overview.data && (
        <p className="summary">
          In the last {overview.data.days} days,{' '}
          <strong>{totals.delivered} arrived</strong>
          {totals.waiting > 0 && `, ${totals.waiting} on the way`} and{' '}
          {attention > 0 ? (
            <Link href="/deliveries?show=attention" className="needs-you">
              {attention} {attention === 1 ? 'needs' : 'need'} attention
            </Link>
          ) : (
            'none need attention'
          )}
          .
        </p>
      )}
      {customers.length > 0 && <SendSample customers={customers} />}

      <div className="filters">
        <div role="group" aria-label="Show">
          {FILTERS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={show === value}
              onClick={() => choose('show', value)}
            >
              {label}
            </button>
          ))}
        </div>
        <label>
          Customer
          <select value={customer} onChange={(e) => choose('customer', e.target.value)}>
            <option value="">Everyone</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error && <Problem text={error} retry={() => void loadFirst()} />}
      {!items && !error && <Loading />}
      {items?.length === 0 && (
        <p className="empty">
          {show || customer
            ? 'Nothing here right now. Choose All and Everyone to see the rest.'
            : 'No deliveries yet. They appear here as soon as an event is sent.'}
        </p>
      )}
      {items && items.length > 0 && (
        <table className="log">
          <thead>
            <tr>
              <th scope="col">Event</th>
              <th scope="col">Customer</th>
              <th scope="col">Attempts over time</th>
              <th scope="col">State</th>
              <th scope="col">Sent</th>
            </tr>
          </thead>
          <tbody>
            {items.map((d) => (
              <tr key={d.id} className={`row is-${d.status}`}>
                <td className="cell-event">
                  <Link href={`/deliveries/${d.id}`}>{d.eventType}</Link>
                </td>
                <td className="cell-customer">{d.customerName}</td>
                <td className="cell-marks">
                  <Marks delivery={d} />
                  <span className="in-words">{sentence(d, now)}</span>
                </td>
                <td className="cell-state">
                  <State status={d.status} />
                </td>
                <td className="cell-time">
                  <time dateTime={d.createdAt}>
                    {fromNow(Math.min(Date.parse(d.createdAt), now), now)}
                  </time>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next && (
        <button type="button" className="button is-quiet more" onClick={loadMore}>
          Show older deliveries
        </button>
      )}
    </>
  );
}

/** Put a changed delivery in its place. The newest is first. */
function place(old: Delivery[], fresh: Delivery) {
  if (old.some((d) => d.id === fresh.id)) {
    return old.map((d) => (d.id === fresh.id ? fresh : d));
  }
  // Older than everything shown: it belongs to a page not loaded yet.
  if (old.length > 0 && fresh.id < old.at(-1)!.id) return old;
  return [...old, fresh].sort((a, b) => (a.id < b.id ? 1 : -1));
}

function SendSample({ customers }: { customers: Overview['customers'] }) {
  const samples = useLoad<{ items: Record<string, unknown> }>('/sample-events');
  // Start with the receiver that shows the most: two failures, then success.
  const best = customers.find((c) => c.endpoints[0]?.builtInReceiver === 'recovers');
  const [customerId, setCustomerId] = useState((best ?? customers[0]!).id);
  const [type, setType] = useState('booking.confirmed');
  const [isSending, setSending] = useState(false);
  const [note, setNote] = useState<{ text: string; isError?: boolean }>();

  async function send(event: FormEvent) {
    event.preventDefault();
    setSending(true);
    setNote(undefined);
    try {
      const { deliveries } = await call<{ deliveries: number }>(
        '/sample-events',
        'POST',
        {
          customerId,
          type,
        },
      );
      setNote({
        text: deliveries
          ? 'Event sent. Watch the first row.'
          : 'Event saved, but this customer has no endpoint for it.',
      });
    } catch (error) {
      setNote({ text: messageOf(error), isError: true });
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="send" onSubmit={send}>
      <label>
        Send a sample event
        <select value={type} onChange={(e) => setType(e.target.value)}>
          {Object.keys(samples.data?.items ?? { [type]: 0 }).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
      <label>
        To
        <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
          {customers.map((c) => {
            const receiver = c.endpoints[0]?.builtInReceiver;
            return (
              <option key={c.id} value={c.id}>
                {receiver ? `${c.name} (${RECEIVERS[receiver]})` : c.name}
              </option>
            );
          })}
        </select>
      </label>
      <button type="submit" className="button" disabled={isSending}>
        Send event
      </button>
      <p className={note?.isError ? 'note is-error' : 'note'} role="status">
        {note?.text}
      </p>
    </form>
  );
}
