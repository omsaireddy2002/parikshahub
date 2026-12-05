import { useState } from 'react';
import { login, type Session } from '../api';

/**
 * Local demo accounts, exactly as seeded by demo-seed (see README "Open the UI and log in").
 * Fictional people; these passwords exist only in the local demo. Clicking one only fills the form.
 */
const DEMO_ACCOUNTS: { label: string; username: string; password: string }[] = [
  { label: 'Controller', username: 'controller', password: 'Controller@2026' },
  { label: 'Finance', username: 'finance', password: 'Finance@2026' },
  { label: 'Expert', username: 'expert', password: 'Expert@2026' },
  { label: 'Scanner', username: 'scanner', password: 'Scanner@2026' },
  { label: 'Helpdesk', username: 'helpdesk', password: 'Helpdesk@2026' },
  { label: 'Department', username: 'department', password: 'Department@2026' },
  { label: 'Candidate 1', username: 'candidate1', password: 'Candidate1@2026' },
  { label: 'Candidate 2', username: 'candidate2', password: 'Candidate2@2026' },
  { label: 'Candidate 3', username: 'candidate3', password: 'Candidate3@2026' },
];

export function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <div className="auth">
      <aside className="auth-brand">
        <span className="brand">
          <span className="brand-mark" aria-hidden="true">P</span>
          ParikshaHub
        </span>
        <p className="auth-tagline">Exam operations for Saptagiri State Recruitment Board (fictional)</p>
        <ul className="auth-points">
          <li>Fee payment</li>
          <li>Seat allocation &amp; admit cards</li>
          <li>Scoring &amp; results</li>
        </ul>
      </aside>

      <main className="auth-main">
        <div className="auth-card">
          <section className="card">
            <h1>Sign in</h1>
            <p className="muted">Use your ParikshaHub account.</p>
            <form
              className="login-form"
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setError(null);
                try {
                  onLogin(await login(username.trim(), password));
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <div className="field">
                <label htmlFor="login-username">Username</label>
                <input id="login-username" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
              </div>
              <div className="field">
                <label htmlFor="login-password">Password</label>
                <div className="password-wrap">
                  <input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                    required
                  />
                  <button
                    type="button"
                    className="password-toggle"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>
              <button type="submit" disabled={busy} aria-busy={busy}>
                {busy ? 'Signing in…' : 'Sign in'}
              </button>
              <p className="form-error" role="alert" aria-live="polite">
                {error ?? ''}
              </p>
            </form>
          </section>

          <section className="card demo-accounts" aria-labelledby="demo-accounts-title">
            <h2 id="demo-accounts-title">Demo accounts</h2>
            <p className="demo-note">Local demo only – fictional data</p>
            <div className="demo-grid">
              {DEMO_ACCOUNTS.map((a) => (
                <button
                  key={a.username}
                  type="button"
                  className="secondary"
                  title={`Fill in ${a.username}`}
                  onClick={() => {
                    setUsername(a.username);
                    setPassword(a.password);
                    setError(null);
                  }}
                >
                  {a.label}
                </button>
              ))}
            </div>
          </section>

          <div className="auth-secondary">
            <a className="button-secondary" href="#/results">
              Check your result (no login needed)
            </a>
          </div>
        </div>
      </main>
    </div>
  );
}
