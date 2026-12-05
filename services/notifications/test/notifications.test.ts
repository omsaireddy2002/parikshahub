import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Queue, Worker } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, createRedis, departmentSecret, hmacSha256Hex, setLocalClockOffset, signWebhook, verifyWebhook } from '@pariksha/shared';
import { createDepartmentSimulator } from '../../../simulators/src/department/app';
import { PrismaClient } from '../generated/prisma';
import type { NotificationsConfig } from '../src/config';
import { backoffMs, dispatchDepartmentDeliveries, ensureDepartments } from '../src/departments';
import { archiveSha256, importRevision, type ArchiveRow } from '../src/intake';
import { checkNotificationInvariants } from '../src/invariants';
import { onCandidatesMoved } from '../src/moves';
import { createNotificationQueues } from '../src/queues';
import { primaryChannel } from '../src/routing';
import { handleReceipt, notificationReport, sendNotification, sweepReceipts } from '../src/sending';
import type { SendInput, VendorClient } from '../src/vendors';

/**
 * Notifications against real Postgres (notifications test schema) and real
 * Redis (database 1). Vendors are fakes that behave like the simulators
 * (de-duplicate by idempotency key); the department endpoint is the real
 * department simulator on a random local port.
 */
const prisma = new PrismaClient({ datasourceUrl: process.env.NOTIFICATIONS_TEST_DATABASE_URL });
const redis = createRedis(`${process.env.REDIS_URL ?? 'redis://localhost:6379'}/1`);
const queues = createNotificationQueues(redis, { import: 'test.n.import', sms: 'test.n.sms', whatsapp: 'test.n.whatsapp' });
const SEED = 'test-department-seed';

const config: NotificationsConfig = {
  smsShare: 0.15,
  smsLimit: { max: 8, duration: 100 },
  whatsappLimit: { max: 50, duration: 100 },
  smsUrl: '',
  whatsappUrl: '',
  receiptBaseUrl: 'http://notifications:3000',
  vendorSecret: 'test-vendor-secret',
  smsReceiptTimeoutMs: 2 * 60_000,
  whatsappReceiptTimeoutMs: 10 * 60_000,
  departmentSimUrl: '', // set once the simulator listens
  departmentSecretSeed: SEED,
  departments: 40,
};

/** A vendor that de-duplicates by idempotency key, like the real ones. */
class FakeVendor implements VendorClient {
  sends: { channel: string; input: SendInput }[] = [];
  private byKey = new Map<string, string>();
  async send(channel: 'SMS' | 'WHATSAPP', input: SendInput) {
    await new Promise((r) => setTimeout(r, 5)); // a little latency so concurrent calls overlap
    const existing = this.byKey.get(input.idempotencyKey);
    if (existing) return { messageId: existing };
    const messageId = randomUUID();
    this.byKey.set(input.idempotencyKey, messageId);
    this.sends.push({ channel, input });
    return { messageId };
  }
}

function rows(n: number): ArchiveRow[] {
  return Array.from({ length: n }, (_, i) => ({
    applicantId: randomUUID(),
    rollNumber: `R${100000001 + i}`,
    name: `Candidate ${i}`,
    rank: i + 1,
    normalisedHundredths: 9000 - i,
    dateOfBirth: '1999-01-01',
    shift: 1,
    rawQuarters: 300,
    wrong: 0,
  }));
}

async function publish(lines: ArchiveRow[], revisionNo = 1) {
  const revisionId = randomUUID();
  await prisma.revisionNotice.create({
    data: { revisionId, revisionNo, publicationId: randomUUID(), candidates: lines.length, smsShare: 0, liveFrom: new Date(), importedAt: new Date() },
  });
  const job = { revisionId, archiveBucket: 'b', archiveKey: `k${revisionNo}`, rowsSha256: archiveSha256(lines) };
  return { revisionId, job, run: () => importRevision(prisma, { queues, config, readLines: async () => lines }, job) };
}

