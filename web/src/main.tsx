import '@fontsource-variable/schibsted-grotesk';
import '@fontsource-variable/jetbrains-mono';
import './style.css';
import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Addresses } from './addresses';
import { call, messageOf, onSignedOut, useNow, type Session } from './api';
import { Deliveries } from './deliveries';
import { DeliveryPage } from './delivery';
import { Endpoints } from './endpoints';
import { Loading, Problem } from './parts';
import { go, Link, useAddress } from './router';
import { SignIn, Start } from './start';

function App() {
  const { pathname } = useAddress();
  const [state, setState] = useState<Session>();
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setState(await call<Session>('/session'));
      setError('');
    } catch (problem) {
      setError(messageOf(problem));
    }
  }, []);
  useEffect(() => {
    onSignedOut.run = () => void load();
    void load();
  }, [load]);

  async function leave() {
    await call('/session', 'DELETE').catch(() => undefined);
    await load();
    go('/');
  }

  const session = state?.session;
  const isStart = pathname === '/' || !session;
  useEffect(() => {
    if (state && isStart) document.title = 'Retrybell';
  }, [state, isStart]);

  return (
    <>
      <a className="skip" href="#content">
        Skip to the content
      </a>
      <header className="top">
        <Link href="/" className="brand">
          <img src="/icon.svg" alt="" width="26" height="26" />
          Retrybell
        </Link>
        {session && (
          <>
            <nav aria-label="Main">
              {[
                ['/deliveries', 'Deliveries'],
                ['/endpoints', 'Endpoints'],
                ['/address-checks', 'Address checks'],
              ].map(([href, label]) => (
                <Link
                  key={href}
                  href={href!}
                  aria-current={pathname.startsWith(href!) ? 'page' : undefined}
                >
                  {label}
                </Link>
              ))}
            </nav>
            <p className="who">
              <span>{session.name}</span>
              <button type="button" className="plain" onClick={leave}>
                {session.isDemo ? 'Leave demo' : 'Sign out'}
              </button>
            </p>
          </>
        )}
      </header>
      {session?.isDemo && !isStart && (
        <DemoNote endsAt={session.endsAt} reload={load} />
      )}
      <main id="content" tabIndex={-1}>
        {error && !state && <Problem text={error} retry={() => void load()} />}
        {!error && !state && <Loading />}
        {state && <Screen path={pathname} state={state} reload={load} />}
      </main>
      <footer>
        <p>
          Retrybell is a portfolio project. All names and events in the demo are made
          up.
        </p>
      </footer>
    </>
  );
}

function Screen(props: { path: string; state: Session; reload: () => Promise<void> }) {
  const { path, state, reload } = props;
  if (path === '/sign-in' && !state.session) return <SignIn onSignedIn={reload} />;
  if (path === '/' || !state.session) {
    return (
      <Start
        demoEnabled={state.demoEnabled}
        isSignedIn={!!state.session}
        onSignedIn={reload}
      />
    );
  }
  const id = /^\/deliveries\/(dlv_\w+)$/.exec(path)?.[1];
  if (id) return <DeliveryPage key={id} id={id} />;
  if (path === '/deliveries' || path === '/sign-in') return <Deliveries />;
  if (path === '/endpoints') return <Endpoints />;
  if (path === '/address-checks') return <Addresses />;
  return (
    <>
      <h1>There is no page here</h1>
      <p>
        <Link href="/deliveries">Go to deliveries</Link>
      </p>
    </>
  );
}

function DemoNote({ endsAt, reload }: { endsAt: string; reload: () => Promise<void> }) {
  const now = useNow();
  const minutes = Math.ceil((Date.parse(endsAt) - now) / 60_000);
  const isOver = minutes <= 0;
  useEffect(() => {
    if (isOver) void reload();
  }, [isOver, reload]);
  return (
    <p className="demo-note">
      Demo with made-up data, deleted in {Math.max(minutes, 0)}{' '}
      {minutes === 1 ? 'minute' : 'minutes'}. Waits are 2 to 30 seconds here. The real
      ones are 5 seconds to 24 hours.
    </p>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
