import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError } from './api';

/** Small shared pieces: a data hook with loading/error state, and plain layout helpers. */

export interface Loadable<T> {
  data: T | null;
  error: string | null;
  status: number | null;
  loading: boolean;
  reload: () => void;
}

/** Run `load` now and on reload(); optionally every `pollMs`. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = [], pollMs?: number): Loadable<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    load()
      .then((d) => alive && (setData(d), setError(null), setStatus(200)))
      .catch((e: unknown) => alive && (setError(e instanceof Error ? e.message : String(e)), setStatus(e instanceof ApiError ? e.status : null)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  useEffect(() => {
    if (!pollMs) return;
    const t = setInterval(reload, pollMs);
    return () => clearInterval(t);
  }, [pollMs, reload]);

  return { data, error, status, loading, reload };
}

export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card">
      <div className="card-head">
        <h2>{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Loading / error / empty states for a Loadable, then the content. */
export function Show<T>({ l, children, empty }: { l: Loadable<T>; children: (data: T) => ReactNode; empty?: (status: number | null, error: string) => ReactNode }) {
  if (l.loading && l.data === null) return <p className="muted">Loading…</p>;
  if (l.error && l.data === null) return <>{empty ? empty(l.status, l.error) : <p className="error">Error: {l.error}</p>}</>;
  if (l.data === null) return <p className="empty">Nothing to show yet.</p>;
  return <>{children(l.data)}</>;
}

/** A button that runs an async action, shows progress, and reports the outcome. */
export function Action({ label, run, disabled, confirm, secondary }: { label: string; run: () => Promise<unknown>; disabled?: boolean; confirm?: string; secondary?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <span className="action">
      <button
        className={secondary ? 'secondary' : undefined}
        disabled={busy || disabled}
        onClick={async () => {
          if (confirm && !window.confirm(confirm)) return;
          setBusy(true);
          setMsg(null);
          try {
            const r = await run();
            // A run that returns '' has shown its own result (e.g. an explanation panel): no message.
            setMsg(r === '' ? null : { ok: true, text: typeof r === 'string' ? r : 'Done' });
          } catch (e) {
            const detail = e instanceof ApiError && e.body && typeof e.body === 'object' && 'detail' in e.body ? ` (${JSON.stringify((e.body as { detail: unknown }).detail)})` : '';
            setMsg({ ok: false, text: (e instanceof Error ? e.message : String(e)) + detail });
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Working…' : label}
      </button>
      {msg && <span className={msg.ok ? 'ok' : 'error'}> {msg.text}</span>}
    </span>
  );
}

export function KV({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="kv">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Badge({ value }: { value: string }) {
  // Colour only: green = done, amber = waiting or in progress, red = failed, grey = anything else.
  const tone = /PASS|PAID|WAIVED|GENERATED|DONE|LIVE|BUILT|ok|ELIGIBLE|REFUNDED|COMPLETED|DELIVERED|UPHELD|PUBLISHED/.test(value)
    ? 'good'
    : /FAIL|FAILED|down|CORRUPT|REJECTED|WITHDRAWN|missing/.test(value)
      ? 'bad'
      : /PENDING|QUEUED|RUNNING|BUILDING|REVIEW|SUBMITTED|AWAITING|RESCORING|NORMALISING|REQUESTED|SENT|degraded|SUPERSEDED|CHANGED/.test(value)
        ? 'warn'
        : 'neutral';
  return <span className={`badge ${tone}`}>{value}</span>;
}

export function Json({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

/** "5 Dec 2026, 11:14 pm IST": unambiguous for Indian readers (5/12 could be read either way). */
export function formatIST(iso: string | Date | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).formatToParts(d);
  const p = (type: string) => parts.find((x) => x.type === type)?.value ?? '';
  return `${p('day')} ${p('month')} ${p('year')}, ${p('hour')}:${p('minute')} ${p('dayPeriod').toLowerCase()} IST`;
}