const signedReceipt = (body: object) => {
  const raw = JSON.stringify(body);
  return { raw, sig: hmacSha256Hex(config.vendorSecret, raw) };
};

let sim: Server;

describe('notifications', () => {
  beforeAll(async () => {
    const app = createDepartmentSimulator({ secretSeed: SEED, departments: 40 });
    sim = app.listen(0);
    await new Promise((r) => sim.once('listening', r));
    config.departmentSimUrl = `http://127.0.0.1:${(sim.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE notifications, revision_notices, department_deliveries, departments, alerts, processed_events');
    await ensureDepartments(prisma, config);
    await fetch(`${config.departmentSimUrl}/admin/reset`, { method: 'POST' });
    for (const q of Object.values(queues)) await q.obliterate({ force: true });
    setLocalClockOffset(0);
  });
  afterAll(async () => {
    setLocalClockOffset(0);
    sim.close();
    for (const q of Object.values(queues)) await q.close();
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('creates exactly one notification per candidate per channel, even when the import runs concurrently and again', async () => {
    const lines = rows(500);
    const { revisionId, run } = await publish(lines);
    await Promise.all([run(), run(), run()]);
    await run(); // a redelivered job after a crash
    const counts = await prisma.notification.groupBy({ by: ['channel'], where: { revisionId }, _count: true });
    const total = counts.reduce((s, c) => s + c._count, 0);
    expect(total).toBe(500);
    const sms = lines.filter((l) => primaryChannel(l.applicantId, 0.15) === 'SMS').length;
    expect(counts.find((c) => c.channel === 'SMS')?._count).toBe(sms);
    expect(sms).toBeGreaterThan(40); // about 15% of 500
    expect(sms).toBeLessThan(110);
    expect(await prisma.departmentDelivery.count({ where: { revisionId } })).toBe(40);
    expect((await checkNotificationInvariants(prisma)).every((c) => c.passed)).toBe(true);
  });

  it('refuses a revision file that does not match its checksum', async () => {
    const lines = rows(10);
    const { job } = await publish(lines);
    const tampered = lines.map((l, i) => (i === 3 ? { ...l, normalisedHundredths: 1 } : l));
    await expect(importRevision(prisma, { queues, config, readLines: async () => tampered }, job)).rejects.toThrow(/checksum/);
    expect(await prisma.notification.count()).toBe(0);
  });

  it('sends once when the same send job runs on several workers at once (idempotency key)', async () => {
    const { revisionId, run } = await publish(rows(20));
    await run();
    const vendor = new FakeVendor();
    const n = await prisma.notification.findFirstOrThrow({ where: { revisionId } });
    const results = await Promise.all(Array.from({ length: 5 }, () => sendNotification(prisma, vendor, config, n.id)));
    expect(vendor.sends.length).toBe(1);
    expect(results.filter((r) => r === 'sent').length).toBeGreaterThanOrEqual(1);
    const after = await prisma.notification.findUniqueOrThrow({ where: { id: n.id } });
    expect(after.status).toBe('SENT');
    expect(await sendNotification(prisma, vendor, config, n.id)).toBe('skipped'); // a retry after success sends nothing
  });

  it('falls back to WhatsApp when an SMS has no receipt, and never re-sends the SMS', async () => {
    const lines = rows(200);
    const { revisionId, run } = await publish(lines);
    await run();
    const vendor = new FakeVendor();
    const sms = await prisma.notification.findMany({ where: { revisionId, channel: 'SMS' } });
    for (const n of sms) await sendNotification(prisma, vendor, config, n.id);
    // Receipts for all but the first two SMS (those two were "silently dropped").
    for (const n of sms.slice(2)) {
      const m = await prisma.notification.findUniqueOrThrow({ where: { id: n.id } });
      const r = signedReceipt({ messageId: m.vendorMessageId, idempotencyKey: m.id, status: 'DELIVERED', deliveredAt: new Date().toISOString() });
      expect((await handleReceipt(prisma, config, r.raw, r.sig, JSON.parse(r.raw))).outcome).toBe('delivered');
    }
    // Before the timeout nothing happens.
    expect((await sweepReceipts(prisma, queues, config)).smsPresumedDropped).toBe(0);
    setLocalClockOffset(config.smsReceiptTimeoutMs + 1000);
    const [a, b] = await Promise.all([sweepReceipts(prisma, queues, config), sweepReceipts(prisma, queues, config)]); // two workers
    expect(a.smsPresumedDropped + b.smsPresumedDropped).toBe(2);
    expect(a.whatsappFallbacks + b.whatsappFallbacks).toBe(2);
    const dropped = sms.slice(0, 2).map((n) => n.candidateId);
    const fallbacks = await prisma.notification.findMany({ where: { revisionId, purpose: 'FALLBACK' } });
    expect(fallbacks.map((f) => f.channel)).toEqual(['WHATSAPP', 'WHATSAPP']);
    expect(fallbacks.map((f) => f.candidateId).sort()).toEqual([...dropped].sort());
    // No second SMS row and no second SMS send for those candidates.
    expect(await prisma.notification.count({ where: { candidateId: { in: dropped }, channel: 'SMS' } })).toBe(2);
    expect(vendor.sends.filter((s) => s.channel === 'SMS').length).toBe(sms.length);
    expect(await queues.WHATSAPP.getJob(fallbacks[0].id)).toBeTruthy();
  });

  it('a WhatsApp primary with no receipt falls back to SMS; with no receipt on both, the candidate is reported unreached', async () => {
    const { revisionId, run } = await publish(rows(30));
    await run();
    const vendor = new FakeVendor();
    const wa = await prisma.notification.findFirstOrThrow({ where: { revisionId, channel: 'WHATSAPP' } });
    await sendNotification(prisma, vendor, config, wa.id);
    setLocalClockOffset(config.whatsappReceiptTimeoutMs + 1000);
    expect((await sweepReceipts(prisma, queues, config)).smsFallbacks).toBe(1);
    const smsFallback = await prisma.notification.findFirstOrThrow({ where: { candidateId: wa.candidateId, revisionId, channel: 'SMS' } });
    expect(smsFallback.purpose).toBe('FALLBACK');
    await sendNotification(prisma, vendor, config, smsFallback.id);
    setLocalClockOffset(config.whatsappReceiptTimeoutMs + config.smsReceiptTimeoutMs + 2000);
    const r = await sweepReceipts(prisma, queues, config);
    expect(r.smsPresumedDropped).toBe(1);
    expect(r.whatsappFallbacks).toBe(0); // WhatsApp was already tried: no second WhatsApp
    const report = await notificationReport(prisma, revisionId);
    expect(report.unreached).toContain(wa.rollNumber);
    expect(report.candidates.unreached).toBe(1);
  });

  it('a centre change is notified once per candidate per channel, even redelivered; its fallback keeps the message', async () => {
    const cancellationId = randomUUID();
    const moves = rows(40).map((r) => ({
      applicantId: r.applicantId,
      rollNumber: r.rollNumber,
      kind: 'CENTRE_CANCELLED' as const,
      from: { centreId: 'C007', shift: 1, seatNumber: 5 },
      to: { centreId: 'C012', centreName: 'Exam Centre C012', districtCode: 'D12', shift: 1, seatNumber: 301 },
    }));
    const event = (batch: typeof moves) =>
      createEvent({ type: 'CandidatesMoved', version: 1, producer: 'allocation', payload: { cancellationId, runId: randomUUID(), centreId: 'C007', shift: null, reason: 'flooded', batchNo: 0, batchCount: 1, moves: batch } });
    const deps = { queues, config };
    for (const e of [event(moves), event(moves), event(moves.slice(0, 10))]) {
      const after = await prisma.$transaction((tx) => onCandidatesMoved(e, tx, deps));
      if (after) await after();
    }
    const created = await prisma.notification.findMany({ where: { revisionId: cancellationId } });
    expect(created).toHaveLength(40);
    expect(created.every((n) => n.kind === 'CENTRE_CHANGE' && n.message!.includes('Exam Centre C012'))).toBe(true);

    const vendor = new FakeVendor();
    for (const n of created.filter((x) => x.channel === 'SMS')) await sendNotification(prisma, vendor, config, n.id);
    expect(vendor.sends.every((s) => s.input.text.includes('C012'))).toBe(true);
    setLocalClockOffset(config.smsReceiptTimeoutMs + 1000);
    await sweepReceipts(prisma, queues, config);
    const fallbacks = await prisma.notification.findMany({ where: { revisionId: cancellationId, purpose: 'FALLBACK' } });
    expect(fallbacks.length).toBe(created.filter((x) => x.channel === 'SMS').length);
    expect(fallbacks.every((f) => f.kind === 'CENTRE_CHANGE' && f.message!.includes('C012'))).toBe(true);
    expect((await checkNotificationInvariants(prisma)).every((x) => x.passed)).toBe(true);
  });

  it('rejects receipts with a bad signature', async () => {
    const r = signedReceipt({ messageId: 'x', idempotencyKey: randomUUID(), status: 'DELIVERED', deliveredAt: '' });
    expect((await handleReceipt(prisma, config, r.raw, 'f'.repeat(64), JSON.parse(r.raw))).status).toBe(401);
  });

  it('never starts more than the vendor limit in any second, with several workers sharing the limiter', async () => {
    const name = 'test.n.limiter';
    const q = new Queue(name, { connection: redis });
    await q.obliterate({ force: true });
    const starts: number[] = [];
    const workers = Array.from(
      { length: 3 },
      () => new Worker(name, async () => void starts.push(Date.now()), { connection: redis.duplicate(), concurrency: 20, limiter: config.smsLimit }),
    );
    const total = 250;
    await q.addBulk(Array.from({ length: total }, (_, i) => ({ name: 'send', data: { i } })));
    const deadline = Date.now() + 15_000;
    while (starts.length < total && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await Promise.all(workers.map((w) => w.close()));
    await q.obliterate({ force: true });
    await q.close();
    expect(starts.length).toBe(total);
    starts.sort((a, b) => a - b);
    let maxInSecond = 0;
    for (let i = 0, j = 0; i < starts.length; i++) {
      while (starts[i] - starts[j] >= 1000) j++;
      maxInSecond = Math.max(maxInSecond, i - j + 1);
    }
    expect(maxInSecond).toBeLessThanOrEqual(100);
    expect(maxInSecond).toBeGreaterThan(50); // and it does use the capacity
  }, 30_000);

  it('verifies department webhooks: valid passes; tampered, replayed or stale fails', () => {
    const secret = departmentSecret(SEED, 'DEPT-01');
    const body = JSON.stringify({ revisionNo: 2, selected: [] });
    const ts = Math.floor(Date.now() / 1000);
    const sig = signWebhook(secret, ts, body);
    expect(verifyWebhook(secret, body, String(ts), sig)).toEqual({ ok: true });
    expect(verifyWebhook(secret, body.replace('2', '3'), String(ts), sig)).toEqual({ ok: false, reason: 'bad signature' });
    // Replayed later with the original timestamp: too old.
    expect(verifyWebhook(secret, body, String(ts), sig, ts + 301)).toEqual({ ok: false, reason: 'stale timestamp' });
    // Replayed with a fresh timestamp but the old signature: signature no longer matches.
    expect(verifyWebhook(secret, body, String(ts + 200), sig)).toEqual({ ok: false, reason: 'bad signature' });
    // Another department's secret does not verify.
    expect(verifyWebhook(departmentSecret(SEED, 'DEPT-02'), body, String(ts), sig).ok).toBe(false);
  });

  it('the department endpoint rejects a tampered webhook and ignores a replayed or older revision', async () => {
    const url = `${config.departmentSimUrl}/departments/DEPT-05/notifications`;
    const secret = departmentSecret(SEED, 'DEPT-05');
    const post = (body: object, opts: { tamper?: boolean } = {}) => {
      const raw = JSON.stringify(body);
      const ts = Math.floor(Date.now() / 1000);
      const sig = signWebhook(secret, ts, raw);
      return fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ph-timestamp': String(ts), 'x-ph-signature': sig },
        body: opts.tamper ? raw.replace('"selected":[]', '"selected":[1]') : raw,
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as { outcome?: string } }));
    };
    expect((await post({ deliveryId: 'a', revisionNo: 2, changedSincePrevious: true, selected: [] }, { tamper: true })).status).toBe(401);
    expect((await post({ deliveryId: 'a', revisionNo: 2, changedSincePrevious: true, selected: [] })).body.outcome).toBe('accepted');
    expect((await post({ deliveryId: 'a', revisionNo: 2, changedSincePrevious: true, selected: [] })).body.outcome).toBe('ignored'); // replay
    expect((await post({ deliveryId: 'b', revisionNo: 1, changedSincePrevious: true, selected: [] })).body.outcome).toBe('ignored'); // older
    const got = (await (await fetch(`${config.departmentSimUrl}/admin/received`)).json()) as { departments: Record<string, { revisionNo: number }[]>; rejected: number };
    expect(got.departments['DEPT-05'].map((r) => r.revisionNo)).toEqual([2]);
    expect(got.rejected).toBe(1);
  });

  it('a department down for a day receives every revision once, in order, once it is back', async () => {
    const first = await publish(rows(400), 1);
    await first.run();
    const second = await publish(rows(400).map((r, i) => ({ ...r, rank: 400 - i })), 2);
    await second.run();
    const DAY = 24 * 60 * 60_000;
    await fetch(`${config.departmentSimUrl}/admin/faults`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ department: 'DEPT-07', downForMs: DAY }) });

    // Through the day: attempts keep failing for DEPT-07 (others get both revisions in order).
    let offset = 0;
    for (let i = 0; i < 60 && offset < DAY; i++) {
      await dispatchDepartmentDeliveries(prisma);
      const head = await prisma.departmentDelivery.findFirst({ where: { departmentCode: 'DEPT-07', status: 'PENDING' }, orderBy: { revisionNo: 'asc' } });
      if (!head) break;
      offset = Math.max(offset, head.nextAttemptAt.getTime() - Date.now() + 1000);
      setLocalClockOffset(offset);
    }
    const stuck = await prisma.departmentDelivery.findMany({ where: { departmentCode: 'DEPT-07' }, orderBy: { revisionNo: 'asc' } });
    expect(stuck.map((d) => d.status)).toEqual(['PENDING', 'PENDING']);
    expect(stuck[0].attempts).toBeGreaterThan(5);
    expect(stuck[1].attempts).toBe(0); // revision 2 waits behind revision 1
    expect(backoffMs(stuck[0].attempts)).toBeLessThanOrEqual(60 * 60_000);

    // The day is over: the next passes deliver revision 1, then revision 2.
    setLocalClockOffset(DAY + 2 * 60 * 60_000);
    for (let i = 0; i < 4; i++) await dispatchDepartmentDeliveries(prisma);
    const got = (await (await fetch(`${config.departmentSimUrl}/admin/received`)).json()) as { departments: Record<string, { revisionNo: number }[]>; ignored: number; rejected: number };
    for (const code of Object.keys(got.departments)) expect(got.departments[code].map((r) => r.revisionNo)).toEqual([1, 2]);
    expect(got.ignored).toBe(0);
    expect(got.rejected).toBe(0);
    expect(await prisma.departmentDelivery.count({ where: { status: 'DELIVERED' } })).toBe(80);
    expect((await checkNotificationInvariants(prisma)).every((c) => c.passed)).toBe(true);
  }, 60_000);
});
