import { useLoad } from './api';
import { Loading, Problem, Title } from './parts';

interface Example {
  url: string;
  note: string;
  allowed: boolean;
  reason: string;
}

export function Addresses() {
  const { data, error, reload } = useLoad<{ items: Example[] }>('/address-examples');
  return (
    <>
      <header className="page-head">
        <Title>Address checks</Title>
      </header>
      <p className="summary">
        Customers choose where we send. Without checks, someone could point us at
        private machines and read the replies. These examples run through the same check
        that every delivery passes.
      </p>
      {error && <Problem text={error} retry={() => void reload()} />}
      {!data && !error && <Loading />}
      <ul className="addresses">
        {data?.items.map((item) => (
          <li key={item.url} className={item.allowed ? 'is-allowed' : 'is-refused'}>
            <code>{item.url}</code>
            <p>{item.note}</p>
            <p className="verdict">
              {item.allowed ? 'Allowed' : `Refused. ${item.reason}`}
            </p>
          </li>
        ))}
      </ul>
      <p className="quiet">
        The name is looked up again for every attempt, and we connect to the exact
        address that was checked. A name cannot look public first and turn private
        later.
      </p>
    </>
  );
}
