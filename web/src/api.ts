/**
 * Calls the services through the nginx proxy (/api/<service>/...), with the
 * access token from login. Every authorisation decision is made by the
 * services; the UI only hides what a role cannot use.
 */

export interface Session {
  accessToken: string;
  expiresAt: number;
  user: { username: string; role: string; displayName: string; applicantId: string | null; departmentCode: string | null };
}

const KEY = 'parikshahub.session';

export function loadSession(): Session | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Session | null;
    return s && s.expiresAt > Date.now() ? s : null;
  } catch {
    return null;
  }
}

export function saveSession(s: Session | null): void {
  try {
    if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch {
    // storage unavailable: the session lasts until the page is reloaded
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; session?: Session | null } = {}): Promise<T> {
  const session = opts.session === undefined ? loadSession() : opts.session;
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const msg = (body && (body.error || body.message)) || `${res.status} ${res.statusText}`;
    if (res.status === 401 && session) {
      saveSession(null);
      window.dispatchEvent(new Event('session-expired'));
    }
    throw new ApiError(res.status, String(msg), body);
  }
  return body as T;
}

export async function login(username: string, password: string): Promise<Session> {
  const r = await api<{ accessToken: string; expiresInSeconds: number; user: Session['user'] }>('/identity/auth/login', {
    method: 'POST',
    body: { username, password },
    session: null,
  });
  const s: Session = { accessToken: r.accessToken, expiresAt: Date.now() + r.expiresInSeconds * 1000, user: r.user };
  saveSession(s);
  return s;
}

export const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;
