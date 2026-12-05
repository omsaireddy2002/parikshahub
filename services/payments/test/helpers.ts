import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createEvent, createRedis, handleEventOnce, hmacSha256Hex } from '@pariksha/shared';
import { PrismaClient } from '../generated/prisma';
import { createGatewaySimulator } from '../../../simulators/src/payment-gateway/app';
import { createPaymentsApp } from '../src/app';
import type { PaymentsConfig } from '../src/config';
import { onApplicationSubmitted } from '../src/fees';
import { HttpGatewayClient } from '../src/gateway';

/**
 * Test helpers. Tests run against test_db (see the `tests` service in
 * docker-compose.yml), which is migrated with the payments schema. Every
 * service schema has identical outbox/processed_events tables, so what holds
 * here for them holds for all services.
 */
export const prisma = new PrismaClient();

/** A stand-in "business" table, so outbox tests do not depend on any real feature. */
export async function createScratchTable(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `CREATE TABLE IF NOT EXISTS test_business_rows (id text PRIMARY KEY, note text NOT NULL)`,
  );
}

export async function resetTables(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `TRUNCATE outbox, processed_events, test_business_rows, gateway_callbacks, refunds, gateway_orders, fees, objection_decisions`,
  );
}

export const HMAC_SECRET = 'test-gateway-secret';

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * Start the real payments HTTP app and the real gateway simulator in this
 * process, on random ports, talking to each other over HTTP (callbacks
 * included). The payments app uses test_db.
 */
export async function startPaymentsWithGateway() {
  const redis = createRedis();
  const gatewayServer = http.createServer(createGatewaySimulator({ hmacSecret: HMAC_SECRET, callbackRetryMs: 50 }));
  const gatewayUrl = await listen(gatewayServer);

  const paymentsServer = http.createServer();
  const paymentsUrl = await listen(paymentsServer);
  const config: PaymentsConfig = {
    examFeePaise: 50_000,
    callbackUrl: `${paymentsUrl}/gateway/callback`,
    gatewayHmacSecret: HMAC_SECRET,
    reconcileAfterMs: 15 * 60_000,
    objectionFeePaise: 10_000,
  };
  // Short client timeout so "slow gateway" tests run fast.
  const gateway = new HttpGatewayClient(gatewayUrl, 500);
  paymentsServer.on('request', createPaymentsApp({ db: prisma, redis, gateway, config }));

  return {
    paymentsUrl,
    gatewayUrl,
    gateway,
    config,
    async close() {
      for (const s of [gatewayServer, paymentsServer]) {
        s.closeAllConnections();
        await new Promise((r) => s.close(r));
      }
      redis.disconnect();
    },
  };
}

export type Env = Awaited<ReturnType<typeof startPaymentsWithGateway>>;

/** Deliver an ApplicationSubmitted event to the payments consumer, as the worker would. */
export async function submitApplication(config: PaymentsConfig, applicationId: string, feeWaiver = false) {
  const event = createEvent({
    type: 'ApplicationSubmitted',
    version: 1,
    producer: 'allocation',
    payload: { applicationId, feeWaiver, submittedAt: new Date().toISOString() },
  });
  await handleEventOnce(prisma, 'payments:ApplicationSubmitted', event, (tx) => onApplicationSubmitted(event, tx, config));
  return event;
}

/** Calls as trusted tooling (internal token): these tests exercise payment logic, not authorisation. */
export async function api(method: string, url: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-internal-token': process.env.INTERNAL_TOKEN ?? '' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** Sign and send a gateway callback ourselves (for bad-signature and concurrency tests). */
export async function sendCallback(paymentsUrl: string, body: unknown, secret = HMAC_SECRET) {
  const raw = JSON.stringify(body);
  const res = await fetch(`${paymentsUrl}/gateway/callback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gateway-signature': hmacSha256Hex(secret, raw) },
    body: raw,
  });
  return { status: res.status, body: (await res.json()) as any };
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export async function feeSettledEvents(applicantId: string) {
  return prisma.$queryRawUnsafe<{ envelope: any }[]>(
    `SELECT envelope FROM outbox WHERE type = 'FeeSettled' AND envelope->'payload'->>'applicantId' = $1`,
    applicantId,
  );
}
