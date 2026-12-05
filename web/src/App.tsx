import { useEffect, useState, type ReactElement } from 'react';
import { loadSession, saveSession, type Session } from './api';
import { ErrorBoundary } from './ErrorBoundary';
import { Candidate } from './pages/Candidate';
import { Controller } from './pages/Controller';
import { Health } from './pages/Health';
import { Login } from './pages/Login';
import { PublicResults } from './pages/Results';
import { Department, Finance, Helpdesk, Scanning, SubjectExpert } from './pages/Staff';

/**
 * Plain UI over the services' public APIs. Pages per role; the services decide
 * what each role may do (a page a role cannot use would just get 403s).
 * Routing is the URL hash, so nginx serves one index.html.
 */
const PAGES: Record<string, { label: string; roles: string[]; render: (s: Session) => ReactElement }> = {
  candidate: { label: 'My exam', roles: ['CANDIDATE'], render: (s) => <Candidate session={s} /> },
  controller: { label: 'Controller', roles: ['CONTROLLER'], render: () => <Controller /> },
  keys: { label: 'Answer keys', roles: ['SUBJECT_EXPERT'], render: () => <SubjectExpert /> },
  finance: { label: 'Finance', roles: ['FINANCE'], render: () => <Finance /> },
  scanning: { label: 'Scanning', roles: ['SCANNING_OPERATOR'], render: () => <Scanning /> },
  helpdesk: { label: 'Helpdesk', roles: ['HELPDESK'], render: () => <Helpdesk /> },
  department: { label: 'Results', roles: ['DEPARTMENT'], render: () => <Department /> },
  health: { label: 'System health', roles: ['CONTROLLER'], render: () => <Health /> },
  results: { label: 'Result lookup', roles: ['*'], render: () => <PublicResults /> },
};

function useHash(): string {
  const [hash, setHash] = useState(window.location.hash.replace(/^#\/?/, ''));
  useEffect(() => {
    const on = () => setHash(window.location.hash.replace(/^#\/?/, ''));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession());
  const hash = useHash();

  useEffect(() => {
    const expired = () => setSession(null);
    window.addEventListener('session-expired', expired);
    return () => window.removeEventListener('session-expired', expired);
  }, []);

  if (!session) return hash === 'results' ? <><Header session={null} hash={hash} onLogout={() => undefined} /><main><ErrorBoundary key="results"><PublicResults /></ErrorBoundary></main></> : <Login onLogin={setSession} />;

  const mine = Object.entries(PAGES).filter(([, p]) => p.roles.includes(session.user.role) || p.roles.includes('*'));
  const current = mine.find(([k]) => k === hash) ?? mine[0];
  return (
    <>
      <Header
        session={session}
        hash={current[0]}
        pages={mine}
        onLogout={() => {
          saveSession(null);
          setSession(null);
          window.location.hash = '';
        }}
      />
      <main>
        <ErrorBoundary key={current[0]}>{current[1].render(session)}</ErrorBoundary>
      </main>
    </>
  );
}

function Header({ session, hash, pages = [], onLogout }: { session: Session | null; hash: string; pages?: [string, { label: string }][]; onLogout: () => void }) {
  return (
    <header className="topbar">
      <a className="brand" href="#/">
        <span className="brand-mark" aria-hidden="true">P</span>
        ParikshaHub
      </a>
      <nav aria-label="Pages">
        {pages.map(([k, p]) => (
          <a key={k} href={`#/${k}`} className={k === hash ? 'active' : ''} aria-current={k === hash ? 'page' : undefined}>
            {p.label}
          </a>
        ))}
      </nav>
      <div className="who">
        {session ? (
          <>
            <span className="who-name">{session.user.displayName}</span>
            <span className="role-badge">{session.user.role.replace(/_/g, ' ')}</span>
            <button className="secondary" onClick={onLogout}>Sign out</button>
          </>
        ) : (
          <a className="signin" href="#/">Sign in</a>
        )}
      </div>
    </header>
  );
}
