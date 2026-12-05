/**
 * HTTP client for the running system. The runner talks to ParikshaHub ONLY
 * through documented endpoints (public, admin, internal, simulator admin),
 * exactly as an outside tester would. It never opens a database.
 */

export interface Endpoints {
  payments: string;
  allocation: string;
  scoring: string;
  results: string;
  gateway: string;
  hub: string;
  identity: string;
  notifications: string;
  smsVendor: string;
  whatsappVendor: string;
  departmentSim: string;
  internalToken: string;
}

export function endpointsFromEnv(): Endpoints {
  return {
    payments: process.env.PAYMENTS_URL ?? 'http://localhost:3001',
    allocation: process.env.ALLOCATION_URL ?? 'http://localhost:3002',
    scoring: process.env.SCORING_URL ?? 'http://localhost:3003',
    results: process.env.RESULTS_URL ?? 'http://localhost:3004',
    gateway: process.env.GATEWAY_URL ?? 'http://localhost:4001',
    hub: process.env.HUB_URL ?? 'http://localhost:4002',
    identity: process.env.IDENTITY_URL ?? 'http://localhost:3005',
    notifications: process.env.NOTIFICATIONS_URL ?? 'http://localhost:3006',
    smsVendor: process.env.SMS_VENDOR_URL ?? 'http://localhost:4003',
    whatsappVendor: process.env.WHATSAPP_VENDOR_URL ?? 'http://localhost:4004',
    departmentSim: process.env.DEPARTMENT_SIM_URL ?? 'http://localhost:4005',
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

  /**
   * The runner is trusted tooling: it sends the internal token on every call
   * (acting as role INTERNAL), except calls made `asPublic` to test what an
   * anonymous visitor gets.
   */
  async call(method: string, url: string, body?: unknown, opts: { timeoutMs?: number; headers?: Record<string, string>; asPublic?: boolean } = {}): Promise<HttpResult> {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-trace-id': this.traceId,
          ...(opts.asPublic ? {} : { 'x-internal-token': this.urls.internalToken }),
          ...opts.headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      const text = await res.text();
      return { status: res.status, timedOut: false, body: text ? JSON.parse(text) : null };
    } catch (err) {
      if ((err as Error).name === 'TimeoutError') return { status: 0, timedOut: true, body: null };
      // A service that is down (connection refused) is a result to report, not a crash of the runner.
      return { status: 0, timedOut: false, body: { error: (err as Error).message, cause: String((err as { cause?: unknown }).cause ?? '') } };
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
      headers: { 'content-type': 'image/png', 'x-trace-id': this.traceId, 'x-internal-token': this.urls.internalToken },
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

  // ---- scoring ----
  private internal(method: string, url: string, body?: unknown, timeoutMs?: number) {
    return this.call(method, url, body, { headers: { 'x-internal-token': this.urls.internalToken }, timeoutMs });
  }
  scoringReset() {
    return this.call('POST', `${this.urls.scoring}/dev/scoring/reset`);
  }
  scoringFaults(chunkDelayMs: number) {
    return this.call('POST', `${this.urls.scoring}/dev/scoring/faults`, { chunkDelayMs });
  }
  rosterPage(after?: string) {
    return this.internal('GET', `${this.urls.scoring}/internal/roster?limit=10000${after ? `&after=${after}` : ''}`);
  }
  scanBatchStatus(hubId: string, batchId: string) {
    return this.call('GET', `${this.urls.scoring}/scan/batches/${hubId}/${batchId}`);
  }
  scanSummary() {
    return this.internal('GET', `${this.urls.scoring}/internal/scan/summary`);
  }
  publishKey(body: { shift: number; status: 'PROVISIONAL' | 'FINAL'; reason: string; answers: unknown; objectionsCloseAt?: string }) {
    return this.internal('POST', `${this.urls.scoring}/keys`, body);
  }
  processByKey(keyVersionId: string) {
    return this.call('GET', `${this.urls.scoring}/processes/by-key/${keyVersionId}`);
  }
  latestNormalisation() {
    return this.call('GET', `${this.urls.scoring}/normalisation/latest`);
  }
  normalisationMarks(id: string) {
    return this.internal('GET', `${this.urls.scoring}/internal/normalisation/${id}/marks`, undefined, 120_000);
  }
  marksChanges(applicantId: string) {
    return this.call('GET', `${this.urls.scoring}/candidates/${applicantId}/marks-changes`);
  }
  reviewSheets() {
    return this.call('GET', `${this.urls.scoring}/review/sheets`);
  }
  scoringInvariants(checkObjects = false) {
    return this.internal('GET', `${this.urls.scoring}/internal/invariants${checkObjects ? '?checkObjects=true' : ''}`, undefined, 10 * 60_000);
  }

  // ---- results ----
  resultsReset() {
    return this.call('POST', `${this.urls.results}/dev/results/reset`);
  }
  resultsNormalisation(id: string) {
    return this.internal('GET', `${this.urls.results}/internal/normalisations/${id}`);
  }
  schedulePublication(normalisationVersionId: string, announcedAt: string) {
    return this.internal('POST', `${this.urls.results}/publications`, { normalisationVersionId, announcedAt });
  }
  publishRevision(normalisationVersionId: string, reason: string, liveFrom?: string) {
    return this.internal('POST', `${this.urls.results}/publications/current/revisions`, { normalisationVersionId, reason, liveFrom });
  }
  currentPublication() {
    return this.call('GET', `${this.urls.results}/publications/current`);
  }
  resultsSample(n: number) {
    return this.internal('GET', `${this.urls.results}/internal/results/sample?n=${n}`);
  }
  /** As trusted tooling (internal token: exempt from rate limits, which would otherwise stop a burst from one IP). */
  lookupResult(rollNumber: string, dateOfBirth: string) {
    return this.call('POST', `${this.urls.results}/results/lookup`, { rollNumber, dateOfBirth }, { headers: { 'x-internal-token': this.urls.internalToken } });
  }
  /** As the public would: no token, so rate limits apply. */
  lookupResultPublic(rollNumber: string, dateOfBirth: string) {
    return this.call('POST', `${this.urls.results}/results/lookup`, { rollNumber, dateOfBirth }, { asPublic: true });
  }
  resultsInvariants() {
    return this.internal('GET', `${this.urls.results}/internal/invariants`, undefined, 10 * 60_000);
  }
  async allRevisionRows(revisionId: string) {
    const rows: any[] = [];
    let after = 0;
    for (;;) {
      const page = await this.internal('GET', `${this.urls.results}/internal/revisions/${revisionId}/rows?afterRank=${after}&limit=10000`);
      rows.push(...page.body.rows);
      if (!page.body.next) break;
      after = page.body.next;
    }
    return rows;
  }
  setClock(nowIso: string) {
    return this.call('POST', `${this.urls.payments}/admin/clock`, { now: nowIso });
  }

  // ---- centre cancellations (Scenario 3) ----
  cancelCentre(centreId: string, reason: string, shift?: number) {
    return this.call('POST', `${this.urls.allocation}/allocation/cancellations`, { centreId, reason, shift });
  }
  getCancellation(id: string) {
    return this.call('GET', `${this.urls.allocation}/allocation/cancellations/${id}`);
  }
  async cancellationMoves(id: string) {
    const out: any[] = [];
    let after: string | null = null;
    do {
      const r: HttpResult = await this.call('GET', `${this.urls.allocation}/allocation/cancellations/${id}/moves?limit=5000${after ? `&after=${after}` : ''}`);
      out.push(...r.body.moves);
      after = r.body.next;
    } while (after);
    return out;
  }
  rederiveCancellation(id: string) {
    return this.call('POST', `${this.urls.allocation}/internal/allocation/cancellations/${id}/rederive`, undefined, { timeoutMs: 5 * 60_000 });
  }
  centreLoad() {
    return this.call('GET', `${this.urls.allocation}/allocation/centres/load`);
  }
  /** Every seat of a run: applicantId -> "centre/shift/seat". */
  async runSeats(runId: string) {
    const out = new Map<string, string>();
    let after: string | null = null;
    do {
      const r: HttpResult = await this.call('GET', `${this.urls.allocation}/internal/allocation/runs/${runId}/seats?limit=20000${after ? `&after=${after}` : ''}`, undefined, { timeoutMs: 60_000 });
      for (const s of r.body.seats) out.set(s.applicantId, `${s.centreId}/${s.shift}/${s.seatNumber}`);
      after = r.body.next;
    } while (after);
    return out;
  }
  /** Every card in a status: applicantId -> { cardId, version, verifyUrl, batchId }. */
  async allCards(status: string) {
    const out = new Map<string, { cardId: string; version: number; verifyUrl: string; batchId: string | null }>();
    let after: string | undefined;
    for (;;) {
      const r = await this.listCards(status, after, 5000);
      for (const c of r.body.cards) out.set(c.applicantId, c);
      if (!r.body.next) break;
      after = r.body.next;
    }
    return out;
  }

  // ---- notifications ----
  notificationsReset() {
    return this.internal('POST', `${this.urls.notifications}/dev/notifications/reset`);
  }
  notificationRevisions() {
    return this.internal('GET', `${this.urls.notifications}/notifications/revisions`);
  }
  notificationReport(revisionId: string) {
    return this.internal('GET', `${this.urls.notifications}/notifications/report?revisionId=${revisionId}`, undefined, 60_000);
  }
  departmentDeliveries(departmentCode?: string) {
    return this.internal('GET', `${this.urls.notifications}/departments/deliveries${departmentCode ? `?departmentCode=${departmentCode}` : ''}`);
  }
  notificationsInvariants() {
    return this.internal('GET', `${this.urls.notifications}/internal/invariants`, undefined, 60_000);
  }
  /** Log in as a demo user (identity service) and return the bearer token. */
  async login(username: string, password: string): Promise<string> {
    const r = await this.call('POST', `${this.urls.identity}/auth/login`, { username, password }, { asPublic: true });
    if (r.status !== 200) throw new Error(`login as ${username} failed: ${r.status}`);
    return r.body.accessToken ?? r.body.token;
  }
  alertsAs(token: string) {
    return this.call('GET', `${this.urls.notifications}/alerts`, undefined, { asPublic: true, headers: { authorization: `Bearer ${token}` } });
  }

  // ---- SMS / WhatsApp vendor and department simulators ----
  vendorReset(vendor: 'sms' | 'whatsapp') {
    return this.call('POST', `${vendor === 'sms' ? this.urls.smsVendor : this.urls.whatsappVendor}/admin/reset`);
  }
  vendorStats(vendor: 'sms' | 'whatsapp') {
    return this.call('GET', `${vendor === 'sms' ? this.urls.smsVendor : this.urls.whatsappVendor}/admin/stats`);
  }
  departmentSimReset() {
    return this.call('POST', `${this.urls.departmentSim}/admin/reset`);
  }
  departmentDown(department: string, downForMs: number) {
    return this.call('POST', `${this.urls.departmentSim}/admin/faults`, { department, downForMs });
  }
  departmentsReceived() {
    return this.call('GET', `${this.urls.departmentSim}/admin/received`);
  }

  // ---- scanning hub simulator ----
  hubDefineBatch(body: Record<string, unknown>) {
    return this.call('POST', `${this.urls.hub}/admin/batches`, body, { timeoutMs: 5 * 60_000 });
  }
  hubUpload(hubId: string, batchId: string, body: Record<string, unknown> = {}) {
    return this.call('POST', `${this.urls.hub}/admin/batches/${hubId}/${batchId}/upload`, body, { timeoutMs: 60 * 60_000 });
  }
  hubAnswerKey(shift: number) {
    return this.call('GET', `${this.urls.hub}/admin/answer-key/${shift}`);
  }

  // ---- objections (Scenario 9) ----
  /** As trusted tooling, filing for a named candidate (a candidate's own login files for themself). */
  fileObjections(applicantId: string, questions: number[]) {
    return this.call('POST', `${this.urls.scoring}/objections`, { applicantId, questions });
  }
  payObjection(applicantId: string, reference: string) {
    return this.call('POST', `${this.urls.payments}/fees/${applicantId}/pay`, { purpose: 'OBJECTION', reference });
  }
  objectionSummary(keyVersionId: string) {
    return this.call('GET', `${this.urls.scoring}/keys/${keyVersionId}/objections`);
  }
  decideQuestion(keyVersionId: string, body: Record<string, unknown>) {
    return this.call('POST', `${this.urls.scoring}/keys/${keyVersionId}/decisions`, body);
  }
  revisionDraft(keyVersionId: string) {
    return this.call('GET', `${this.urls.scoring}/keys/${keyVersionId}/revision-draft`);
  }
  financeObjections() {
    return this.call('GET', `${this.urls.payments}/finance/objections`, undefined, { timeoutMs: 60_000 });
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
