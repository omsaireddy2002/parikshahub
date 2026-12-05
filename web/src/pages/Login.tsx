import { useState } from 'react';
import { login, type Session } from '../api';

export function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <main>
      <section className="card login">
        <h1>ParikshaHub</h1>
        <p className="muted">Saptagiri State Recruitment Board (fictional). Sign in with your account.</p>
        <form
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
          <label>
            Username
            <br />
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
          </label>
          <label>
            Password
            <br />
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          {error && <p className="error">{error}</p>}
        </form>
        <p className="muted">Demo logins are listed in the README (demo data only).</p>
        <p>
          <a href="#/results">Look up a result</a> (no login: roll number and date of birth)
        </p>
      </section>
    </main>
  );
}
