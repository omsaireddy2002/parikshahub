/**
 * HTTP client for the running system. The runner talks to ParikshaHub ONLY
 * through documented endpoints (public, admin, internal, simulator admin),
 * exactly as an outside tester would. It never opens a database.
 */

export interface Endpoints {
  payments: string;
  allocation: string;
  gateway: string;
  internalToken: string;
}

export function endpointsFromEnv(): Endpoints {
  return {
    payments: process.env.PAYMENTS_URL ?? 'http://localhost:3001',
    allocation: process.env.ALLOCATION_URL ?? 'http://localhost:3002',
    gateway: process.env.GATEWAY_URL ?? 'http://localhost:4001',
    internalToken: process.env.INTERNAL_TOKEN ?? 'dev-internal-token',
  };
}

export interface HttpResult {
  status: number; // 0 when the request timed out
  timedOut: boolean;
  body: any;
}

export class Client {
  constructor(
    readonly urls: Endpoints,
    /** Sent as x-trace-id on every request, so one run can be followed in the logs. */
    readonly traceId: string,
  ) {}

  async call(method: string, url: string, body?: unknown, opts: { timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<HttpResult> {
    try {
      const res = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json', 'x-trace-id': this.traceId, ...opts.headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      const text = await res.text();
      return { status: res.status, timedOut: false, body: text ? JSON.parse(text) : null };
    } catch (err) {
      if ((err as Error).name === 'TimeoutError') return { status: 0, timedOut: true, body: null };
      throw err;
    }
  }

  // ---- allocation ----
  submitApplication(data: unknown, idempotencyKey: string) {
    return this.call('POST', `${this.urls.allocation}/applications`, data, { headers: { 'idempotency-key': idempotencyKey } });
  }
  getApplication(id: string) {
    return this.call('GET', `${this.urls.allocation}/applications/${id}`);
  }
  getSeat(id: string) {
    return this.call('GET', `${this.urls.allocation}/applications/${id}/allocation`);
  }
  /** Dev route: bulk demo data (centres + ELIGIBLE applicants), bypassing payments. */
  seedAllocationData(body: { seed: number; applicants: number; centres?: number; reset?: boolean }) {
    return this.call('POST', `${this.urls.allocation}/dev/allocation/seed`, body, { timeoutMs: 30 * 60_000 });
  }
  startAllocationRun() {
    return this.call('POST', `${this.urls.allocation}/allocation/runs`);
  }
  getAllocationRun(runId: string) {
    return this.call('GET', `${this.urls.allocation}/allocation/runs/${runId}`);
  }
  // ---- admit cards ----
  getAdmitCard(applicantId: string, timeoutMs?: number) {
    return this.call('GET', `${this.urls.allocation}/applications/${applicantId}/admit-card`, undefined, { timeoutMs });
  }
  admitCardProgress() {
    return this.call('GET', `${this.urls.allocation}/admit-cards/progress`);
  }
  /** Upload a new photo (raw PNG bytes). */
  async putPhoto(applicantId: string, png: Buffer): Promise<HttpResult> {
    const res = await fetch(`${this.urls.allocation}/applications/${applicantId}/photo`, {
      method: 'PUT',
      headers: { 'content-type': 'image/png', 'x-trace-id': this.traceId },
      body: png,
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, timedOut: false, body: await res.json() };
  }
  /**
   * Open a QR code's verification URL. The QR holds the PUBLIC base URL; the
   * runner sends the same path and query to allocation at its internal address.
   */
  verifyQr(qrUrl: string) {
    const u = new URL(qrUrl);
    return this.call('GET', `${this.urls.allocation}${u.pathname}${u.search}`);
  }
  /** Internal: one page of cards in a status, with their QR URLs. */
  listCards(status: string, after?: string, limit = 2000) {
    const q = new URLSearchParams({ status, limit: String(limit), ...(after ? { after } : {}) });
    return this.call('GET', `${this.urls.allocation}/internal/admit-cards?${q}`, undefined, {
      headers: { 'x-internal-token': this.urls.internalToken },
    });
  }
  allocationInvariantsWithObjects() {
    return this.call('GET', `${this.urls.allocation}/internal/invariants?checkObjects=true`, undefined, {
      headers: { 'x-internal-token': this.urls.internalToken },
      timeoutMs: 10 * 60_000,
    });
  }
  allocationInvariants() {
    return this.call('GET', `${this.urls.allocation}/internal/invariants`, undefined, {
      headers: { 'x-internal-token': this.urls.internalToken },
      timeoutMs: 5 * 60_000, // full passes over up to 9 lakh rows
    });
  }

  // ---- payments ----
  pay(applicantId: string) {
    return this.call('POST', `${this.urls.payments}/fees/${applicantId}/pay`);
  }
  getFee(applicantId: string) {
    return this.call('GET', `${this.urls.payments}/fees/${applicantId}`);
  }
  reconcileNow() {
    return this.call('POST', `${this.urls.payments}/admin/reconcile`);
  }
  processRefundsNow() {
    return this.call('POST', `${this.urls.payments}/admin/process-refunds`);
  }
  paymentsInvariants() {
    return this.call('GET', `${this.urls.payments}/internal/invariants`, undefined, {
      headers: { 'x-internal-token': this.urls.internalToken },
      timeoutMs: 5 * 60_000, // full passes over up to 9 lakh rows
    });
  }

  // ---- shared test clock (any service's admin endpoint moves it for all) ----
  async advanceClock(ms: number) {
    const current = await this.call('GET', `${this.urls.payments}/admin/clock`);
    return this.call('POST', `${this.urls.payments}/admin/clock`, { offsetMs: current.body.offsetMs + ms });
  }
  resetClock() {
    return this.call('DELETE', `${this.urls.payments}/admin/clock`);
  }

  // ---- payment gateway simulator ----
  setGatewayFaults(faults: Record<string, unknown>) {
    return this.call('POST', `${this.urls.gateway}/admin/faults`, faults);
  }
  /** The applicant pays on the gateway's page. */
  capture(gatewayOrderId: string, timeoutMs?: number) {
    return this.call('POST', `${this.urls.gateway}/orders/${gatewayOrderId}/capture`, undefined, { timeoutMs });
  }
  releaseDelayedCallbacks() {
    return this.call('POST', `${this.urls.gateway}/admin/release-delayed`);
  }
  gatewayLedger() {
    return this.call('GET', `${this.urls.gateway}/admin/ledger`);
  }
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
